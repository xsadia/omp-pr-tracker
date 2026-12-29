/**
 * Tracks your open pull requests in the repos you register: a widget over the prompt and a `/prs`
 * panel, with a notification when CI fails or someone comments. Polls GitHub through `gh`, without
 * the model: it only sees the comments you send it from the panel to check, and from then on it is
 * kept from answering on GitHub.
 */
import path from "node:path";
import { type ExtensionAPI, type ExtensionContext, getAgentDir } from "@oh-my-pi/pi-coding-agent";
import { signal } from "@oh-my-pi/pi-tui";
import type { Alert } from "./alerts.ts";
import { BLOCKED, type Check, checkPrompt, repliesOnGitHub } from "./check.ts";
import { type Exec, fetchDetails, resolveRepo } from "./github.ts";
import { errorText, type State, Store } from "./store.ts";
import { openPanel, Widget } from "./view.tsx";

/** How often a session looks at the shared files; GitHub is asked at most every `POLL_MS`. */
const TICK_MS = 5_000;
const WIDGET = "pr-tracker";
/** Above this many alerts at once (omp was closed for a while), one desktop notification sums them up. */
const MAX_BANNERS = 3;
const USAGE = "Usage: /prs [add [owner/repo] | rm owner/repo | list | refresh]";
/** Session entry that marks a conversation the agent was asked about comments in; survives a resume. */
const CHECK_ENTRY = "pr-tracker-check";
/** The same for this process. Global, because subagents may load their own copy of this module. */
const guard = globalThis as { ompPrTrackerGuard?: boolean };

export default function prTracker(pi: ExtensionAPI): void {
	pi.setLabel("PR tracker");

	const exec: Exec = (command, args, options) => pi.exec(command, args, options);
	const store = new Store(path.join(getAgentDir(), "pr-tracker"), exec);
	const state = signal<State | undefined>(undefined);
	let mounted = false;
	let running: Promise<void> | undefined;

	/** omp's own notifier, which knows the terminal; undocumented, so its absence only costs the banners. */
	const desktop = import("@oh-my-pi/pi-tui/driver/session").then(
		session => session.notifyTerminal,
		error => {
			pi.logger.warn("PR tracker: no desktop notifications", { error: errorText(error) });
			return undefined;
		},
	);

	async function announce(ctx: ExtensionContext, alerts: readonly Alert[]): Promise<void> {
		for (const alert of alerts) {
			ctx.ui.notify(`${alert.title}: ${alert.body}`, alert.kind === "ci" ? "warning" : "info");
		}
		const banner = await desktop;
		if (alerts.length > MAX_BANNERS) {
			banner?.({ title: `${alerts.length} updates on your PRs`, body: "open /prs in omp" });
		} else {
			for (const { title, body } of alerts) banner?.({ title, body });
		}
	}

	function mount(ctx: ExtensionContext): void {
		const current = state.peek();
		const wanted = current !== undefined && (current.repos.length > 0 || current.error !== undefined);
		if (wanted === mounted) return;
		ctx.ui.setWidget(WIDGET, wanted ? () => Widget({ ctx, state }) : undefined);
		mounted = wanted;
	}

	async function run(ctx: ExtensionContext, force: boolean): Promise<void> {
		let alerts: Alert[] = [];
		try {
			const next = await store.sync(force);
			state.set(next);
			alerts = next.alerts;
		} catch (error) {
			state.set({ repos: [], ...state.peek(), alerts: [], error: errorText(error) });
		}
		if (ctx.mode === "tui") mount(ctx);
		if (alerts.length > 0) await announce(ctx, alerts);
	}

	async function sync(ctx: ExtensionContext, force = false): Promise<void> {
		if (running) {
			await running;
			if (!force) return;
		}
		running = run(ctx, force).finally(() => {
			running = undefined;
		});
		await running;
	}

	function restoreGuard(ctx: ExtensionContext): void {
		if (ctx.agent.kind !== "main") return;
		guard.ompPrTrackerGuard = ctx.sessionManager
			.getEntries()
			.some(entry => entry.type === "custom" && entry.customType === CHECK_ENTRY);
	}

	pi.on("tool_call", event => {
		if (!guard.ompPrTrackerGuard) return;
		const input = event.input as { command?: unknown; code?: unknown };
		const source = event.toolName === "bash" ? input.command : event.toolName === "eval" ? input.code : undefined;
		if (typeof source === "string" && repliesOnGitHub(source)) return { block: true, reason: BLOCKED };
	});

	function askAgent(ctx: ExtensionContext, check: Check): void {
		guard.ompPrTrackerGuard = true;
		pi.appendEntry(CHECK_ENTRY);
		const busy = !ctx.isIdle();
		// Not awaited: it settles when the agent's turn ends, and omp shows its failures.
		void pi.sendUserMessage(checkPrompt(check), busy ? { deliverAs: "followUp" } : undefined);
		if (busy) ctx.ui.notify("The agent will check the comments after its current work", "info");
	}

	pi.on("session_start", (_event, ctx) => {
		restoreGuard(ctx);
		if (ctx.mode !== "tui" || ctx.agent.kind !== "main") return;
		// Not awaited: startup must not wait for GitHub. `run` handles its own failures.
		void sync(ctx);
		ctx.setInterval(() => sync(ctx), TICK_MS);
	});

	// omp drops widgets when the conversation changes.
	pi.on("session_switch", (_event, ctx) => {
		restoreGuard(ctx);
		if (ctx.mode !== "tui" || ctx.agent.kind !== "main") return;
		mounted = false;
		mount(ctx);
	});

	pi.registerCommand("prs", {
		description: "Your open pull requests: panel, or add/rm/list/refresh",
		getArgumentCompletions: prefix => {
			const removable = (state.peek()?.repos ?? []).map(repo => `rm ${repo}`);
			const options = ["add ", "list", "refresh", ...removable].filter(option => option.startsWith(prefix));
			return options.length > 0 ? options.map(option => ({ value: option, label: option.trim() })) : null;
		},
		handler: async (args, ctx) => {
			const [action, target, ...extra] = args.trim().split(/\s+/).filter(Boolean);
			if (extra.length > 0) return ctx.ui.notify(USAGE, "warning");
			try {
				switch (action) {
					case undefined: {
						if (ctx.mode !== "tui") return ctx.ui.notify("/prs needs the interactive terminal", "warning");
						void sync(ctx);
						const check = await openPanel(ctx, {
							state,
							refresh: () => sync(ctx, true),
							details: pr => fetchDetails(exec, pr),
							open: async url => {
								const opener = process.platform === "darwin" ? "open" : "xdg-open";
								const result = await exec(opener, [url], { timeout: 10_000 });
								if (result.code !== 0) throw new Error(result.stderr.trim() || `${opener} failed`);
							},
						});
						if (check) askAgent(ctx, check);
						return;
					}
					case "add": {
						const repo = await resolveRepo(exec, target, ctx.cwd);
						const added = await store.add(repo);
						ctx.ui.notify(added ? `Tracking your PRs in ${repo}` : `${repo} is already tracked`, "info");
						await sync(ctx, added);
						return;
					}
					case "rm": {
						if (!target) return ctx.ui.notify(USAGE, "warning");
						const removed = await store.remove(target);
						ctx.ui.notify(removed ? `Stopped tracking ${target}` : `${target} is not tracked`, removed ? "info" : "warning");
						if (removed) await sync(ctx, true);
						return;
					}
					case "list": {
						const repos = await store.repos();
						ctx.ui.notify(repos.length > 0 ? repos.join("\n") : "No repos registered. Use /prs add owner/repo", "info");
						return;
					}
					case "refresh":
						await sync(ctx, true);
						return;
					default:
						ctx.ui.notify(USAGE, "warning");
				}
			} catch (error) {
				ctx.ui.notify(errorText(error), "error");
			}
		},
	});
}
