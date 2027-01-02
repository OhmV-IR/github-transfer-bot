import { ChatInputCommandInteraction, GuildMember, SlashCommandBuilder, PermissionFlagsBits, InteractionContextType, MessageFlags } from "discord.js";
import { Octokit } from "@octokit/rest";
import dotenv from "dotenv";
import { permissionRoleName } from "../grantpermission/grantpermission.js";
import { discordToGithubID } from "../linkgh/linkgh.js";
dotenv.config();

if (!process.env.GITHUB_TOKEN) {
    throw new Error("No github token configured");
}

const gh = new Octokit({ auth: process.env.GITHUB_TOKEN });
const githubOwner = "pylonmc";
const developerRoleId = "1329178004294729758";
const maxMessageLength = 2000;
const linkedIssuesQuery = `
    query($owner: String!, $repo: String!, $number: Int!) {
        repository(owner: $owner, name: $repo) {
            pullRequest(number: $number) {
                closingIssuesReferences(first: 100) {
                    nodes {
                        number
                        url
                    }
                }
            }
        }
    }
`;

type PullRequestInput = {
    repo: "rebar" | "pylon";
    number: number;
};

type PullRequestSummary = {
    title: string;
    author: string;
    issueLines: string[];
    reviewSummary: string;
};

function formatAuthor(githubLogin: string | null): string {
    if (!githubLogin) {
        return "Unknown";
    }

    const linkedDiscordId = [...discordToGithubID.entries()].find(([, linkedGithubLogin]) =>
        linkedGithubLogin.toLowerCase() === githubLogin.toLowerCase()
    )?.[0];

    return linkedDiscordId ? `<@${linkedDiscordId}>` : githubLogin;
}

function formatIssueLines(issues: Array<{ number: number; url: string }>): string[] {
    if (!issues.length) {
        return ["-> Issues None"];
    }

    const lines: string[] = [];
    let prefix = "-> Issues ";
    let links: string[] = [];
    let lineLength = prefix.length;
    for (const issue of issues) {
        const link = `[#${issue.number}](${issue.url})`;
        const separatorLength = links.length ? 2 : 0;
        if (lineLength + separatorLength + link.length > maxMessageLength) {
            lines.push(`${prefix}${links.join(", ")}`);
            prefix = "-> Issues (continued) ";
            links = [];
            lineLength = prefix.length;
        }
        if (lineLength + link.length > maxMessageLength) {
            throw new Error(`Linked issue URL is too long to include: ${issue.url}`);
        }
        lineLength += (links.length ? 2 : 0) + link.length;
        links.push(link);
    }
    if (links.length) {
        lines.push(`${prefix}${links.join(", ")}`);
    }
    return lines;
}

function splitAnnouncement(lines: string[]): string[] {
    const messages: string[] = [];
    let currentMessage = "";
    for (const line of lines) {
        const candidate = currentMessage ? `${currentMessage}\n${line}` : line;
        if (candidate.length > maxMessageLength) {
            if (currentMessage) {
                messages.push(currentMessage);
            }
            currentMessage = line;
        } else {
            currentMessage = candidate;
        }
    }
    if (currentMessage) {
        messages.push(currentMessage);
    }
    return messages;
}

async function getPullRequestSummary({ repo, number }: PullRequestInput) {
    const [pullResponse, reviewsResponse, linkedIssuesResponse] = await Promise.all([
        gh.pulls.get({ owner: githubOwner, repo, pull_number: number }),
        gh.paginate(gh.pulls.listReviews, { owner: githubOwner, repo, pull_number: number, per_page: 100 }),
        gh.graphql<{
            repository: {
                pullRequest: {
                    closingIssuesReferences: {
                        nodes: Array<{ number: number; url: string }>;
                    };
                } | null;
            } | null;
        }>(linkedIssuesQuery, { owner: githubOwner, repo, number })
    ]);
    const linkedPullRequest = linkedIssuesResponse.repository?.pullRequest;
    if (!linkedPullRequest) {
        throw new Error(`Could not retrieve linked issues for ${repo}/${number}`);
    }

    const latestReviews = new Map<number, (typeof reviewsResponse)[number]>();
    for (const review of reviewsResponse) {
        if (!review.user || review.state === "PENDING") {
            continue;
        }
        const latestReview = latestReviews.get(review.user.id);
        if (!latestReview || (review.submitted_at && review.submitted_at > (latestReview.submitted_at ?? ""))) {
            latestReviews.set(review.user.id, review);
        }
    }

    const approvals = [...latestReviews.values()].filter(review => review.state === "APPROVED").length;
    const totalReviews = latestReviews.size;
    const linkedIssues = linkedPullRequest.closingIssuesReferences.nodes;

    return {
        title: `[${repo}#${pullResponse.data.number} - ${pullResponse.data.title}](${pullResponse.data.html_url})`,
        author: formatAuthor(pullResponse.data.user?.login ?? null),
        issueLines: formatIssueLines(linkedIssues),
        reviewSummary: `${approvals}/${totalReviews} approvals`
    };
}

export default {
    data: new SlashCommandBuilder()
        .setName("mergemsg")
        .setDescription("Send a merge message in this channel announcing which PRs are being merged soon")
        .addStringOption(opt =>
            opt.setName("prs")
                .setDescription("The PRs that will be merged as: rebar/number or pylon/number comma-separated eg rebar/1,pylon/2")
                .setRequired(true)
        )
        .addBooleanOption(opt =>
            opt.setName("ping")
                .setDescription("Whether to ping the developer role and linked PR authors. On by default")
                .setRequired(false)
        )
        .setContexts(InteractionContextType.Guild),

    async execute(interaction: ChatInputCommandInteraction) {
        await interaction.deferReply();
        const prsOpt = interaction.options.getString("prs");
        if (!interaction.guild) {
            await interaction.editReply("ERROR: Could not find server this was called from");
            return;
        }
        if (!(interaction.member instanceof GuildMember)) {
            await interaction.editReply("ERROR: Could not find member who called this command");
            return;
        }
        if (!interaction.member.roles.cache.some(r => r.name === permissionRoleName) && !interaction.member.permissions.has(PermissionFlagsBits.Administrator)) {
            await interaction.editReply("ERROR: You do not have permission to use this command");
            return;
        }
        const messages = prsOpt?.split(",").map(pr => {
            const match = /^(rebar|pylon)\/([1-9]\d*)$/.exec(pr.trim());
            if (!match) {
                return undefined;
            }
            const number = Number(match[2]);
            if (!Number.isSafeInteger(number)) {
                return undefined;
            }
            return { repo: match[1] === "rebar" ? "rebar" : "pylon", number };
        });
        if (!messages?.length || messages.some(msg => !msg)) {
            await interaction.editReply("ERROR: Invalid PR format. Please use rebar/number or pylon/number comma-separated");
            return;
        }
        const pullRequests = messages.filter((message): message is PullRequestInput => message !== undefined);
        let summaries: PullRequestSummary[];
        try {
            summaries = await Promise.all(pullRequests.map(getPullRequestSummary));
        } catch (error) {
            console.error("Failed to fetch merge announcement details from GitHub:", error);
            await interaction.editReply("ERROR: Failed to fetch PR details from GitHub. Check the PR numbers and GitHub token permissions.");
            return;
        }

        const ping = interaction.options.getBoolean("ping") !== false;
        const lines = ["🚨 MERGING SOON 🚨"];
        for (const [index, summary] of summaries.entries()) {
            if (index === 0) {
                lines.push("");
            }
            lines.push(
                `${summary.title} - ${summary.author} - ${summary.reviewSummary}`,
                ...summary.issueLines
            );
        }
        if (ping) {
            lines.push("", `<@&${developerRoleId}>`);
        }
        const announcementMessages = splitAnnouncement(lines);
        const mentionedUsers = [...new Set(summaries
            .flatMap(summary => [...summary.author.matchAll(/<@(\d+)>/g)])
            .map(match => match[1]))];
        const channel = interaction.channel;
        if (!channel?.isSendable()) {
            await interaction.editReply("ERROR: Could not send the merge announcement in this channel");
            return;
        }
        for (const message of announcementMessages) {
            await channel.send({
                content: message,
                flags: MessageFlags.SuppressEmbeds,
                allowedMentions: {
                    roles: ping ? [developerRoleId] : [],
                    users: ping ? mentionedUsers : []
                }
            });
        }
        await interaction.deleteReply();
    }
}