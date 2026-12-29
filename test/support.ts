/** A scripted `gh` and raw GitHub answers. */
import { setTimeout as sleep } from "node:timers/promises";
import type { Exec, ExecResult } from "../src/github.ts";

type Raw = Record<string, unknown>;

export const EARLY = "2026-01-01T00:00:00Z";
export const LATE = "2026-01-01T00:01:00Z";

export function check(name: string, conclusion: string | null, run = 1, over: Raw = {}): Raw {
	return {
		name,
		status: conclusion ? "COMPLETED" : "QUEUED",
		conclusion,
		startedAt: conclusion ? EARLY : null,
		checkSuite: { conclusion: null, workflowRun: { databaseId: run, event: "pull_request", workflow: { name: "Tests" } } },
		...over,
	};
}

export function checks(nodes: Raw[], state = "SUCCESS", totalCount = nodes.length): Raw {
	return { nodes: [{ commit: { statusCheckRollup: { state, contexts: { totalCount, nodes } } } }] };
}

export function comment(id: string, login: string, createdAt = EARLY, over: Raw = {}): Raw {
	return { id, author: { __typename: "User", login }, bodyText: `text of ${id}`, createdAt, ...over };
}

export function review(id: string, login: string, state: string, bodyText = "", submittedAt = EARLY): Raw {
	return { id, author: { __typename: "User", login }, bodyText, submittedAt, state };
}

export function pullRequest(over: Raw = {}): Raw {
	return {
		number: 1,
		title: "Title",
		url: "https://github.com/o/a/pull/1",
		isDraft: false,
		mergeable: "MERGEABLE",
		reviewDecision: null,
		headRefOid: "c1",
		repository: { nameWithOwner: "o/a" },
		comments: { totalCount: 0, nodes: [] },
		reviews: { nodes: [] },
		latestOpinionatedReviews: { nodes: [] },
		reviewThreads: { nodes: [] },
		commits: { nodes: [{ commit: { statusCheckRollup: null } }] },
		...over,
	};
}

export function answer(nodes: (Raw | null)[], remaining = 4000, extra: Raw = {}): ExecResult {
	const resetAt = new Date(Date.now() + 30 * 60_000).toISOString();
	const data = { viewer: { login: "me" }, rateLimit: { remaining, resetAt }, search: { issueCount: nodes.length, nodes } };
	return { stdout: JSON.stringify({ data, ...extra }), stderr: "", code: 0, killed: false };
}

export function fakeGh(reply: ExecResult): { exec: Exec; calls: number; reply: ExecResult } {
	const gh = {
		reply,
		calls: 0,
		exec: async (): Promise<ExecResult> => {
			gh.calls++;
			// Long enough for two sessions to meet at the lock.
			await sleep(20);
			return gh.reply;
		},
	};
	return gh;
}
