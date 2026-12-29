/** @jsxImportSource @oh-my-pi/pi-tui */
/** The widget over the prompt and the `/prs` panel. */
import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { type KeyEvent, signal } from "@oh-my-pi/pi-tui";
import { padTo, truncate, visibleWidth, wrap } from "@oh-my-pi/pi-tui/text/width";
import type { Check } from "./check.ts";
import type { Ci, Details, PullRequest, Remark, Review, Topic } from "./github.ts";
import { errorText, type State } from "./store.ts";

type Theme = ExtensionContext["ui"]["theme"];

const WIDGET_ROWS = 8;
const MIN_TITLE = 12;

const CI: Record<Ci, { symbol: string; color: string; label: string }> = {
	success: { symbol: "status.success", color: "success", label: "passing" },
	failure: { symbol: "status.error", color: "error", label: "failing" },
	pending: { symbol: "status.running", color: "warning", label: "running" },
	none: { symbol: "status.shadowed", color: "dim", label: "no checks" },
};
const REVIEW: Record<Review, { color: string; label: string }> = {
	draft: { color: "muted", label: "draft" },
	approved: { color: "success", label: "approved" },
	changes: { color: "error", label: "changes requested" },
	required: { color: "warning", label: "review required" },
	none: { color: "dim", label: "no review" },
};

function ago(at: number): string {
	const seconds = Math.max(0, Math.round((Date.now() - at) / 1000));
	if (seconds < 60) return `${seconds}s ago`;
	if (seconds < 3600) return `${Math.floor(seconds / 60)}m ago`;
	if (seconds < 86_400) return `${Math.floor(seconds / 3600)}h ago`;
	return `${Math.floor(seconds / 86_400)}d ago`;
}
const plural = (count: number, noun: string): string => `${count} ${noun}${count === 1 ? "" : "s"}`;

function ciGlyph(theme: Theme, ci: Ci): string {
	return theme.fg(CI[ci].color, theme.symbols.symbol(CI[ci].symbol));
}

function statusText(theme: Theme, pr: PullRequest): string {
	const parts = [theme.fg(REVIEW[pr.review].color, REVIEW[pr.review].label)];
	if (pr.conflicts) parts.push(theme.fg("error", "conflicts"));
	if (pr.unresolved > 0) parts.push(theme.fg("warning", `${pr.unresolved} unresolved`));
	if (pr.comments > 0) parts.push(theme.fg("muted", plural(pr.comments, "comment")));
	return parts.join(theme.fg("dim", " · "));
}

/** One row per PR: CI, number, repo when several are registered, title in the space left, status. */
function prRows(theme: Theme, prs: readonly PullRequest[], repos: readonly string[], width: number): string[] {
	const short = (repo: string): string => repo.slice(repo.indexOf("/") + 1);
	const ambiguous = new Set(repos.map(short)).size < repos.length;
	const cells = prs.map(pr => {
		const repo = repos.length > 1 ? ` ${theme.fg("muted", ambiguous ? pr.repo : short(pr.repo))}` : "";
		return { pr, left: `${ciGlyph(theme, pr.ci)} ${theme.fg("accent", `#${pr.number}`)}${repo}`, status: statusText(theme, pr) };
	});
	const leftWidth = Math.max(0, ...cells.map(cell => visibleWidth(cell.left)));
	const statusWidth = Math.max(0, ...cells.map(cell => visibleWidth(cell.status)));
	const titleWidth = width - leftWidth - statusWidth - 4;
	return cells.map(({ pr, left, status }) => {
		const title = titleWidth >= MIN_TITLE ? `${padTo(truncate(pr.title, titleWidth), titleWidth)}  ` : "";
		return truncate(`${padTo(left, leftWidth)}  ${title}${status}`, width);
	});
}

function summary(theme: Theme, state: State | undefined): string {
	const title = theme.style("accent strong", "PRs");
	const snapshot = state?.snapshot;
	const parts: string[] = [];
	if (snapshot && snapshot.fetchedAt > 0) {
		const shown = snapshot.prs.length;
		parts.push(theme.fg("muted", snapshot.total > shown ? `${shown} of ${snapshot.total} open` : `${shown} open`));
		parts.push(theme.fg("dim", `updated ${ago(snapshot.fetchedAt)}`));
	}
	const error = state?.error ?? snapshot?.error;
	if (error) parts.push(theme.fg("warning", error));
	if (parts.length === 0) parts.push(theme.fg("dim", state?.repos.length === 0 ? "no repos registered" : "loading…"));
	return `${title}  ${parts.join(theme.fg("dim", " · "))}`;
}

export function Widget(props: { ctx: ExtensionContext; state: () => State | undefined }) {
	const paint = (width: number): string[] => {
		const theme = props.ctx.ui.theme;
		const state = props.state();
		const prs = state?.snapshot?.prs ?? [];
		const rows = [
			truncate(summary(theme, state), width),
			...prRows(theme, prs.slice(0, WIDGET_ROWS), state?.repos ?? [], width),
		];
		if (prs.length > WIDGET_ROWS) rows.push(theme.fg("dim", truncate(`${prs.length - WIDGET_ROWS} more in /prs`, width)));
		return rows;
	};
	return <canvas paint={paint} />;
}

const HEADINGS: Record<Topic["kind"], string> = {
	"Review thread": "Unresolved threads",
	Review: "Reviews",
	Comment: "Comments",
};
const headingOf = (topic: Topic): string => (topic.resolved ? "Resolved threads" : HEADINGS[topic.kind]);
/** Rows of a comment, and of the code under discussion, until it is expanded; the code only shows then. */
const BODY_ROWS = 6;
const HUNK_ROWS = 10;

/** What can be picked for the agent: a review that only carries thread comments has no text to check. */
function pickable(loaded: Details | string | undefined): Topic[] {
	if (typeof loaded !== "object") return [];
	return loaded.topics.filter(topic => topic.remarks.some(remark => remark.body));
}

interface Detail {
	pr: PullRequest;
	loaded?: Details | string;
}
interface Picking {
	/** URL of the topic under the cursor. */
	focus: string | undefined;
	picked: ReadonlySet<string>;
	/** Topics shown in full. */
	expanded: ReadonlySet<string>;
	/** Receives the rows each topic takes, by URL. */
	spans: Map<string, { from: number; to: number }>;
}

function detailRows(theme: Theme, { pr, loaded }: Detail, picking: Picking, width: number): string[] {
	const { focus, picked, expanded, spans } = picking;
	const rows = [
		...wrap(`${theme.fg("accent", `#${pr.number}`)} ${theme.bold(pr.title)}`, width),
		theme.fg("muted", pr.url),
		`${ciGlyph(theme, pr.ci)} ${theme.fg(CI[pr.ci].color, `CI ${CI[pr.ci].label}`)}${theme.fg("dim", " · ")}${statusText(theme, pr)}`,
	];
	if (loaded === undefined) return [...rows, "", theme.fg("dim", "loading…")];
	if (typeof loaded === "string") return [...rows, "", ...wrap(theme.fg("error", loaded), width)];

	const heading = (text: string): void => void rows.push("", theme.style("strong", text));

	rows.push(
		theme.fg("muted", `${loaded.head} → ${loaded.base} · +${loaded.additions} −${loaded.deletions} in ${plural(loaded.files, "file")}`),
	);
	const { failing, pending, passed, skipped, uncounted } = loaded.checks;
	if (failing.length + pending.length + passed + skipped > 0) {
		heading(`Checks: ${failing.length} failed, ${pending.length} running, ${passed} passed, ${skipped} skipped`);
		for (const name of failing) rows.push(`  ${ciGlyph(theme, "failure")} ${name}`);
		for (const name of pending) rows.push(`  ${ciGlyph(theme, "pending")} ${name}`);
		if (uncounted > 0) rows.push(theme.fg("dim", `  ${uncounted} more on GitHub`));
	}
	const byline = (remark: Remark): string => `${theme.fg("accent", remark.author)} ${theme.fg("dim", ago(remark.at))}`;
	const text = (body: string, indent: number, full: boolean): void => {
		if (!body) return;
		const pad = " ".repeat(indent);
		// GitHub's text of a suggested change is mostly lines of spaces.
		const compact = body.replaceAll("\t", "  ").replace(/\n(?: *\n)+/g, "\n");
		const lines = wrap(compact, Math.max(1, width - indent));
		for (const line of full ? lines : lines.slice(0, BODY_ROWS)) rows.push(pad + line);
		if (!full && lines.length > BODY_ROWS) {
			rows.push(theme.fg("dim", `${pad}… ${plural(lines.length - BODY_ROWS, "more line")}`));
		}
	};
	const canPick = new Set(pickable(loaded));
	let title: string | undefined;
	for (const topic of loaded.topics) {
		if (headingOf(topic) !== title) {
			title = headingOf(topic);
			const count = loaded.topics.filter(other => headingOf(other) === title).length;
			const of = topic.kind === "Comment" && pr.comments > count ? ` of ${pr.comments}` : "";
			heading(`${title}: ${count}${of}`);
		}
		const from = rows.length;
		const full = expanded.has(topic.url);
		const cursor = topic.url === focus ? theme.fg("accent", "›") : " ";
		const box = !canPick.has(topic) ? "   " : picked.has(topic.url) ? theme.fg("accent", "[x]") : theme.fg("dim", "[ ]");
		const label = topic.kind === "Review thread" ? theme.fg(topic.resolved ? "muted" : "warning", topic.label) : topic.label;
		const [opening, ...replies] = topic.remarks as [Remark, ...Remark[]];
		rows.push(`${cursor} ${box} ${byline(opening)} ${label}`);
		if (full && topic.hunk) {
			for (const line of topic.hunk.split("\n").slice(-HUNK_ROWS)) {
				const color = line.startsWith("+") ? "success" : line.startsWith("-") ? "error" : "dim";
				rows.push(`      ${theme.fg(color, line.replaceAll("\t", "  "))}`);
			}
		}
		text(opening.body, 6, full);
		for (const reply of replies) {
			rows.push(`      ${byline(reply)}`);
			text(reply.body, 8, full);
		}
		// What a review says is often only in the threads it opened: name them under its decision.
		if (topic.kind === "Review") {
			for (const thread of loaded.topics) {
				for (const remark of thread.remarks) {
					if (remark.review !== topic.url) continue;
					const file = thread.label.slice(thread.label.lastIndexOf("/") + 1);
					rows.push(`      ${theme.fg("muted", file)} ${remark.body.replace(/\s+/g, " ")}`);
				}
			}
		}
		spans.set(topic.url, { from, to: rows.length });
	}
	return rows;
}

export interface PanelActions {
	state: () => State | undefined;
	refresh: () => Promise<void>;
	details: (pr: PullRequest) => Promise<Details>;
	open: (url: string) => Promise<void>;
}

/** Shows the panel and resolves once it closes, with the comments to check when the user asked for that. */
export function openPanel(ctx: ExtensionContext, actions: PanelActions): Promise<Check | undefined> {
	return ctx.ui.custom<Check | undefined>(
		(ui, _theme, _keybindings, done) => {
			const selected = signal<string | undefined>(undefined);
			const detail = signal<Detail | undefined>(undefined);
			const focus = signal<string | undefined>(undefined);
			const picked = signal<ReadonlySet<string>>(new Set());
			const expanded = signal<ReadonlySet<string>>(new Set());
			const scroll = signal(0);
			const note = signal<string | undefined>(undefined);
			let page = 1;
			let maxScroll = 0;
			let inner = 1;
			const spans: Picking["spans"] = new Map();
			/** Rows of the details at the last painted width; refreshes `spans` and `maxScroll`. */
			const layout = (shown: Detail): string[] => {
				spans.clear();
				const picking = { focus: focus(), picked: picked(), expanded: expanded(), spans };
				const rows = detailRows(ctx.ui.theme, shown, picking, inner);
				maxScroll = Math.max(0, rows.length - page);
				return rows;
			};

			const prs = (): readonly PullRequest[] => actions.state()?.snapshot?.prs ?? [];
			// By URL: a refresh may reorder the list under the cursor.
			const cursor = (): number =>
				Math.max(
					0,
					prs().findIndex(pr => pr.url === selected()),
				);
			const current = (): PullRequest | undefined => detail()?.pr ?? prs()[cursor()];

			const run = async (label: string, work: () => Promise<void>): Promise<void> => {
				note.set(label);
				try {
					await work();
					note.set(undefined);
				} catch (error) {
					note.set(errorText(error));
				}
			};
			const load = async (pr: PullRequest): Promise<void> => {
				const opened: Detail = { pr };
				detail.set(opened);
				focus.set(undefined);
				scroll.set(0);
				const loaded = await actions.details(pr).catch(errorText);
				// Dropped when the user went back or opened another PR meanwhile.
				if (detail.peek() === opened) detail.set({ pr, loaded });
			};
			const move = (by: number): void => {
				if (detail()) scroll.set(Math.min(maxScroll, Math.max(0, scroll() + by)));
				else selected.set(prs()[Math.min(prs().length - 1, Math.max(0, cursor() + by))]?.url);
			};
			/** Scrolls as little as needed to show the topic, from its start when it is taller than the panel. */
			const reveal = (url: string): void => {
				const span = spans.get(url);
				if (span) scroll.set(Math.min(span.from, Math.max(scroll(), span.to - page)));
			};
			/** One PR up or down in the list; one comment in the details, scrolling it into view. */
			const step = (by: 1 | -1): void => {
				const topics = pickable(detail()?.loaded);
				if (topics.length === 0) return move(by);
				const url = focus();
				const span = url === undefined ? undefined : spans.get(url);
				// A comment taller than the panel is read to its end first.
				if (span && span.to - span.from > page && (by > 0 ? span.to > scroll() + page : span.from < scroll())) {
					return move(by);
				}
				const index = topics.findIndex(topic => topic.url === url) + by;
				if (index >= topics.length) return move(by);
				// Above the first comment is the top of the details.
				const next = topics[index]?.url;
				focus.set(next);
				note.set(undefined);
				if (next === undefined) scroll.set(0);
				else reveal(next);
			};
			const toggle = (urls: typeof picked): void => {
				const url = focus();
				if (url === undefined) return note.set("move to a comment first");
				const next = new Set(urls());
				if (!next.delete(url)) next.add(url);
				urls.set(next);
				note.set(undefined);
			};
			const expand = (shown: Detail): void => {
				toggle(expanded);
				const url = focus();
				if (url === undefined) return;
				layout(shown);
				reveal(url);
			};
			const ask = ({ pr, loaded }: Detail): void => {
				const urls = picked().size > 0 ? picked() : new Set([focus()]);
				const topics = pickable(loaded).filter(topic => urls.has(topic.url));
				if (typeof loaded !== "object" || topics.length === 0) return note.set("select a comment first");
				done({ pr, details: loaded, topics });
			};

			const onKey = (key: KeyEvent): boolean => {
				if (key.kind === "release") return true;
				const pr = current();
				const shown = detail();
				switch (key.id) {
					case "up":
					case "k":
						step(-1);
						break;
					case "down":
					case "j":
						step(1);
						break;
					case "pageUp":
						move(-page);
						break;
					case "pageDown":
						move(page);
						break;
					case "space":
						if (shown) toggle(picked);
						else move(page);
						break;
					case "a":
						if (shown) ask(shown);
						break;
					case "enter":
						if (shown) expand(shown);
						else if (pr) {
							picked.set(new Set());
							expanded.set(new Set());
							void load(pr);
						}
						break;
					case "o":
						if (pr) void run("opening…", () => actions.open((shown && focus()) ?? pr.url));
						break;
					case "r":
						void run("refreshing…", async () => {
							await actions.refresh();
							const open = detail();
							if (open) await load(prs().find(item => item.url === open.pr.url) ?? open.pr);
						});
						break;
					case "escape":
					case "q":
						note.set(undefined);
						if (shown) detail.set(undefined);
						else done(undefined);
						break;
					case "ctrl+c":
						done(undefined);
						break;
				}
				return true;
			};

			const paint = (width: number): string[] => {
				const theme = ctx.ui.theme;
				const state = actions.state();
				inner = Math.max(1, width - 2);
				const room = Math.max(3, ui.size().rows - 6);
				page = room;
				const shown = detail();
				let body: string[];
				let hint: string;
				if (shown) {
					const rows = layout(shown);
					const from = Math.min(scroll(), maxScroll);
					body = rows.slice(from, from + room);
					const count = pickable(shown.loaded).filter(topic => picked().has(topic.url)).length;
					const picking = `↑/↓ comment · enter expand · space select · a ask agent${count > 0 ? ` (${count})` : ""} · `;
					const scrolling = maxScroll > 0 ? "↑/↓ scroll · " : "";
					hint = `${pickable(shown.loaded).length > 0 ? picking : scrolling}o browser · r refresh · esc back`;
				} else {
					const index = cursor();
					const rows = prRows(theme, prs(), state?.repos ?? [], inner - 2);
					const from = Math.max(0, Math.min(index - Math.floor(room / 2), rows.length - room));
					body = rows
						.map((row, at) => (at === index ? `${theme.fg("accent", "›")} ${row}` : `  ${row}`))
						.slice(from, from + room);
					if (body.length === 0) {
						body = [
							theme.fg(
								"muted",
								state?.repos.length ? "No open pull requests." : "Register a repo with /prs add owner/repo",
							),
						];
					}
					hint = "↑/↓ select · enter details · o browser · r refresh · esc close";
				}
				const status = note();
				const footer = theme.fg("dim", hint) + (status ? theme.fg("warning", `  ${status}`) : "");
				const rule = theme.fg("border", theme.symbols.box.horizontal.repeat(width));
				return [rule, ...[summary(theme, state), "", ...body, "", footer].map(row => truncate(` ${row}`, width))];
			};

			return <canvas paint={paint} onKey={onKey} />;
		},
		{ overlay: true },
	);
}
