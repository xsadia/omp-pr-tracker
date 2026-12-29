import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { type State, Store } from "../src/store.ts";
import { answer, check, checks, comment, fakeGh, pullRequest } from "./support.ts";

const FAILED = { stdout: "", stderr: "gh: Bad credentials (HTTP 401)\n", code: 1, killed: false };

async function setup(t: TestContext) {
	const dir = await mkdtemp(path.join(tmpdir(), "pr-tracker-"));
	t.after(() => rm(dir, { recursive: true }));
	const gh = fakeGh(answer([pullRequest()]));
	const store = new Store(dir, gh.exec);
	return { dir, gh, store, other: new Store(dir, gh.exec) };
}
const minutesToNext = (state: State): number => Math.round((state.snapshot!.nextAt - Date.now()) / 60_000);

test("asks nothing without repos", async t => {
	const { gh, store } = await setup(t);
	assert.deepEqual(await store.sync(false), { repos: [], alerts: [] });
	assert.equal(gh.calls, 0);
});

test("sessions share one poll, and only one of them raises its alerts", async t => {
	const { gh, store, other } = await setup(t);
	assert.equal(await store.add("o/a"), true);
	assert.equal(await store.add("o/a"), false);
	await Promise.all([store.sync(false), other.sync(false)]);
	assert.equal(gh.calls, 1);

	gh.reply = answer([
		pullRequest({ commits: checks([check("x", "FAILURE")]), comments: { totalCount: 1, nodes: [comment("1", "ana")] } }),
	]);
	const polled = await store.sync(true);
	assert.deepEqual(polled.alerts.map(alert => alert.kind), ["ci", "comment"]);
	const read = await other.sync(false);
	assert.deepEqual(read.alerts, []);
	assert.equal(read.snapshot!.prs[0]!.ci, "failure");
});

test("what happened while GitHub was unreachable is still reported afterwards", async t => {
	const { gh, store } = await setup(t);
	await store.add("o/a");
	await store.sync(false);
	gh.reply = FAILED;
	assert.deepEqual((await store.sync(true)).alerts, []);
	gh.reply = answer([pullRequest({ commits: checks([check("x", "FAILURE")]) })]);
	assert.equal((await store.sync(true)).alerts.length, 1);
});

test("failures keep the list and back off", async t => {
	const { gh, store } = await setup(t);
	await store.add("o/a");
	await store.sync(false);
	gh.reply = FAILED;
	const waits: number[] = [];
	let state!: State;
	for (let i = 0; i < 6; i++) {
		state = await store.sync(true);
		waits.push(minutesToNext(state));
	}
	assert.deepEqual(waits, [1, 2, 4, 8, 15, 15]);
	assert.equal(state.snapshot!.prs.length, 1);
	assert.match(state.snapshot!.error!, /401/);

	const { calls } = gh;
	await store.sync(false);
	assert.equal(gh.calls, calls);
	// A changed registration asks at once, but only once.
	await store.add("o/b");
	await store.sync(false);
	await store.sync(false);
	assert.equal(gh.calls, calls + 1);
	// Removal shows even while GitHub is unreachable, in any letter case.
	assert.equal(await store.remove("O/A"), true);
	assert.deepEqual((await store.sync(false)).snapshot!.prs, []);
});

test("a low quota waits for its reset", async t => {
	const { gh, store } = await setup(t);
	await store.add("o/a");
	gh.reply = answer([pullRequest()], 100);
	assert.equal(minutesToNext(await store.sync(false)), 30);
});

test("GitHub errors are reported", async t => {
	const { gh, store } = await setup(t);
	await store.add("o/a");
	gh.reply = answer([pullRequest(), null, {}], 4000, { errors: [{ message: "Forbidden field" }] });
	const partial = await store.sync(true);
	assert.equal(partial.snapshot!.error, "Forbidden field");
	assert.equal(partial.snapshot!.prs.length, 1);
	gh.reply = { ...FAILED, stdout: '{"data":null,"errors":[{"message":"API rate limit exceeded"}]}' };
	assert.equal((await store.sync(true)).snapshot!.error, "API rate limit exceeded");
	gh.reply = { stdout: "", stderr: "", code: -1, killed: true };
	assert.equal((await store.sync(true)).snapshot!.error, "gh timed out");
});

test("a lock blocks polling until it is stale", async t => {
	const { dir, gh, store } = await setup(t);
	await store.add("o/a");
	const lock = path.join(dir, "poll.lock");
	await writeFile(lock, "1");
	await store.sync(true);
	assert.equal(gh.calls, 0);
	const old = new Date(Date.now() - 60_000);
	await utimes(lock, old, old);
	await store.sync(true);
	await store.sync(true);
	assert.equal(gh.calls, 1);
});

test("a cache that is broken or from another version is fetched again, without alerts", async t => {
	const { dir, gh, store } = await setup(t);
	await store.add("o/a");
	gh.reply = answer([pullRequest({ commits: checks([check("x", "FAILURE")]) })]);
	for (const text of ["{bro", '{"repos":["o/a"],"prs":[{"url":"https://github.com/o/a/pull/1"}],"nextAt":9e15}']) {
		await writeFile(path.join(dir, "cache.json"), text);
		const { calls } = gh;
		assert.deepEqual((await store.sync(false)).alerts, []);
		assert.equal(gh.calls, calls + 1);
	}
});

test("a broken config is reported, never overwritten", async t => {
	const { dir, store } = await setup(t);
	const config = path.join(dir, "config.json");
	await writeFile(config, "{bro");
	await assert.rejects(store.sync(false), /not valid/);
	await assert.rejects(store.add("o/a"), /not valid/);
	assert.equal(await readFile(config, "utf8"), "{bro");
});
