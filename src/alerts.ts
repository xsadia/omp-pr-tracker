/** What is worth a notification between two polls. No host imports. */
import type { PullRequest } from "./github.ts";

export interface Alert {
	kind: "ci" | "comment";
	title: string;
	body: string;
}

const MAX_CHECKS = 3;

/**
 * Checks that started failing and comments that appeared since `previous`. A PR that was not in
 * `previous` (just opened, or its repo just registered) raises nothing: its history is not news.
 */
export function findAlerts(previous: readonly PullRequest[], current: readonly PullRequest[]): Alert[] {
	const alerts: Alert[] = [];
	for (const pr of current) {
		const before = previous.find(item => item.url === pr.url);
		if (!before) continue;
		const name = `${pr.repo.slice(pr.repo.indexOf("/") + 1)}#${pr.number}`;

		// Failing again on a new commit is news too, even when no poll saw the checks run in between.
		if (pr.ci === "failure" && (before.ci !== "failure" || before.head !== pr.head)) {
			const more = pr.failing.length - MAX_CHECKS;
			const checks = pr.failing.slice(0, MAX_CHECKS).join(", ") + (more > 0 ? ` and ${more} more` : "");
			alerts.push({ kind: "ci", title: `CI failed on ${name}`, body: checks || pr.title });
		}

		// By id, because times only have seconds; by time too, because deleting a comment brings an
		// older one back into the page.
		const known = new Set(before.activity.map(item => item.id));
		const since = before.activity.at(-1)?.at ?? 0;
		const fresh = pr.activity.filter(item => item.at >= since && !known.has(item.id));
		const latest = fresh.at(-1);
		if (latest) {
			const more = fresh.length > 1 ? ` (+${fresh.length - 1} more)` : "";
			alerts.push({
				kind: "comment",
				title: `${latest.author} ${latest.action} on ${name}${more}`,
				body: latest.excerpt || pr.title,
			});
		}
	}
	return alerts;
}
