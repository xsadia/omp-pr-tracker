import assert from "node:assert/strict";
import { test } from "node:test";
import { findAlerts } from "../src/alerts.ts";
import { fetchPullRequests, type PullRequest } from "../src/github.ts";
import { answer, check, checks, comment, EARLY, fakeGh, LATE, pullRequest, review } from "./support.ts";

async function parse(over: Record<string, unknown>, previous: PullRequest[] = []): Promise<PullRequest> {
	const { prs } = await fetchPullRequests(fakeGh(answer([pullRequest(over)])).exec, ["o/a"], previous);
	return prs[0]!;
}
const titles = (before: PullRequest, after: PullRequest): string[] => findAlerts([before], [after]).map(alert => alert.title);

test("CI status", async t => {
	const otherWorkflow = { checkSuite: { conclusion: "FAILURE", workflowRun: { databaseId: 9, event: "pull_request", workflow: { name: "Lint" } } } };
	const cases: [string, Record<string, unknown>, string][] = [
		["no checks", { nodes: [{ commit: { statusCheckRollup: null } }] }, "none"],
		["superseded run, reported failing by GitHub", checks([check("x", "CANCELLED", 1), check("x", "SUCCESS", 2)], "FAILURE"), "success"],
		[
			"failed gate of a superseded run whose replacement has not reached it",
			checks([check("build", "CANCELLED", 1), check("gate", "FAILURE", 1), check("build", null, 2)]),
			"pending",
		],
		["cancelled run without a newer one", checks([check("x", "CANCELLED", 1)]), "failure"],
		["failed job of an older run that was not cancelled", checks([check("x", "FAILURE", 1), check("y", "SUCCESS", 2)]), "failure"],
		["failed job queued again", checks([check("x", null), check("x", "FAILURE")]), "pending"],
		["failed job that passed on retry", checks([check("x", "SUCCESS", 1, { startedAt: LATE }), check("x", "FAILURE")]), "success"],
		["same job name failing in another workflow", checks([check("x", "FAILURE", 9, otherWorkflow), check("x", "SUCCESS", 10)]), "failure"],
		["commit status", checks([{ context: "ci", state: "ERROR" }]), "failure"],
		["check without a workflow run", checks([check("x", "SUCCESS", 1, { checkSuite: null })]), "success"],
		["more checks than one page", checks([check("x", "SUCCESS")], "FAILURE", 140), "failure"],
	];
	for (const [name, commits, expected] of cases) {
		await t.test(name, async () => assert.equal((await parse({ commits })).ci, expected));
	}
});

test("text from GitHub cannot carry terminal escapes", async () => {
	assert.equal((await parse({ title: "a\u001b[31mb\nc" })).title, "a[31mb c");
});

test("review falls back to the reviews where the branch requires none", async () => {
	assert.equal((await parse({ latestOpinionatedReviews: { nodes: [{ state: "APPROVED" }] } })).review, "approved");
});

test("conflicts stay while GitHub recomputes mergeability", async () => {
	const before = await parse({ mergeable: "CONFLICTING" });
	assert.equal((await parse({ mergeable: "UNKNOWN" }, [before])).conflicts, true);
});

test("CI alerts", async t => {
	const passing = await parse({ commits: checks([check("x", "SUCCESS")]) });
	const failing = await parse({ commits: checks(["a", "b", "c", "d"].map(name => check(name, "FAILURE"))) });
	const nextCommit = { ...failing, head: "c2" };

	await t.test("once when checks start failing", () => {
		assert.deepEqual(findAlerts([passing], [failing]), [{ kind: "ci", title: "CI failed on a#1", body: "a, b, c and 1 more" }]);
		assert.deepEqual(findAlerts([failing], [failing]), []);
	});
	await t.test("again when the next commit fails", () => assert.deepEqual(titles(failing, nextCommit), ["CI failed on a#1"]));
	await t.test("not when they recover", () => assert.deepEqual(titles(failing, passing), []));
	await t.test("not for a PR seen for the first time", () => assert.deepEqual(findAlerts([], [failing]), []));
});

test("comment alerts", async t => {
	const comments = (...nodes: unknown[]) => ({ comments: { totalCount: nodes.length, nodes } });
	const reviews = (...nodes: unknown[]) => ({ reviews: { nodes } });
	const quiet = await parse({});
	const one = await parse(comments(comment("1", "ana")));

	await t.test("a first comment, with its text", () => {
		assert.deepEqual(findAlerts([quiet], [one]), [{ kind: "comment", title: "ana commented on a#1", body: "text of 1" }]);
		assert.deepEqual(findAlerts([one], [one]), []);
	});
	await t.test("a second comment in the same second", async () => {
		assert.deepEqual(titles(one, await parse(comments(comment("1", "ana"), comment("2", "bia")))), ["bia commented on a#1"]);
	});
	await t.test("several at once are one alert", async () => {
		const three = await parse(comments(comment("1", "ana"), comment("2", "bia", LATE), comment("3", "caio", LATE)));
		assert.deepEqual(titles(one, three), ["caio commented on a#1 (+1 more)"]);
	});
	await t.test("a deleted comment that brings an older one back is not news", async () => {
		const late = await parse(comments(comment("2", "bia", LATE)));
		assert.deepEqual(titles(late, await parse(comments(comment("1", "ana", EARLY)))), []);
	});
	await t.test("your own and bots' comments are ignored", async () => {
		const bot = comment("3", "ci", LATE, { author: { __typename: "Bot", login: "ci" } });
		assert.deepEqual(titles(quiet, await parse(comments(comment("2", "me"), bot))), []);
	});
	await t.test("a thread comment, which has no text of its own, shows the PR title", async () => {
		assert.deepEqual(findAlerts([quiet], [await parse(reviews(review("r", "ana", "COMMENTED")))]), [
			{ kind: "comment", title: "ana commented on a#1", body: "Title" },
		]);
	});
	await t.test("reviews", async () => {
		assert.deepEqual(titles(quiet, await parse(reviews(review("r", "ana", "CHANGES_REQUESTED")))), ["ana requested changes on a#1"]);
		assert.deepEqual(titles(quiet, await parse(reviews(review("r", "ana", "APPROVED")))), []);
		assert.deepEqual(titles(quiet, await parse(reviews(review("r", "ana", "APPROVED", "nice")))), ["ana approved with a comment on a#1"]);
	});
	await t.test("a deleted account", async () => {
		assert.deepEqual(titles(quiet, await parse(comments(comment("1", "", EARLY, { author: null })))), ["ghost commented on a#1"]);
	});
});
