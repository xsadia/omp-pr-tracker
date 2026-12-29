/**
 * State files shared by every omp session: `config.json` (registered repos) and `cache.json` (last
 * poll). Whichever session finds the cache due takes `poll.lock` and fetches; the others read its
 * result, so the request rate does not grow with open sessions. No host imports.
 */
import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { type Alert, findAlerts } from "./alerts.ts";
import { type Exec, fetchPullRequests, type PullRequest } from "./github.ts";

export const POLL_MS = 60_000;
const MAX_BACKOFF_MS = 15 * 60_000;
/** Below this many GraphQL points, wait for the hourly reset: `gh` elsewhere shares the quota. */
const RATE_FLOOR = 500;
/** Longer than a request can take: a lock this old belongs to a session that died. */
const LOCK_STALE_MS = 45_000;

/** Raise when `Snapshot` changes: a cache of another version is fetched again, not misread. */
const VERSION = 2;

export interface Snapshot {
	version: number;
	repos: string[];
	prs: PullRequest[];
	total: number;
	/** Last successful fetch, 0 before the first. */
	fetchedAt: number;
	nextAt: number;
	failures: number;
	error?: string;
}

export interface State {
	repos: string[];
	snapshot?: Snapshot;
	/** News from the poll this call made; empty when another session polled, which then tells them. */
	alerts: Alert[];
	/** The state files themselves could not be used. */
	error?: string;
}

export const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

const hasCode = (error: unknown, code: string): boolean => (error as NodeJS.ErrnoException)?.code === code;

/** Never polled, the poll interval passed, or the registered repos changed since. */
const isDue = (snapshot: Snapshot | undefined, repos: readonly string[]): boolean =>
	!snapshot || Date.now() >= snapshot.nextAt || snapshot.repos.join() !== repos.join();

export class Store {
	readonly #dir: string;
	readonly #exec: Exec;

	constructor(dir: string, exec: Exec) {
		this.#dir = dir;
		this.#exec = exec;
	}

	async repos(): Promise<string[]> {
		const file = path.join(this.#dir, "config.json");
		let text: string;
		try {
			text = await readFile(file, "utf8");
		} catch (error) {
			if (hasCode(error, "ENOENT")) return [];
			throw error;
		}
		let repos: unknown;
		try {
			repos = JSON.parse(text).repos;
		} catch {
			// Reported below: never treat a broken file as empty, or the next `add` would erase it.
		}
		if (!Array.isArray(repos) || !repos.every(repo => typeof repo === "string")) {
			throw new Error(`${file} is not valid: expected {"repos": ["owner/name"]}`);
		}
		return repos;
	}

	/** Registers `repo`; false when it already was. */
	async add(repo: string): Promise<boolean> {
		const repos = await this.repos();
		if (repos.includes(repo)) return false;
		await this.#write("config.json", { repos: [...repos, repo].sort() });
		return true;
	}

	/** Unregisters `repo` (any letter case); false when it was not registered. */
	async remove(repo: string): Promise<boolean> {
		const repos = await this.repos();
		const kept = repos.filter(name => name.toLowerCase() !== repo.toLowerCase());
		if (kept.length === repos.length) return false;
		await this.#write("config.json", { repos: kept });
		return true;
	}

	/** Current state, fetching first when a poll is due (or `force`) and no other session is on it. */
	async sync(force: boolean): Promise<State> {
		const repos = await this.repos();
		if (repos.length === 0) return { repos, alerts: [] };
		let alerts: Alert[] = [];
		let snapshot = await this.#cache();
		if ((force || isDue(snapshot, repos)) && (await this.#lock())) {
			try {
				// Another session may have polled between the first read and the lock.
				snapshot = await this.#cache();
				if (force || isDue(snapshot, repos)) {
					const previous = snapshot?.prs ?? [];
					snapshot = await this.#poll(repos, snapshot);
					await this.#write("cache.json", snapshot);
					alerts = findAlerts(previous, snapshot.prs);
				}
			} finally {
				await rm(this.#lockFile, { force: true });
			}
		}
		return { repos, snapshot, alerts };
	}

	async #poll(repos: string[], previous: Snapshot | undefined): Promise<Snapshot> {
		try {
			const { prs, total, rate, warning } = await fetchPullRequests(this.#exec, repos, previous?.prs ?? []);
			const now = Date.now();
			const nextAt = rate.remaining < RATE_FLOOR ? Math.max(rate.resetAt, now + POLL_MS) : now + POLL_MS;
			return { version: VERSION, repos, prs, total, fetchedAt: now, nextAt, failures: 0, error: warning };
		} catch (error) {
			const failures = (previous?.failures ?? 0) + 1;
			const prs = (previous?.prs ?? []).filter(pr => repos.includes(pr.repo));
			return {
				version: VERSION,
				repos,
				prs,
				total: prs.length,
				fetchedAt: previous?.fetchedAt ?? 0,
				nextAt: Date.now() + Math.min(POLL_MS * 2 ** (failures - 1), MAX_BACKOFF_MS),
				failures,
				error: errorText(error),
			};
		}
	}

	async #cache(): Promise<Snapshot | undefined> {
		try {
			const snapshot: Snapshot = JSON.parse(await readFile(path.join(this.#dir, "cache.json"), "utf8"));
			return snapshot.version === VERSION ? snapshot : undefined;
		} catch (error) {
			if (hasCode(error, "ENOENT") || error instanceof SyntaxError) return undefined;
			throw error;
		}
	}

	get #lockFile(): string {
		return path.join(this.#dir, "poll.lock");
	}

	async #lock(): Promise<boolean> {
		try {
			await writeFile(this.#lockFile, String(process.pid), { flag: "wx" });
			return true;
		} catch (error) {
			if (!hasCode(error, "EEXIST")) throw error;
		}
		const age = await stat(this.#lockFile).then(
			info => Date.now() - info.mtimeMs,
			() => 0,
		);
		// Only cleared here: the next tick competes for it again.
		if (age > LOCK_STALE_MS) await rm(this.#lockFile, { force: true });
		return false;
	}

	/** Atomic, so another session never reads half a file. */
	async #write(name: string, value: unknown): Promise<void> {
		await mkdir(this.#dir, { recursive: true });
		const file = path.join(this.#dir, name);
		const temporary = `${file}.${process.pid}.tmp`;
		await writeFile(temporary, `${JSON.stringify(value, null, "\t")}\n`);
		await rename(temporary, file);
	}
}
