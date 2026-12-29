/** GitHub queries through the `gh` CLI and their parsing. No host imports. */

export interface ExecResult {
	stdout: string;
	stderr: string;
	code: number;
	killed: boolean;
}
export type Exec = (
	command: string,
	args: string[],
	options?: { timeout?: number; cwd?: string },
) => Promise<ExecResult>;

export type Ci = "success" | "failure" | "pending" | "none";
export type Review = "draft" | "approved" | "changes" | "required" | "none";

/** A comment or review someone else left; bots and your own are not listed. */
export interface Activity {
	id: string;
	at: number;
	author: string;
	action: string;
	/** Start of the text, on one line; empty for a review that only has thread comments. */
	excerpt: string;
}

export interface PullRequest {
	repo: string;
	number: number;
	title: string;
	url: string;
	/** Commit the checks ran on. */
	head: string;
	ci: Ci;
	/** Names of the failed checks. */
	failing: string[];
	review: Review;
	conflicts: boolean;
	unresolved: number;
	comments: number;
	activity: Activity[];
}

export interface PullRequestList {
	prs: PullRequest[];
	/** Matches on GitHub; above `prs.length` when the page is full. */
	total: number;
	rate: { remaining: number; resetAt: number };
	/** GitHub answered with data and an error (e.g. one field is forbidden). */
	warning?: string;
}

/** The latest attempt of each check on the head commit. */
export interface Checks {
	failing: string[];
	pending: string[];
	passed: number;
	skipped: number;
	/** Checks past the first page, not looked at. */
	uncounted: number;
}

export interface Remark {
	author: string;
	at: number;
	body: string;
	/** URL of the review a thread comment was submitted with. */
	review?: string;
}

/** Something said on a PR: a review thread, a review or a comment. */
export interface Topic {
	kind: "Review thread" | "Review" | "Comment";
	url: string;
	/** Where a thread is, or what a review decided; empty for a comment. */
	label: string;
	/** Only threads can be resolved. */
	resolved: boolean;
	/** Diff a thread was opened on. */
	hunk?: string;
	/** Oldest first; only threads have more than one. */
	remarks: Remark[];
}

export interface Details {
	head: string;
	base: string;
	additions: number;
	deletions: number;
	files: number;
	checks: Checks;
	/** Unresolved threads, reviews, comments, resolved threads; reviews and comments newest first. */
	topics: Topic[];
}

const TIMEOUT_MS = 30_000;
const PAGE = 50;

const ROLLUP = `statusCheckRollup{state contexts(first:100){totalCount nodes{
  ... on CheckRun{name status conclusion startedAt checkSuite{conclusion workflowRun{databaseId event workflow{name}}}}
  ... on StatusContext{context state}
}}}`;

const LIST_QUERY = `query($q:String!){
  viewer{login}
  rateLimit{remaining resetAt}
  search(query:$q,type:ISSUE,first:${PAGE}){issueCount nodes{... on PullRequest{
    number title url isDraft mergeable reviewDecision headRefOid
    repository{nameWithOwner}
    comments(last:10){totalCount nodes{id author{__typename login} bodyText createdAt}}
    reviews(last:20){nodes{id author{__typename login} bodyText submittedAt state}}
    latestOpinionatedReviews(first:20){nodes{state}}
    reviewThreads(first:100){nodes{isResolved}}
    commits(last:1){nodes{commit{${ROLLUP}}}}
  }}}
}`;

const DETAILS_QUERY = `query($owner:String!,$name:String!,$number:Int!){
  repository(owner:$owner,name:$name){pullRequest(number:$number){
    headRefName baseRefName additions deletions changedFiles
    comments(last:20){nodes{url author{login} bodyText createdAt}}
    reviews(last:50){nodes{url author{login} state bodyText submittedAt}}
    reviewThreads(first:100){nodes{isResolved path line originalLine comments(first:50){nodes{url diffHunk author{login} bodyText createdAt pullRequestReview{url}}}}}
    commits(last:1){nodes{commit{${ROLLUP}}}}
  }}
}`;

/** Drops control and bidi-override characters: PR text is written by others and is drawn raw in the terminal. */
export function clean(text: string): string {
	return text.replace(/\r\n?/g, "\n").replace(/[\0-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, "");
}
const oneLine = (text: string): string => clean(text).replace(/\s+/g, " ").trim();

interface Nodes<T> {
	nodes: (T | null)[] | null;
}
const present = <T>(list: Nodes<T> | null | undefined): T[] =>
	(list?.nodes ?? []).filter((node): node is T => node !== null && Object.keys(node as object).length > 0);

function failure(result: ExecResult): Error {
	if (result.killed) return new Error("gh timed out");
	const line = clean(result.stderr)
		.split("\n")
		.find(text => text.trim());
	return new Error(line?.trim() ?? `gh exited with code ${result.code}`);
}

async function graphql<T>(
	exec: Exec,
	query: string,
	variables: Record<string, string | number>,
): Promise<{ data: T; warning?: string }> {
	const args = ["api", "graphql", "-f", `query=${query}`];
	for (const [name, value] of Object.entries(variables)) {
		args.push(typeof value === "number" ? "-F" : "-f", `${name}=${value}`);
	}
	const result = await exec("gh", args, { timeout: TIMEOUT_MS });
	// gh exits 1 on any GraphQL error but still prints the body, which may hold usable data.
	let body: { data?: T | null; errors?: { message: string }[] } | undefined;
	try {
		body = JSON.parse(result.stdout);
	} catch {
		throw failure(result);
	}
	const message = body?.errors?.[0]?.message;
	if (!body?.data) throw message ? new Error(oneLine(message)) : failure(result);
	return { data: body.data, warning: message && oneLine(message) };
}

interface RawCheck {
	name?: string;
	status?: string;
	conclusion?: string | null;
	startedAt?: string | null;
	checkSuite?: {
		conclusion: string | null;
		workflowRun: { databaseId: number; event: string; workflow: { name: string } } | null;
	} | null;
	context?: string;
	state?: string;
}
type RawCommits = Nodes<{
	commit: { statusCheckRollup: { state: string; contexts: Nodes<RawCheck> & { totalCount: number } } | null };
}>;

function summarizeChecks(commits: RawCommits): Checks {
	const contexts = present(commits)[0]?.commit.statusCheckRollup?.contexts;
	const all = present(contexts);
	// A run that a newer one of the same workflow cancelled does not count at all: its "always" jobs
	// report FAILURE, long before the newer run gets to the job of the same name.
	const newestRun = new Map<string, number>();
	const cancelledRuns = new Set<number>();
	for (const check of all) {
		const run = check.checkSuite?.workflowRun;
		if (!run) continue;
		const workflow = JSON.stringify([run.workflow.name, run.event]);
		newestRun.set(workflow, Math.max(run.databaseId, newestRun.get(workflow) ?? 0));
		if (check.conclusion === "CANCELLED" || check.checkSuite?.conclusion === "CANCELLED") {
			cancelledRuns.add(run.databaseId);
		}
	}
	// Of a check's remaining attempts (a job run again) the newest counts. A queued one has not
	// started yet, which makes it the newest.
	const started = (check: RawCheck): number => (check.startedAt ? Date.parse(check.startedAt) : Number.POSITIVE_INFINITY);
	const latest = new Map<string, RawCheck>();
	for (const check of all) {
		const run = check.checkSuite?.workflowRun;
		if (run && cancelledRuns.has(run.databaseId)) {
			const newest = newestRun.get(JSON.stringify([run.workflow.name, run.event]));
			if (newest !== run.databaseId) continue;
		}
		const key = JSON.stringify([check.name ?? check.context, run?.workflow.name, run?.event]);
		const other = latest.get(key);
		if (!other || started(check) >= started(other)) latest.set(key, check);
	}
	const checks: Checks = {
		failing: [],
		pending: [],
		passed: 0,
		skipped: 0,
		uncounted: (contexts?.totalCount ?? 0) - all.length,
	};
	for (const check of latest.values()) {
		const label = oneLine(check.name ?? check.context ?? "unnamed check");
		const unfinished = check.status !== undefined && check.status !== "COMPLETED";
		switch (unfinished ? "PENDING" : (check.conclusion ?? check.state)) {
			case "SUCCESS":
			case "NEUTRAL":
				checks.passed++;
				break;
			case "SKIPPED":
				checks.skipped++;
				break;
			case "PENDING":
			case "EXPECTED":
				checks.pending.push(label);
				break;
			default:
				checks.failing.push(label);
		}
	}
	return checks;
}

interface RawAuthored {
	id: string;
	author: { __typename: string; login: string } | null;
	bodyText: string;
}

interface RawPullRequest {
	headRefOid: string;
	number: number;
	title: string;
	url: string;
	isDraft: boolean;
	mergeable: "MERGEABLE" | "CONFLICTING" | "UNKNOWN";
	reviewDecision: "APPROVED" | "CHANGES_REQUESTED" | "REVIEW_REQUIRED" | null;
	repository: { nameWithOwner: string };
	comments: Nodes<RawAuthored & { createdAt: string }> & { totalCount: number };
	reviews: Nodes<RawAuthored & { submittedAt: string | null; state: string }> | null;
	latestOpinionatedReviews: Nodes<{ state: string }> | null;
	reviewThreads: Nodes<{ isResolved: boolean }>;
	commits: RawCommits;
}

const REVIEW_ACTIONS: Record<string, string> = {
	COMMENTED: "commented",
	CHANGES_REQUESTED: "requested changes",
	APPROVED: "approved with a comment",
};
const EXCERPT = 140;

function activityOf(raw: RawPullRequest, viewer: string): Activity[] {
	const activity: Activity[] = [];
	const push = (item: RawAuthored, at: string, action: string): void => {
		if (item.author?.login === viewer || item.author?.__typename === "Bot") return;
		const text = [...oneLine(item.bodyText)];
		activity.push({
			id: item.id,
			at: Date.parse(at),
			author: item.author ? oneLine(item.author.login) : "ghost",
			action,
			excerpt: text.length > EXCERPT ? `${text.slice(0, EXCERPT).join("")}…` : text.join(""),
		});
	};
	for (const comment of present(raw.comments)) push(comment, comment.createdAt, "commented");
	// Replies in review threads arrive here too, each as a COMMENTED review of its own.
	for (const review of present(raw.reviews)) {
		const action = REVIEW_ACTIONS[review.state];
		if (!review.submittedAt || !action || (review.state === "APPROVED" && !review.bodyText.trim())) continue;
		push(review, review.submittedAt, action);
	}
	return activity.sort((a, b) => a.at - b.at);
}

function ciOf(checks: Checks, commits: RawCommits): Ci {
	if (checks.failing.length > 0) return "failure";
	if (checks.uncounted > 0) {
		// Some checks were not looked at: GitHub's own summary covers them.
		const state = present(commits)[0]?.commit.statusCheckRollup?.state;
		if (state === "FAILURE" || state === "ERROR") return "failure";
		if (state !== "SUCCESS") return "pending";
	}
	if (checks.pending.length > 0) return "pending";
	return checks.passed + checks.skipped > 0 ? "success" : "none";
}

function reviewOf(raw: RawPullRequest): Review {
	if (raw.isDraft) return "draft";
	// `reviewDecision` is null where the base branch requires no review, even when someone reviewed.
	const states = present(raw.latestOpinionatedReviews).map(review => review.state);
	const decision =
		raw.reviewDecision ?? ["CHANGES_REQUESTED", "APPROVED"].find(state => states.includes(state)) ?? null;
	if (decision === "CHANGES_REQUESTED") return "changes";
	if (decision === "APPROVED") return "approved";
	return decision === "REVIEW_REQUIRED" ? "required" : "none";
}

/** Every open PR of the signed-in user in `repos`, most recently updated first. */
export async function fetchPullRequests(
	exec: Exec,
	repos: readonly string[],
	previous: readonly PullRequest[],
): Promise<PullRequestList> {
	const q = `is:pr is:open author:@me sort:updated-desc ${repos.map(repo => `repo:${repo}`).join(" ")}`;
	const { data, warning } = await graphql<{
		viewer: { login: string };
		rateLimit: { remaining: number; resetAt: string };
		search: (Nodes<RawPullRequest> & { issueCount: number }) | null;
	}>(exec, LIST_QUERY, { q });
	if (!data.search) throw new Error(warning ?? "GitHub returned no search result");
	const prs = present(data.search).map((raw): PullRequest => {
		const checks = summarizeChecks(raw.commits);
		return {
			repo: raw.repository.nameWithOwner,
			number: raw.number,
			title: oneLine(raw.title),
			url: raw.url,
			head: raw.headRefOid,
			ci: ciOf(checks, raw.commits),
			failing: checks.failing,
			review: reviewOf(raw),
			// GitHub recomputes mergeability lazily and says UNKNOWN meanwhile: keep the last answer.
			conflicts:
				raw.mergeable === "UNKNOWN"
					? (previous.find(pr => pr.url === raw.url)?.conflicts ?? false)
					: raw.mergeable === "CONFLICTING",
			unresolved: present(raw.reviewThreads).filter(thread => !thread.isResolved).length,
			comments: raw.comments.totalCount,
			activity: activityOf(raw, data.viewer.login),
		};
	});
	return {
		prs,
		total: data.search.issueCount,
		rate: { remaining: data.rateLimit.remaining, resetAt: Date.parse(data.rateLimit.resetAt) },
		warning,
	};
}

interface RawRemark {
	url: string;
	author: { login: string } | null;
	bodyText: string;
	createdAt: string;
}
interface RawDetails {
	headRefName: string;
	baseRefName: string;
	additions: number;
	deletions: number;
	changedFiles: number;
	comments: Nodes<RawRemark>;
	reviews: Nodes<RawReview> | null;
	reviewThreads: Nodes<RawThread>;
	commits: RawCommits;
}

type RawReview = Omit<RawRemark, "createdAt"> & { state: string; submittedAt: string | null };

interface RawThread {
	isResolved: boolean;
	path: string;
	/** Null once the line is gone from the diff. */
	line: number | null;
	originalLine: number | null;
	comments: Nodes<RawRemark & { diffHunk: string; pullRequestReview: { url: string } | null }>;
}

/**
 * Reviews with text, and the last decision of each reviewer, newest first. GitHub's `latestReviews`
 * would leave out whoever was asked to review again, even while their requested changes still count.
 */
function reviewTopics(raw: RawDetails): Topic[] {
	const decided = new Set<string | undefined>();
	const topics: Topic[] = [];
	for (const review of present(raw.reviews).reverse()) {
		// Your own review that was not submitted yet.
		if (!review.submittedAt) continue;
		// A review without text or decision only carries thread comments.
		const decision = review.state !== "COMMENTED" && !decided.has(review.author?.login);
		if (decision) decided.add(review.author?.login);
		if (!decision && !review.bodyText.trim()) continue;
		topics.push({
			kind: "Review",
			url: review.url,
			label: review.state.toLowerCase().replaceAll("_", " "),
			resolved: false,
			remarks: [remark(review, review.submittedAt)],
		});
	}
	return topics;
}

function threadTopic(thread: RawThread): Topic[] {
	const comments = present(thread.comments);
	const [opening] = comments;
	if (!opening) return [];
	const line = thread.line ?? thread.originalLine;
	const where = line === null ? thread.path : `${thread.path}:${line}`;
	return [
		{
			kind: "Review thread",
			url: opening.url,
			label: oneLine(thread.line === null ? `${where} (outdated)` : where),
			resolved: thread.isResolved,
			hunk: clean(opening.diffHunk),
			remarks: comments.map(comment => ({
				...remark(comment, comment.createdAt),
				review: comment.pullRequestReview?.url,
			})),
		},
	];
}

function remark(raw: { author: { login: string } | null; bodyText: string }, at: string): Remark {
	return { author: raw.author ? oneLine(raw.author.login) : "ghost", at: Date.parse(at), body: clean(raw.bodyText).trim() };
}

export async function fetchDetails(exec: Exec, pr: PullRequest): Promise<Details> {
	const [owner, name] = pr.repo.split("/");
	const { data, warning } = await graphql<{ repository: { pullRequest: RawDetails | null } | null }>(
		exec,
		DETAILS_QUERY,
		{ owner, name, number: pr.number },
	);
	const raw = data.repository?.pullRequest;
	if (!raw) throw new Error(warning ?? "Pull request not found");
	const threads = present(raw.reviewThreads).flatMap(threadTopic);
	return {
		head: oneLine(raw.headRefName),
		base: oneLine(raw.baseRefName),
		additions: raw.additions,
		deletions: raw.deletions,
		files: raw.changedFiles,
		checks: summarizeChecks(raw.commits),
		topics: [
			...threads.filter(thread => !thread.resolved),
			...reviewTopics(raw),
			...present(raw.comments)
				.map(
					(comment): Topic => ({
						kind: "Comment",
						url: comment.url,
						label: "",
						resolved: false,
						remarks: [remark(comment, comment.createdAt)],
					}),
				)
				.reverse(),
			...threads.filter(thread => thread.resolved),
		],
	};
}

/** Canonical `owner/name` of `target` (name or URL), or of the repository at `cwd` without one. */
export async function resolveRepo(exec: Exec, target: string | undefined, cwd: string): Promise<string> {
	const args = ["repo", "view", "--json", "nameWithOwner", "--jq", ".nameWithOwner"];
	if (target) args.push("--", target);
	const result = await exec("gh", args, { timeout: TIMEOUT_MS, cwd });
	if (result.code !== 0) throw failure(result);
	return result.stdout.trim();
}
