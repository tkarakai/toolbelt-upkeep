// The engine: items, the job queue, the schedule, and the check / update / rollback flows with
// their safety rules. The UI (ui.ts) only reads its state and calls its methods.
import { chmodSync, writeFileSync } from "node:fs";
import { uptime } from "node:os";
import { basename, dirname, join } from "node:path";
import { askedForPassword, baseEnv, groupAlive, output, run, show, tilde } from "./exec";
import { Store, type AuditEntry, type Discovered, type Running, type ScanDiff, type Settings, type Tone } from "./store";
import { appCopies, askVersion, copyName, findCopies, isCopy, newer, present, type Copy, type Duplicate } from "./copies";
import { change, compare, policyAllows, type Change } from "./version";
import type { Candidate, Check, Ctx, Item, Plan, Step } from "./types";
import { provider, providers } from "../providers";
import { noNetwork, sandboxed } from "./sandbox";
import { setProviderSettings } from "../providers/shared";
import { installedApps } from "../providers/sparkle";
import { gitPrecheck } from "../providers/git";
import { recipeHash } from "../providers/custom";

/** Who started something: the person, an agent acting for them, the schedule or an automatic update. */
export type By = "you" | "agent" | "schedule" | "auto";
/** Started by the person, directly or through an agent: interactive, never unattended. */
export const interactive = (by: By) => by === "you" || by === "agent";
export type JobType = "scan" | "check" | "update" | "rollback" | "remove";
export type LogLine = { text: string; at?: number; tone?: Tone };
export type Job = {
	id: string;
	type: JobType;
	itemId?: string;
	title: string;
	by: By;
	state: "queued" | "running" | "done" | "failed" | "cancelled";
	queuedAt: number;
	startedAt?: number;
	endedAt?: number;
	lines: LogLine[];
	result?: string;
	tone?: Tone;
	group: string;
	target?: string;
	abort: AbortController;
	/** The run this job belongs to. */
	run: string;
	/** A check that finds out how an interrupted update or rollback ended. */
	resume?: Running;
	/** A check after something was stopped or interrupted: never starts an automatic update. */
	recheck?: boolean;
	/** Checks: whether the item had an update, and which, before this check. */
	before?: { update: boolean; latest?: string };
	/** Checks: what this check found. */
	found?: "new-update" | "update" | "ok" | "held";
	/** A scheduled check that changed nothing (or failed the same way again): no audit entry
	 *  of its own and no log file once it ends; its run's summary entry records it. */
	quiet?: boolean;
};

/**
 * One request and everything it started: a scan, "check all", a batch of updates, one update,
 * one scheduled tick. It ends with one summary, shown where it started and in Activity.
 */
export type Run = {
	id: string;
	kind: JobType;
	title: string;
	by: By;
	startedAt: number;
	endedAt?: number;
	jobs: string[];
	summary?: { text: string; tone: Tone };
	/** Scans: what changed since the previous scan. */
	diff?: ScanDiff;
	/** Where it was started (a surface), for showing its progress there. */
	surface?: string;
	/** Instances that dismissed its card. */
	dismissedIn?: string[];
};

const MAX_RUNNING = 3;
const MAX_LINES = 1500;
const UA = "Toolbelt-Upkeep/0.1 (+https://github.com/tkarakai/toolbelt)";
const MIN = 60_000;
const HOUR = 60 * MIN;

/** Not before `at`, with ±5 % jitter so items don't all check at once. */
export const jitter = (ms: number, rnd = Math.random()) => Math.round(ms * (0.95 + rnd * 0.1));

/** When to try again after `failures` failed checks: 15 min, 30, 1 h… up to the interval. */
export const backoff = (failures: number, interval: number) => Math.min(interval, 15 * MIN * 2 ** Math.max(0, failures - 1));

/** The size of the step an item would take (git clones: a "minor" step, they have no versions). */
export function stepOf(item: Item): Change {
	const { installed, latest, outdated } = item.state;
	if (!outdated || !installed || !latest) return "none";
	if (item.provider === "git") return "minor";
	const c = change(installed, latest);
	return c === "none" ? "patch" : c; // the provider says outdated even if the versions don't order
}

/** Does this item count as "has an update" (not pinned, not the skipped version)? */
export const hasUpdate = (item: Item) => item.state.outdated && !item.pinned && !(item.skip && item.state.latest === item.skip);

/** Bulk updates never cross a major version or quit an app without its individual review. */
/** Custom recipes run only once the person reviewed their exact commands. */
export const runnable = (item: Item) => item.provider !== "custom" || item.reviewed === recipeHash(item.data);

export const bulkUpdatable = (item: Item) => hasUpdate(item) && !item.state.blocked && !item.state.needsAuth && !item.data.auth && item.kind !== "app" && stepOf(item) !== "major" && !["sparkle", "go", "custom"].includes(item.provider);

/**
 * Why an automatic update may not run for this item now — or null when it may. The plan-level
 * rules (password, running app, handoff, unverified) are checked again with the plan.
 */
export function autoBlocker(item: Item, s: Settings, env: { onAC: boolean; hour: number }): string | null {
	if (!s.autoUpdates) return "automatic updates are off";
	if (item.policy === "notify") return "notify only";
	if (!hasUpdate(item)) return "no update";
	if (item.state.blocked) return item.state.blocked;
	if (item.state.needsAuth) return "needs your password";
	if (["custom", "sparkle", "go"].includes(item.provider)) return "this kind is never updated automatically";
	const step = stepOf(item);
	if (!policyAllows(item.policy, step)) return `a ${step} update is beyond the item's policy`;
	if (s.acOnly && !env.onAC) return "on battery";
	if (s.window === "night" && !(env.hour >= 1 && env.hour < 6)) return "outside 1:00–6:00";
	return null;
}

export function planBlocker(plan: Plan): string | null {
	if (plan.needsAuth) return "needs your password";
	if (plan.handoff) return "updates in its own app";
	if (plan.unverified) return "unverified command";
	return null;
}

export class Engine {
	items: Item[];
	settings: Settings;
	discovered: Discovered | null;
	jobs: Job[] = [];
	runs: Run[] = [];
	/** Called when a run finishes (all its jobs ended). */
	onRunDone?: (run: Run) => void;
	audit: AuditEntry[];
	/** What the person should know since this start, such as a damaged file. */
	notices: string[] = [];
	/** Tools installed more than once; looked up again after every run. */
	copies: Duplicate[] = [];
	private running: Running[];
	private seq = 0;
	private timer?: ReturnType<typeof setInterval>;
	private initialTick?: ReturnType<typeof setTimeout>;
	private quiescing = false;
	private prunedAt = 0;
	readonly askpass: string;

	constructor(
		readonly store: Store,
		private readonly changed: () => void,
	) {
		this.items = store.items();
		this.settings = store.settings();
		this.discovered = store.discovered();
		this.audit = store.recentAudit();
		setProviderSettings(this.settings);
		// Jobs don't survive a restart, but the updates that were under way are known.
		this.running = store.running();
		this.askpass = join(store.dir, "askpass.sh");
		writeFileSync(this.askpass, ASKPASS, { mode: 0o700 });
		chmodSync(this.askpass, 0o700);
	}

	start(mode: "active" | "probe" = process.env.TOOLBELT_LIFECYCLE_MODE === "probe" ? "probe" : "active") {
		this.stop();
		// A staged candidate must not poll or mutate external software before promotion.
		this.quiescing = mode === "probe";
		if (this.quiescing) return;
		this.reportDamage();
		this.findCopies();
		this.resumeInterrupted();
		this.timer = setInterval(() => this.tick(), 30_000);
		this.initialTick = setTimeout(() => this.tick(), 3000);
	}
	stop() {
		clearInterval(this.timer);
		clearTimeout(this.initialTick);
	}

	/** A package upgrade must never interrupt an external software change. */
	prepareShutdown(): { ready: boolean; reason?: string } {
		const active = this.active();
		if (active.length) return { ready: false, reason: `Upkeep has ${active.length} queued or running operation(s). Wait for them to finish (Activity › Now), or cancel them explicitly.` };
		this.quiescing = true;
		this.stop();
		return { ready: true };
	}

	// ── recovery ─────────────────────────────────────────────────────────
	/** Files that couldn't be read at start: save what was recovered, and say so. */
	private reportDamage() {
		for (const d of this.store.damage.splice(0)) {
			const what = d.file === "items.json" ? "what you watch" : "your settings";
			try {
				if (d.file === "items.json") this.store.saveItems(this.items);
				else this.store.saveSettings(this.settings);
			} catch (err) {
				console.error(`upkeep: can't save ${d.file}:`, err); // the next save tries again
			}
			const text = d.restored
				? `Upkeep's file with ${what} (${d.file}) was damaged or missing. It was restored from its copy.`
				: `Upkeep's file with ${what} (${d.file}) couldn't be read, and there was no usable copy, so ${d.file === "items.json" ? "the list starts empty" : "settings are back to their defaults"}. The damaged file is kept in Upkeep's data folder; ToolBelt's History may have an earlier version to restore.`;
			this.notices.push(text);
			this.record({ event: "changed", text, tone: d.restored ? "warning" : "danger" });
		}
	}

	/** Updates that Upkeep didn't see the end of: look at how they ended, never run them again. */
	private resumeInterrupted() {
		for (const r of [...this.running]) {
			if (this.jobs.some((j) => (j.id === r.job || j.resume === r) && (j.state === "queued" || j.state === "running"))) continue;
			const it = this.item(r.item);
			const j = it && runnable(it) && this.enqueue("check", it, "schedule");
			if (j) {
				j.resume = r;
				j.recheck = true;
				j.title = `Check ${it.name} after an interrupted ${r.type}`;
			} else this.ended(r.job); // no longer watched, or a recipe not reviewed since
		}
	}

	private async runResume(j: Job, it: Item) {
		const r = j.resume!;
		const what = `Upkeep stopped during ${r.type === "update" ? "an update" : "a rollback"} (${r.from ?? "?"} → ${r.target})`;
		try {
			// Its commands may have outlived Upkeep (but not a restart of this Mac).
			const alive = () => !!r.pid && r.at > Date.now() - uptime() * 1000 && groupAlive(r.pid);
			if (alive()) this.log(j, `${what}. Its command is still running; waiting for it to finish…`, "warning");
			for (const end = Date.now() + 30 * MIN; alive() && Date.now() < end; ) {
				if (j.abort.signal.aborted) throw new Error("Cancelled");
				await Bun.sleep(500);
			}
			await this.runCheck(j, it);
		} catch (e) {
			this.record({ event: r.type, item: it.id, name: it.name, text: `${what}. How it ended isn't known: ${(e as Error).message}`, tone: "warning", job: j.id, by: j.by });
			throw e;
		}
		const got = it.state.installed;
		const same = got === r.from;
		const done = !same && (it.provider === "git" || (!!got && (r.type === "update" ? compare(got, r.target) >= 0 : compare(got, r.target) === 0)));
		if (!same && r.from) it.state.previous = r.type === "update" ? r.from : undefined;
		this.save();
		j.result = done ? `${what}, but it finished: it's at ${got}` : same ? `${what}. It's still at ${got ?? "?"}: start it again` : `${what}. It's at ${got ?? "?"} now, not ${r.target}`;
		j.tone = done ? "success" : "warning";
		this.record({ event: r.type, item: it.id, name: it.name, text: j.result, tone: j.tone, job: j.id, by: j.by, detail: { from: r.from ?? "", to: got ?? "" } });
	}

	/** Note on disk that commands are about to change something. If that fails, they don't run. */
	private begin(j: Job, it: Item, target: string) {
		this.running.push({ job: j.id, type: j.type as Running["type"], item: it.id, from: it.state.installed, target, at: Date.now() });
		this.store.saveRunning(this.running);
	}
	private started(job: string, pid: number) {
		const r = this.running.find((x) => x.job === job);
		if (!r) return;
		r.pid = pid;
		try {
			this.store.saveRunning(this.running);
		} catch (err) {
			console.error("upkeep: can't note a running command:", err);
		}
	}
	private ended(job: string) {
		if (!this.running.some((r) => r.job === job)) return;
		this.running = this.running.filter((r) => r.job !== job);
		try {
			this.store.saveRunning(this.running);
		} catch (err) {
			console.error("upkeep: can't clear a finished command:", err);
		}
	}

	// ── persistence and audit ────────────────────────────────────────────
	private save() {
		this.store.saveItems(this.items);
	}

	record(e: Omit<AuditEntry, "at">) {
		const run = e.run ?? (e.job ? this.jobs.find((j) => j.id === e.job)?.run : undefined);
		const entry: AuditEntry = { at: Date.now(), ...e, ...(run ? { run } : {}) };
		this.audit.push(entry);
		if (this.audit.length > 3000) this.audit.splice(0, this.audit.length - 2000);
		try {
			this.store.audit(entry);
		} catch (err) {
			console.error("upkeep: can't write the audit log:", err);
		}
	}

	setSettings(patch: Partial<Settings>, by: By = "you") {
		const before = this.settings;
		this.settings = { ...this.settings, ...patch };
		this.store.saveSettings(this.settings);
		setProviderSettings(this.settings);
		for (const [k, v] of Object.entries(patch)) if ((before as Record<string, unknown>)[k] !== v) this.record({ event: "changed", text: `Setting ${k}: ${String((before as Record<string, unknown>)[k])} → ${String(v)}`, tone: "info", by });
		if ("intervalHours" in patch) for (const it of this.items) if (!it.intervalHours && it.state.checkedAt) it.state.nextAt = it.state.checkedAt + jitter(this.settings.intervalHours * HOUR);
		this.save();
		this.changed();
	}

	item = (id: string) => this.items.find((i) => i.id === id);
	interval = (it: Item) => (it.intervalHours ?? this.settings.intervalHours) * HOUR;
	/** Other items that are the same thing from another installer. */
	siblings = (it: Item | Candidate) => this.items.filter((o) => o.identity === it.identity && o.id !== it.id);

	// ── copies of the same tool ───────────────────────────────────────────
	private findCopies() {
		try {
			this.copies = findCopies();
		} catch (err) {
			console.error("upkeep: can't look for tools installed twice:", err);
		}
	}

	/** A tool's copies, with the versions only their items know. */
	withVersions = (d: Duplicate) => d.copies.map((c): Copy => ({ ...c, version: c.version ?? this.items.find((i) => isCopy(c, i))?.state.installed ?? this.discovered?.candidates.find((x) => isCopy(c, x))?.installed }));

	/** This item among the copies of its tool, when there are several. The first copy runs. */
	copiesOf(it: Item | Candidate): { mine: Copy; others: Copy[]; all: Copy[]; commands: string[]; first: boolean } | null {
		for (const d of this.copies) {
			const i = d.copies.findIndex((c) => isCopy(c, it));
			if (i < 0) continue;
			const all = this.withVersions(d);
			return { mine: all[i], others: all.filter((_, n) => n !== i), all, commands: d.commands, first: i === 0 };
		}
		return null;
	}

	/** What removing this copy would move to the Trash, and the copy that takes over. Null unless
	 * a package manager's copy, no older than this one, has every one of its commands. */
	removal(it: Item): { files: string[]; step: Step; keep: Copy; commands: string[] } | null {
		const r = provider(it.provider)?.removal?.(it);
		const c = r?.files.length ? this.copiesOf(it) : null;
		if (!r || !c || r.files.some((f) => !c.commands.includes(basename(f)))) return null;
		const keep = c.others.find((o) => o.manager && o.version && !newer(c.mine, o));
		return keep && c.mine.version ? { ...r, keep, commands: r.files.map((f) => basename(f)) } : null;
	}

	/** Move a spare copy to the Trash. Only for the person, who saw the files; nothing else calls it. */
	private async runRemove(j: Job, it: Item) {
		if (j.by !== "you") throw new Error("Only you can remove a copy");
		const ctx = this.ctx(j);
		this.findCopies();
		const r = this.removal(it);
		if (!r) throw new Error("Nothing was removed: no other copy can take over any more");
		const other = this.active().find((x) => x !== j && x.type !== "check" && x.itemId && (this.item(x.itemId)?.identity === it.identity || x.type === "remove"));
		if (other) throw new Error(`Nothing was removed: wait for “${other.title}” to finish`);
		// The copy that stays must work, in every command, before anything moves.
		for (const c of r.commands) {
			const path = join(dirname(r.keep.path), c);
			const v = await askVersion(path, ctx).catch((e) => {
				throw new Error(`Nothing was removed: ${tilde(path)} doesn't work (${(e as Error).message})`);
			});
			if (compare(v, it.state.installed!) < 0) throw new Error(`Nothing was removed: ${tilde(path)} is at ${v}, older than this copy`);
			this.log(j, `${tilde(path)} works: ${v}`, "success");
		}
		const files = r.files.map(tilde).join(" and ");
		await this.step(j, ctx, r.step, it);
		const left = r.files.filter(present);
		if (left.length) throw new Error(`${left.map(tilde).join(" and ")} ${left.length === 1 ? "is" : "are"} still there. Anything already moved is in the Trash`);
		// Its row and its place in the last scan go; the software that stays keeps its own.
		this.items = this.items.filter((i) => i !== it);
		if (this.discovered) this.store.saveDiscovered((this.discovered = { ...this.discovered, candidates: this.discovered.candidates.filter((x) => x.id !== it.id) }));
		this.save();
		this.findCopies();
		const watched = this.items.some((i) => isCopy(r.keep, i));
		j.result = `Moved ${files} to the Trash. ${r.commands[0]} is now ${copyName(r.keep)}${watched ? "" : "; watch it in Discover to keep it updated"}`;
		j.tone = "success";
		this.record({ event: "removed", item: it.id, name: it.name, text: j.result, tone: "success", job: j.id, by: j.by, detail: { files: r.files.join("\n"), kept: r.keep.path } });
	}

	// ── items ─────────────────────────────────────────────────────────────
	/** Starts watching; checks the new items in one run (recipes only once reviewed). */
	add(cands: Candidate[], extra: Partial<Item> = {}, by: By = "you"): Item[] {
		const added: Item[] = [];
		for (const c of cands) {
			if (this.item(c.id)) continue;
			const it: Item = { ...c, addedAt: Date.now(), policy: "notify", ...extra, state: { installed: c.installed, outdated: false, failures: 0, nextAt: Date.now() } };
			this.items.push(it);
			added.push(it);
			this.record({ event: "added", item: it.id, name: it.name, text: `Now watching ${it.name} (${provider(it.provider)?.label ?? it.provider})`, tone: "info", by });
		}
		this.save();
		const check = added.filter(runnable);
		if (check.length) this.batch("check", check, by, check.length === 1 ? `Check ${check[0].name}` : `Check ${check.length} newly watched`);
		this.changed();
		return added;
	}

	remove(id: string, by: By = "you") {
		const it = this.item(id);
		if (!it) return;
		for (const j of this.jobs) if (j.itemId === id && (j.state === "queued" || j.state === "running")) this.cancel(j.id);
		this.items = this.items.filter((i) => i.id !== id);
		this.record({ event: "removed", item: id, name: it.name, text: `Stopped watching ${it.name}`, tone: "muted", by });
		this.save();
		this.changed();
	}

	update(id: string, patch: Partial<Item>, what: string, by: By = "you") {
		const it = this.item(id);
		if (!it) return;
		Object.assign(it, patch);
		this.record({ event: "changed", item: id, name: it.name, text: what, tone: "info", by });
		this.save();
		this.changed();
	}

	// ── jobs ──────────────────────────────────────────────────────────────
	/** Start a run; add jobs with `enqueue(…, run)`. A run left without jobs is dropped. */
	startRun(kind: JobType, title: string, by: By, surface?: string): Run {
		const run: Run = { id: `run-${Date.now().toString(36)}-${++this.seq}`, kind, title, by, startedAt: Date.now(), jobs: [], surface };
		this.runs.push(run);
		if (this.runs.length > 40) this.runs = this.runs.filter((r, i) => !r.endedAt || i >= this.runs.length - 40);
		queueMicrotask(() => {
			if (!run.jobs.length) this.runs = this.runs.filter((r) => r !== run);
		});
		return run;
	}

	/** One run with a job for each item (those that already have one are left out). */
	batch(type: JobType, items: Item[], by: By, title: string, surface?: string, target?: (it: Item) => string | undefined): Run | null {
		if (this.quiescing) return null;
		const run = this.startRun(type, title, by, surface);
		for (const it of items) this.enqueue(type, it, by, target?.(it), run);
		return run.jobs.length ? run : null;
	}

	getRun = (id: string) => this.runs.find((r) => r.id === id);
	runOf = (j: Job) => this.getRun(j.run);
	jobsOf = (r: Run) => r.jobs.map((id) => this.jobs.find((j) => j.id === id)).filter((j): j is Job => !!j);

	enqueue(type: JobType, it: Item | null, by: By, target?: string, run?: Run, surface?: string): Job | null {
		if (this.quiescing) return null;
		if (it && this.jobs.some((j) => j.itemId === it.id && j.type === type && (j.state === "queued" || j.state === "running"))) return null;
		const p = it ? provider(it.provider) : undefined;
		const id = `${new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19)}-${type}-${++this.seq}`;
		const verb = { scan: "Scan this Mac", check: "Check", update: "Update", rollback: "Roll back", remove: "Remove a copy of" }[type];
		const title = it ? `${verb} ${it.name}` : verb;
		const r = run ?? this.startRun(type, title, by, surface);
		const job: Job = { id, type, itemId: it?.id, title, by, state: "queued", queuedAt: Date.now(), lines: [], group: type === "scan" ? "scan" : p?.lock ? p.lock : p?.serial ? p.id : (it?.id ?? id), target, abort: new AbortController(), run: r.id };
		r.jobs.push(id);
		this.jobs.push(job);
		// Keep finished jobs of unfinished runs; otherwise the newest 60.
		const done = this.jobs.filter((j) => (j.state !== "queued" && j.state !== "running") && !!this.runOf(j)?.endedAt);
		if (done.length > 60) {
			const drop = new Set(done.slice(0, done.length - 60));
			this.jobs = this.jobs.filter((j) => !drop.has(j));
		}
		this.changed();
		queueMicrotask(() => this.pump());
		return job;
	}

	/** Cancel what's left of a run: queued jobs don't start, running ones are stopped. */
	cancelRun(id: string) {
		const r = this.getRun(id);
		if (r) for (const j of this.jobsOf(r)) this.cancel(j.id);
	}

	cancel(jobId: string) {
		const j = this.jobs.find((x) => x.id === jobId);
		if (!j) return;
		if (j.state === "queued") this.finish(j, "cancelled", "Cancelled before it started", "muted");
		else if (j.state === "running") {
			this.log(j, "Cancelling…", "warning");
			j.abort.abort();
		}
	}

	private pump() {
		if (this.quiescing) return;
		const running = this.jobs.filter((j) => j.state === "running");
		for (const j of this.jobs) {
			if (running.length >= MAX_RUNNING) break;
			if (j.state !== "queued" || running.some((r) => r.group === j.group)) continue;
			j.state = "running";
			j.startedAt = Date.now();
			running.push(j);
			void this.execute(j);
		}
		this.changed();
	}

	private log(j: Job, text: string, tone?: Tone) {
		const line = { text, at: Date.now(), tone };
		j.lines.push(line);
		if (j.lines.length > MAX_LINES) j.lines.splice(0, j.lines.length - MAX_LINES);
		try {
			this.store.appendLog(j.id, `${new Date(line.at).toISOString()} ${text}`);
		} catch {}
		this.changed();
	}

	private finish(j: Job, state: Job["state"], result: string, tone: Tone) {
		j.state = state;
		j.result = result;
		j.tone = tone;
		j.endedAt = Date.now();
		this.ended(j.resume?.job ?? j.id);
		this.log(j, result, tone === "danger" ? "danger" : tone === "success" ? "success" : "muted");
		if (j.quiet)
			try {
				this.store.removeLog(j.id);
			} catch {}
		queueMicrotask(() => {
			this.settle(j.run);
			this.pump();
		});
	}

	/** When the last job of a run ends: its summary, and one audit entry for runs of several. */
	private settle(runId: string) {
		const r = this.getRun(runId);
		if (!r || r.endedAt) return;
		const jobs = this.jobsOf(r);
		if (jobs.some((j) => j.state === "queued" || j.state === "running")) return;
		r.endedAt = Date.now();
		this.findCopies();
		r.summary = summarize(r, jobs, this);
		// Runs of several jobs record a summary; so does a run with quiet checks, which record
		// nothing else.
		const quiet = jobs.filter((j) => j.quiet).length;
		const what = jobs.length === 1 && jobs[0].itemId ? `${this.item(jobs[0].itemId)?.name ?? jobs[0].title} · ` : "";
		if (jobs.length > 1 || quiet) this.record({ event: "run", text: `${r.title}: ${what}${r.summary.text}`, tone: jobs.length === 1 && quiet ? "muted" : r.summary.tone, by: r.by, run: r.id, detail: { kind: r.kind, jobs: String(jobs.length), ...(quiet ? { quiet: String(quiet) } : {}) } });
		this.changed();
		this.onRunDone?.(r);
	}

	/** What providers get: commands and fetches, logged to the job. */
	private ctx(j: Job, extraEnv: Record<string, string | undefined> = {}): Ctx {
		const verbose = j.type !== "check" && j.type !== "scan";
		const env = baseEnv(extraEnv);
		const c: Ctx = {
			signal: j.abort.signal,
			run: (argv, opts = {}) => {
				this.log(j, `$ ${show(argv)}`, "info");
				return run(argv, { signal: j.abort.signal, ...opts, env: { ...env, ...opts.env }, onLine: verbose ? (l) => this.log(j, l.text, l.stream === "err" ? "muted" : undefined) : undefined });
			},
			output: (argv, opts = {}) => {
				this.log(j, `$ ${show(argv)}`, "info");
				return output(argv, { signal: j.abort.signal, ...opts, env: { ...env, ...opts.env } });
			},
			json: async (url, init) => JSON.parse(await this.fetchText(j, url, init?.headers)),
			text: (url) => this.fetchText(j, url),
			log: (text, tone) => this.log(j, text, tone === "warning" ? "warning" : tone === "danger" ? "danger" : tone === "success" ? "success" : "muted"),
		};
		return c;
	}

	private async fetchText(j: Job, url: string, headers: Record<string, string> = {}): Promise<string> {
		this.log(j, `GET ${url}`, "muted");
		if (sandboxed()) noNetwork(url);
		const res = await fetch(url, { headers: { "User-Agent": UA, ...headers }, signal: AbortSignal.any([j.abort.signal, AbortSignal.timeout(30_000)]), redirect: "follow" });
		if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
		return res.text();
	}

	private async execute(j: Job) {
		try {
			if (j.type === "scan") await this.runScan(j);
			else {
				const it = this.item(j.itemId!);
				if (!it) return this.finish(j, "cancelled", "The item was removed", "muted");
				if (j.resume) await this.runResume(j, it);
				else if (j.type === "check") await this.runCheck(j, it);
				else if (j.type === "update") await this.runUpdate(j, it);
				else if (j.type === "remove") await this.runRemove(j, it);
				else await this.runRollback(j, it);
			}
		} catch (e) {
			const msg = (e as Error).message ?? String(e);
			const cancelled = j.abort.signal.aborted;
			const ran = this.running.some((r) => r.job === j.id && r.pid);
			if (cancelled) this.finish(j, "cancelled", "Cancelled", "muted");
			else this.finish(j, "failed", msg, "danger");
			// Checks record their own failures; updates, rollbacks and scans are recorded here.
			if (j.type !== "check") {
				const it = j.itemId ? this.item(j.itemId) : undefined;
				this.record({ event: cancelled ? "cancelled" : j.type === "remove" ? "removed" : j.type, item: it?.id, name: it?.name, text: cancelled ? `${j.title}: cancelled` : `${j.title} failed: ${msg}`, tone: cancelled ? "muted" : "danger", job: j.id, by: j.by });
				// Stopped partway: look at what's installed now, quietly.
				const again = ran && it && !it.state.needsAuth ? this.enqueue("check", it, "schedule") : null;
				if (again) again.recheck = true;
			}
		}
		if (j.state === "running") this.finish(j, "done", j.result ?? "Done", j.tone ?? "success");
	}

	// ── scan ──────────────────────────────────────────────────────────────
	private async runScan(j: Job) {
		const ctx = this.ctx(j);
		const candidates: Candidate[] = [];
		const errors: Record<string, string> = {};
		await Promise.all(
			providers().filter((p) => p.id !== "custom").map(async (p) => {
				try {
					if (!(await p.available())) return this.log(j, `${p.label}: not installed`, "muted");
					const found = await p.discover(ctx);
					candidates.push(...found);
					this.log(j, `${p.label}: ${found.length} found`);
				} catch (e) {
					errors[p.id] = (e as Error).message;
					this.log(j, `${p.label}: ${(e as Error).message}`, "danger");
				}
			}),
		);
		const diff = scanDiff(this.discovered, candidates, errors, this.items);
		const apps = await installedApps(ctx).then(appCopies, (e) => (this.log(j, `Apps installed twice: ${(e as Error).message}`, "danger"), []));
		this.discovered = { at: Date.now(), candidates, errors, diff, apps };
		this.store.saveDiscovered(this.discovered);
		const run = this.runOf(j);
		if (run) run.diff = diff;
		const n = Object.keys(errors).length;
		const changes = diff.prevAt === undefined ? [] : [`${diff.added.length} new`, `${diff.gone.length} gone`, diff.changed.length ? `${diff.changed.length} changed version` : ""].filter(Boolean);
		j.result = [`Found ${candidates.length}`, ...changes, diff.missing.length ? `${diff.missing.length} watched not found` : "", n ? `${n} provider${n > 1 ? "s" : ""} failed` : ""].filter(Boolean).join(" · ");
		j.tone = n || diff.missing.length ? "warning" : "success";
		this.record({ event: "scan", text: j.result, tone: j.tone, job: j.id, by: j.by });
	}

	// ── check ─────────────────────────────────────────────────────────────
	private async runCheck(j: Job, it: Item) {
		const p = provider(it.provider);
		if (!p) throw new Error(`Unknown provider ${it.provider}`);
		const started = Date.now();
		j.before = { update: hasUpdate(it), latest: it.state.latest };
		const was = { installed: it.state.installed, failing: it.state.failures > 0 || !!it.state.error, blocked: it.state.blocked };
		let res: Check;
		try {
			res = await p.check(it, this.ctx(j));
		} catch (e) {
			if (j.abort.signal.aborted) throw e;
			// The same failure again, on schedule, is quiet too.
			j.quiet = j.by === "schedule" && !j.resume && it.state.error === (e as Error).message;
			it.state.failures++;
			it.state.error = (e as Error).message;
			it.state.checkedAt = Date.now();
			it.state.checkMs = Date.now() - started;
			it.state.nextAt = Date.now() + backoff(it.state.failures, this.interval(it));
			this.save();
			if (!j.quiet) this.record({ event: "check", item: it.id, name: it.name, text: `Check failed: ${it.state.error}`, tone: "danger", job: j.id, by: j.by });
			throw e;
		}
		this.applyCheck(it, res, started);
		const s = it.state;
		const text = s.blocked && !s.latest ? s.blocked : hasUpdate(it) ? `Update available: ${s.installed} → ${s.latest}${s.blocked ? ` (${s.blocked})` : ""}` : s.outdated ? `${s.latest} available, ${it.pinned ? "pinned" : "skipped"}` : `Up to date (${s.installed ?? "?"})`;
		const tone: Tone = s.eol?.past ? "danger" : hasUpdate(it) ? "warning" : s.blocked ? "warning" : "success";
		j.result = text + (s.eol?.past ? " · end of life" : "");
		j.tone = tone;
		j.found = hasUpdate(it) ? (j.before!.update && j.before!.latest === s.latest ? "update" : "new-update") : s.outdated ? "held" : "ok";
		// A scheduled check that changed nothing about the item isn't worth an entry of its own.
		j.quiet = j.by === "schedule" && !j.resume && !was.failing && was.installed === s.installed && j.before!.latest === s.latest && was.blocked === s.blocked;
		if (!j.quiet && !j.resume) this.record({ event: "check", item: it.id, name: it.name, text: j.result, tone, job: j.id, by: j.by, detail: { installed: s.installed ?? "", latest: s.latest ?? "", took: `${s.checkMs} ms` } });
		// A scheduled check that found an update may start an automatic one.
		if (j.by === "schedule" && !j.recheck && hasUpdate(it)) {
			const why = autoBlocker(it, this.settings, { onAC: await onAC(), hour: new Date().getHours() });
			if (!why) this.enqueue("update", it, "auto", s.latest);
		}
	}

	applyCheck(it: Item, res: Check, started = Date.now()) {
		const s = it.state;
		s.installed = res.installed ?? s.installed;
		s.latest = res.latest ?? s.latest;
		s.outdated = res.outdated ?? (!!s.installed && !!s.latest && compare(s.latest, s.installed) > 0);
		s.channel = res.channel;
		s.beyond = res.beyond;
		s.eol = res.eol;
		s.blocked = res.blocked;
		if (res.needsAuth) s.needsAuth = true;
		s.homepage = res.homepage ?? s.homepage;
		s.error = undefined;
		s.failures = 0;
		s.checkedAt = Date.now();
		s.checkMs = Date.now() - started;
		s.nextAt = Date.now() + jitter(this.interval(it));
		if (it.skip && s.latest && compare(s.latest, it.skip) > 0) it.skip = undefined; // a newer one: offer again
		this.save();
	}

	// ── update ────────────────────────────────────────────────────────────
	/** Prepare an update's plan (for the review dialog and the job itself). */
	async plan(it: Item, target: string, ctx?: Ctx): Promise<Plan> {
		const p = provider(it.provider)!;
		const plan = await p.plan(it, target, ctx ?? this.quietCtx());
		if (it.state.needsAuth) plan.needsAuth = true;
		return plan;
	}

	/** A context for work outside jobs (review dialog: plans and notes). */
	quietCtx(): Ctx {
		const env = baseEnv();
		return {
			run: (argv, opts = {}) => run(argv, { ...opts, env: { ...env, ...opts.env } }),
			output: (argv, opts = {}) => output(argv, { ...opts, env: { ...env, ...opts.env } }),
			json: async (url, init) => {
				if (sandboxed()) noNetwork(url);
				const res = await fetch(url, { headers: { "User-Agent": UA, ...init?.headers }, signal: AbortSignal.timeout(30_000) });
				if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
				return (await res.json()) as any;
			},
			text: async (url) => {
				if (sandboxed()) noNetwork(url);
				const res = await fetch(url, { headers: { "User-Agent": UA }, signal: AbortSignal.timeout(30_000) });
				if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
				return res.text();
			},
			log: () => {},
		};
	}

	private async runUpdate(j: Job, it: Item) {
		const target = j.target ?? it.state.latest;
		if (!target) throw new Error("No newer version known: check first");
		const from = it.state.installed;
		const you = interactive(j.by);
		// While you're here, a password prompt can reach you; unattended, it fails fast.
		const env = you ? { SUDO_ASKPASS: this.askpass, UPKEEP_ASKPASS_PROMPT: `Upkeep needs your administrator password to update ${it.name}.` } : {};
		const ctx = this.ctx(j, env);
		const plan = await this.plan(it, target, ctx);
		this.log(j, `${it.name}: ${from ?? "?"} → ${target}${you ? "" : ` (${j.by === "auto" ? "automatic" : "scheduled"})`}`);
		for (const w of plan.warnings) this.log(j, w, "warning");
		if (!you) {
			const why = planBlocker(plan) ?? autoBlocker(it, this.settings, { onAC: await onAC(), hour: new Date().getHours() });
			if (why) {
				j.result = `Not updated automatically: ${why}`;
				j.tone = "muted";
				this.record({ event: "skipped", item: it.id, name: it.name, text: j.result, tone: "muted", job: j.id, by: j.by });
				return;
			}
		}
		if (plan.unverified) {
			if (it.reviewed !== recipeHash(it.data)) throw new Error("Review this recipe before it runs");
			this.log(j, "Running your own command (unverified).", "warning");
		}
		if (it.provider === "git") {
			const why = await gitPrecheck(it, ctx);
			if (why) throw new Error(why);
		}
		this.log(j, `Updating ${from ?? "?"} → ${target}: ${plan.steps.map((s) => s.label ?? show(s.argv)).join(" && ")}`, "info");

		// A running app: quit it first (you agreed in the review dialog); never automatically.
		let teamBefore: string | undefined;
		if (plan.app) {
			if (await appRunning(plan.app.path)) {
				if (!you) throw new Error(`${plan.app.name} is running`);
				this.log(j, `Quitting ${plan.app.name}…`);
				const app = plan.app.bundleId ? `application id ${JSON.stringify(plan.app.bundleId)}` : `application ${JSON.stringify(plan.app.path)}`;
				await ctx.run(["/usr/bin/osascript", "-e", `tell ${app} to quit`], { timeoutMs: 30_000 });
				for (let i = 0; i < 30 && (await appRunning(plan.app.path)); i++) await Bun.sleep(1000);
				if (await appRunning(plan.app.path)) throw new Error(`${plan.app.name} didn't quit (unsaved work?). Quit it and try again.`);
			}
			teamBefore = await teamId(plan.app.path);
			if (teamBefore) this.log(j, `Signed by team ${teamBefore}`, "muted");
		}

		if (!plan.handoff) this.begin(j, it, target);
		try {
			for (const step of plan.steps) await this.step(j, ctx, step, it);
		} finally {
			if (you && plan.needsAuth) await run(["/usr/bin/sudo", "-k"], { env: baseEnv(), timeoutMs: 5000 }).catch(() => {});
		}

		if (plan.handoff) {
			it.state.nextAt = Date.now() + 10 * MIN;
			this.save();
			j.result = `Opened. ${plan.handoff.split(".")[0]}. Upkeep checks again in 10 minutes.`;
			j.tone = "info";
			this.record({ event: "update", item: it.id, name: it.name, text: j.result, tone: "info", job: j.id, by: j.by });
			return;
		}

		// Did it work? Check again, compare versions and the signature.
		this.log(j, "Checking the result…", "muted");
		let after: Check;
		try {
			after = await provider(it.provider)!.check(it, ctx);
		} catch (e) {
			if (j.abort.signal.aborted) throw e;
			// The commands succeeded; only reading the result didn't (offline, a rate limit…).
			it.state.nextAt = Date.now() + 10 * MIN;
			this.save();
			j.result = `Ran without errors, but the result couldn't be checked: ${(e as Error).message}. Upkeep checks again in 10 minutes.`;
			j.tone = "warning";
			this.record({ event: "update", item: it.id, name: it.name, text: j.result, tone: "warning", job: j.id, by: j.by });
			return;
		}
		const previous = it.state.installed;
		this.applyCheck(it, after);
		const got = it.state.installed;
		let tone: Tone = "success";
		let text = `Updated ${previous ?? "?"} → ${got ?? "?"}`;
		if (it.provider !== "git" && got && compare(got, target) < 0) {
			tone = "warning";
			text = `Ran without errors, but it's at ${got}, not ${target}`;
		} else if (got === previous && it.state.outdated) {
			// Same version as before and still behind: nothing was updated, however versions compare.
			tone = "warning";
			text = `Ran without errors, but it's still at ${got ?? "?"}, not ${target}`;
		}
		if (plan.app && teamBefore) {
			const teamAfter = await teamId(plan.app.path);
			if (teamAfter !== teamBefore) {
				tone = "danger";
				text += ` · SIGNATURE CHANGED: team ${teamBefore} → ${teamAfter ?? "unsigned"}`;
			} else this.log(j, `Signature checked: team ${teamAfter}`, "success");
		}
		if (previous && previous !== got) it.state.previous = previous;
		it.state.updatedAt = Date.now();
		this.save();
		for (const sib of this.siblings(it)) this.enqueue("check", sib, j.by);
		j.result = text;
		j.tone = tone;
		this.record({ event: "update", item: it.id, name: it.name, text, tone, job: j.id, by: j.by, detail: { from: previous ?? "", to: got ?? "" } });
	}

	private async step(j: Job, ctx: Ctx, step: Step, it: Item) {
		if (step.label) this.log(j, step.label, "info");
		// Whatever happened (even a failure or a cancel), what was known before may be wrong now.
		const r = await ctx.run(step.argv, { cwd: step.cwd, env: step.env, timeoutMs: step.timeoutMs ?? 30 * MIN, onStart: (pid) => this.started(j.id, pid) }).finally(() => provider(it.provider)?.invalidate?.());
		if (r.cancelled) throw new Error("Cancelled");
		if (r.timedOut) throw new Error(`Timed out: ${show(step.argv)}`);
		if (r.code !== 0) {
			const text = r.err + r.out;
			if (askedForPassword(text)) {
				it.state.needsAuth = true;
				it.state.blocked = "Asked for a password: start it yourself";
				this.save();
				throw new Error("It asked for a password. Upkeep marked it as needing you; start the update yourself.");
			}
			throw new Error(`${show(step.argv)} failed (exit ${r.code}): ${text.trim().split("\n").slice(-2).join(" ")}`);
		}
	}

	// ── rollback ──────────────────────────────────────────────────────────
	private async runRollback(j: Job, it: Item) {
		const p = provider(it.provider)!;
		const to = it.state.previous;
		const plan = to && p.rollback?.(it, to);
		if (!to || !plan) throw new Error("Nothing to roll back to");
		const ctx = this.ctx(j);
		for (const w of plan.warnings) this.log(j, w, "warning");
		this.begin(j, it, to);
		for (const step of plan.steps) await this.step(j, ctx, step, it);
		const from = it.state.installed;
		this.applyCheck(it, await p.check(it, ctx));
		it.state.previous = undefined;
		this.save();
		j.result = `Rolled back ${from} → ${it.state.installed}`;
		j.tone = "success";
		this.record({ event: "rollback", item: it.id, name: it.name, text: j.result, tone: "success", job: j.id, by: j.by });
	}

	// ── schedule ──────────────────────────────────────────────────────────
	tick(now = Date.now()) {
		this.prune();
		const due = this.items.filter((it) => it.state.nextAt <= now && runnable(it));
		if (due.length) this.batch("check", due, "schedule", "Scheduled check");
	}

	/** Apply the audit and log retention, at most once a day (and on the first tick). */
	prune(force = false) {
		const now = Date.now();
		if (this.quiescing || (!force && now - this.prunedAt < 86_400_000)) return;
		this.prunedAt = now;
		try {
			const out = this.store.prune(now);
			if (out.entries) this.audit = this.store.recentAudit();
			if (out.entries || out.logs || out.rotated) console.error(`upkeep: retention removed ${out.entries} audit entries, ${out.logs} job logs, ${out.rotated} old audit files`);
		} catch (err) {
			console.error("upkeep: can't apply retention:", err);
		}
	}

	nextCheck = () => this.items.filter(runnable).reduce<number | undefined>((m, it) => (m === undefined || it.state.nextAt < m ? it.state.nextAt : m), undefined);
	updates = () => this.items.filter(hasUpdate);
	needsYou = () => this.items.filter((it) => hasUpdate(it) && (it.state.blocked || it.state.needsAuth));
	active = () => this.jobs.filter((j) => j.state === "running" || j.state === "queued");
}

// ── macOS helpers ─────────────────────────────────────────────────────────
export async function onAC(): Promise<boolean> {
	const r = await run(["/usr/bin/pmset", "-g", "batt"], { timeoutMs: 5000 }).catch(() => null);
	return !r || !r.out.includes("Battery Power");
}

export async function appRunning(app: string): Promise<boolean> {
	const r = await run(["/usr/bin/pgrep", "-f", `${app}/Contents/MacOS/`], { timeoutMs: 5000 }).catch(() => null);
	return r?.code === 0;
}

/** The Team ID an app is signed by (codesign prints it on stderr). */
export async function teamId(app: string): Promise<string | undefined> {
	const r = await run(["/usr/bin/codesign", "-dv", "--verbose=2", app], { timeoutMs: 30_000 }).catch(() => null);
	return r?.err.match(/TeamIdentifier=(\S+)/)?.[1] ?? undefined;
}

/**
 * `sudo -A` runs this to ask for the password: a native dialog naming what it's for. The
 * password goes to sudo on stdout and nowhere else.
 */
const ASKPASS = `#!/bin/sh
# Upkeep's password prompt for sudo -A (SUDO_ASKPASS). Shows a macOS dialog; the password goes
# to sudo on stdout and is never stored. Cancel makes sudo fail.
exec /usr/bin/osascript \\
  -e 'on run argv' \\
  -e 'display dialog (item 1 of argv) default answer "" with hidden answer with title "Upkeep" with icon caution buttons {"Cancel", "OK"} default button "OK"' \\
  -e 'return text returned of result' \\
  -e 'end run' \\
  "\${UPKEEP_ASKPASS_PROMPT:-Upkeep needs your administrator password.}"
`;

// ── runs ──────────────────────────────────────────────────────────────────
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const names = (list: string[]) => (list.length <= 3 ? list.join(", ") : `${list.slice(0, 3).join(", ")} +${list.length - 3}`);

/** A run's outcome in one line. */
export function summarize(r: Run, jobs: Job[], engine: Engine): { text: string; tone: Tone } {
	const failed = jobs.filter((j) => j.state === "failed");
	const cancelled = jobs.filter((j) => j.state === "cancelled");
	const tail = [failed.length ? `${failed.length} failed` : "", cancelled.length ? `${cancelled.length} cancelled` : ""].filter(Boolean);
	const name = (j: Job) => (j.itemId ? (engine.item(j.itemId)?.name ?? j.title) : j.title);
	if (jobs.length === 1) {
		const j = jobs[0];
		return { text: j.result ?? j.state, tone: j.tone ?? (j.state === "failed" ? "danger" : j.state === "cancelled" ? "muted" : "success") };
	}
	if (r.kind === "check") {
		const fresh = jobs.filter((j) => j.found === "new-update");
		// Offline: "all up to date · 27 failed" would claim what nobody could check.
		if (failed.length && failed.length + cancelled.length === jobs.length) return { text: ["Nothing could be checked", ...tail].join(" · "), tone: "danger" };
		const head = `Checked ${jobs.length - cancelled.length}`;
		const found = fresh.length ? `${plural(fresh.length, "new update")}: ${names(fresh.map(name))}` : jobs.some((j) => j.found === "update") ? "no new updates" : "all up to date";
		return { text: [head, found, ...tail].join(" · "), tone: failed.length ? "warning" : fresh.length ? "info" : "success" };
	}
	// updates and rollbacks
	const ok = jobs.filter((j) => j.state === "done" && (j.tone === "success" || j.tone === "info"));
	const odd = jobs.filter((j) => j.state === "done" && (j.tone === "warning" || j.tone === "danger"));
	const skipped = jobs.filter((j) => j.state === "done" && j.tone === "muted");
	const verb = r.kind === "rollback" ? "Rolled back" : "Updated";
	const text = [ok.length ? `${verb} ${ok.length}` : `Nothing ${verb.toLowerCase()}`, odd.length ? `${odd.length} need${odd.length === 1 ? "s" : ""} a look` : "", skipped.length ? `${skipped.length} skipped` : "", ...tail].filter(Boolean).join(" · ");
	return { text, tone: failed.length || odd.some((j) => j.tone === "danger") ? "danger" : odd.length ? "warning" : ok.length ? "success" : "muted" };
}

/** Compare a scan with the previous one, and with what's watched. */
export function scanDiff(prev: Discovered | null, candidates: Candidate[], errors: Record<string, string>, items: Item[]): ScanDiff {
	const now = new Map(candidates.map((c) => [c.id, c]));
	const missing = items.filter((it) => it.provider !== "custom" && !errors[it.provider] && !now.has(it.id)).map((it) => it.id);
	if (!prev) return { added: [], gone: [], changed: [], missing };
	const before = new Map(prev.candidates.map((c) => [c.id, c]));
	return {
		prevAt: prev.at,
		added: candidates.filter((c) => !before.has(c.id)).map((c) => c.id),
		// A provider that failed this time didn't lose anything.
		gone: prev.candidates.filter((c) => !now.has(c.id) && !errors[c.provider]),
		changed: candidates.filter((c) => before.has(c.id) && before.get(c.id)!.installed !== c.installed).map((c) => ({ id: c.id, from: before.get(c.id)!.installed, to: c.installed })),
		missing,
	};
}
