// Upkeep's files in its data folder: items, settings, the last scan's results in `cache/` (JSON,
// written atomically), the audit log (JSON lines, append-only, rotated) and one log file per job.
// `prune` keeps the audit log and job logs within `RETENTION`.
// ToolBelt's snapshots leave `cache/` out (`HISTORY` in plugin.ts): a scan rebuilds it.
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Candidate, Item } from "./types";

/** What changed since the previous scan. Unknown to older versions, which ignore it. */
export type ScanDiff = {
	/** When the previous scan ran; absent on the first scan (nothing to compare with). */
	prevAt?: number;
	/** Candidate ids found now but not last time. */
	added: string[];
	/** Candidates found last time but not now. */
	gone: Candidate[];
	/** Candidates whose version changed. */
	changed: { id: string; from?: string; to?: string }[];
	/** Watched items this scan didn't find (their provider ran without errors). */
	missing: string[];
};
export type Discovered = { at: number; candidates: Candidate[]; errors: Record<string, string>; diff?: ScanDiff };

export type Settings = {
	intervalHours: number;
	/** Master switch for automatic updates. Off until you turn it on. */
	autoUpdates: boolean;
	/** Automatic updates only on AC power. */
	acOnly: boolean;
	/** When automatic updates may run. */
	window: "any" | "night";
	/** Folders to look for git clones in, comma-separated, ~ allowed. */
	folders: string;
	/** Use the GitHub CLI (if signed in) for release notes: higher rate limit. */
	useGh: boolean;
};

export const DEFAULT_SETTINGS: Settings = {
	intervalHours: 6,
	autoUpdates: false,
	acOnly: true,
	window: "any",
	folders: "~/dev, ~/code, ~/src, ~/projects, ~/Developer, ~/work",
	useGh: true,
};

export type Tone = "default" | "muted" | "success" | "warning" | "danger" | "info";
export type AuditEntry = {
	at: number;
	/** What happened. */
	event: "added" | "removed" | "changed" | "scan" | "check" | "update" | "rollback" | "skipped" | "cancelled" | "started" | "run";
	item?: string;
	name?: string;
	text: string;
	tone: Tone;
	job?: string;
	/** The run (one request: a scan, "check all", a batch of updates) this belongs to. A run
	 *  of several jobs also records one `run` entry with its summary. Older entries have none. */
	run?: string;
	/** Who started it: you, the schedule, an automatic update. */
	by?: "you" | "agent" | "schedule" | "auto";
	detail?: Record<string, string>;
};

const AUDIT_MAX = 10 * 1024 * 1024;
const DAY = 86_400_000;

/**
 * How long the audit log and job logs keep things. Routine results go after a week:
 * a scheduled check that found everything up to date or the same as its previous check, and
 * the summary of a scheduled run of such checks. Everything else goes after 90 days. A job's
 * log goes with its last audit entry; a log no entry refers to (a cancelled check, a job
 * still running) after two days.
 */
export const RETENTION = { routineDays: 7, days: 90, orphanDays: 2, rotatedFiles: 2 };

/** Whether an entry is routine. `repeat`: it says the same as the item's previous check. */
export const routine = (e: AuditEntry, repeat = false) =>
	e.by === "schedule" && ((e.event === "check" && (e.tone === "success" || repeat)) || (e.event === "run" && e.detail?.kind === "check" && (e.tone === "success" || (!!e.detail.quiet && e.detail.quiet === e.detail.jobs))));
/** Whether retention keeps an entry at `now`. */
export const retained = (e: AuditEntry, now: number, repeat = false) => typeof e.at === "number" && now - e.at < (routine(e, repeat) ? RETENTION.routineDays : RETENTION.days) * DAY;

export type Pruned = { entries: number; logs: number; rotated: number };
/** The last scan's results: rebuilt by a scan, so snapshots leave the folder out. */
const DISCOVERED = "cache/discovered.json";

export class Store {
	readonly logs: string;
	constructor(readonly dir: string) {
		this.logs = join(dir, "logs");
		mkdirSync(this.logs, { recursive: true });
	}

	private read<T>(name: string, fallback: T): T {
		try {
			return JSON.parse(readFileSync(join(this.dir, name), "utf8")) as T;
		} catch {
			return fallback;
		}
	}

	/** Write to a temporary file, then rename: a crash never leaves half a file. */
	private write(name: string, value: unknown) {
		const file = join(this.dir, name);
		const tmp = `${file}.${process.pid}.tmp`;
		writeFileSync(tmp, JSON.stringify(value, null, "\t") + "\n", { mode: 0o600 });
		renameSync(tmp, file);
	}

	items = () => this.read<Item[]>("items.json", []);
	saveItems = (items: Item[]) => this.write("items.json", items);
	settings = (): Settings => ({ ...DEFAULT_SETTINGS, ...this.read<Partial<Settings>>("settings.json", {}) });
	saveSettings = (s: Settings) => this.write("settings.json", s);
	/** The last scan. Earlier versions kept it at the top of the data folder: read there until the next scan. */
	discovered = () => this.read<Discovered | null>(DISCOVERED, null) ?? this.read<Discovered | null>("discovered.json", null);
	saveDiscovered = (d: Discovered) => {
		mkdirSync(join(this.dir, "cache"), { recursive: true });
		this.write(DISCOVERED, d);
		rmSync(join(this.dir, "discovered.json"), { force: true });
	};

	audit(entry: AuditEntry) {
		const file = join(this.dir, "audit.jsonl");
		try {
			if (existsSync(file) && statSync(file).size > AUDIT_MAX) renameSync(file, join(this.dir, `audit-${new Date().toISOString().slice(0, 10)}.jsonl`));
		} catch {}
		appendFileSync(file, JSON.stringify(entry) + "\n", { mode: 0o600 });
	}

	/** The newest `n` audit entries, oldest first. */
	recentAudit(n = 2000): AuditEntry[] {
		try {
			const lines = readFileSync(join(this.dir, "audit.jsonl"), "utf8").trim().split("\n");
			return lines
				.slice(-n)
				.map((l) => {
					try {
						return JSON.parse(l) as AuditEntry;
					} catch {
						return null;
					}
				})
				.filter((e): e is AuditEntry => !!e);
		} catch {
			return [];
		}
	}

	/**
	 * Apply `RETENTION`: rewrite the audit log without expired entries (atomically), delete
	 * old rotated audit files and job logs no kept entry refers to. Idempotent: an
	 * interrupted run leaves a valid audit log and is finished by the next one.
	 */
	prune(now = Date.now()): Pruned {
		const out: Pruned = { entries: 0, logs: 0, rotated: 0 };
		const file = join(this.dir, "audit.jsonl");
		const keep = new Set<string>();
		let text = "";
		try {
			text = readFileSync(file, "utf8");
		} catch {}
		const lines = text.split("\n").filter(Boolean);
		const kept: string[] = [];
		const last = new Map<string, string>();
		for (const l of lines) {
			let e: AuditEntry | null = null;
			try {
				e = JSON.parse(l) as AuditEntry;
			} catch {}
			if (!e) continue;
			let repeat = false;
			if (e.event === "check" && e.item) {
				repeat = last.get(e.item) === e.text;
				last.set(e.item, e.text);
			}
			if (!retained(e, now, repeat)) continue;
			kept.push(l);
			if (e.job) keep.add(e.job);
		}
		out.entries = lines.length - kept.length;
		if (out.entries) {
			const tmp = `${file}.${process.pid}.tmp`;
			writeFileSync(tmp, kept.map((l) => l + "\n").join(""), { mode: 0o600 });
			renameSync(tmp, file);
		}
		const age = (path: string) => {
			try {
				return now - statSync(path).mtimeMs;
			} catch {
				return 0;
			}
		};
		const rotated = readdirSync(this.dir)
			.filter((f) => /^audit-.+\.jsonl$/.test(f))
			.map((f) => ({ path: join(this.dir, f), age: age(join(this.dir, f)) }))
			.sort((a, b) => a.age - b.age);
		rotated.forEach((r, i) => {
			if (i < RETENTION.rotatedFiles && r.age < RETENTION.days * DAY) return;
			rmSync(r.path, { force: true });
			out.rotated++;
		});
		for (const f of readdirSync(this.logs)) {
			if (!f.endsWith(".log") || keep.has(f.slice(0, -4))) continue;
			const path = join(this.logs, f);
			if (age(path) < RETENTION.orphanDays * DAY) continue;
			rmSync(path, { force: true });
			out.logs++;
		}
		return out;
	}

	logFile = (job: string) => join(this.logs, `${job}.log`);
	removeLog = (job: string) => rmSync(this.logFile(job), { force: true });
	appendLog = (job: string, line: string) => appendFileSync(this.logFile(job), line + "\n", { mode: 0o600 });
	readLog(job: string, maxLines = 400): string[] {
		try {
			return readFileSync(this.logFile(job), "utf8").trimEnd().split("\n").slice(-maxLines);
		} catch {
			return [];
		}
	}
}
