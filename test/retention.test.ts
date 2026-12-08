// Retention of the audit log and job logs, and the Activity screen's size with a long history.
import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LIMITS } from "@toolbelt/sdk/package";
import { validateTree } from "@toolbelt/sdk/validation";
import { RETENTION, Store, retained, type AuditEntry } from "../lib/store";
import { ACTIVITY_ROWS, activity } from "../ui";

const DAY = 86_400_000;
const NOW = Date.UTC(2026, 11, 1);
const store = () => new Store(join(mkdtempSync(join(tmpdir(), "upkeep-")), "data"));
const check = (at: number, job: string, over: Partial<AuditEntry> = {}): AuditEntry => ({ at, event: "check", item: "brew:act", name: "act", text: "Up to date (1.0.0)", tone: "success", job, by: "schedule", detail: { installed: "1.0.0", latest: "1.0.0", took: "12 ms" }, ...over });
const touch = (path: string, at: number) => utimesSync(path, at / 1000, at / 1000);

test("routine results go after a week, everything else after 90 days", () => {
	const old = NOW - 10 * DAY;
	expect(retained(check(old, "a"), NOW)).toBe(false);
	expect(retained(check(old, "a", { by: "you" }), NOW)).toBe(true);
	expect(retained(check(old, "a", { tone: "warning", text: "Update available" }), NOW)).toBe(true);
	expect(retained({ at: old, event: "run", text: "Scheduled check: Checked 2 · all up to date", tone: "success", by: "schedule", run: "r", detail: { kind: "check", jobs: "2" } }, NOW)).toBe(false);
	expect(retained({ at: old, event: "run", text: "Scheduled check: act · Update available", tone: "muted", by: "schedule", run: "r", detail: { kind: "check", jobs: "1", quiet: "1" } }, NOW)).toBe(false);
	expect(retained({ at: old, event: "run", text: "Scheduled check: Checked 2 · 1 new update", tone: "info", by: "schedule", run: "r", detail: { kind: "check", jobs: "2", quiet: "1" } }, NOW)).toBe(true);
	expect(retained(check(NOW - (RETENTION.days + 1) * DAY, "a", { by: "you" }), NOW)).toBe(false);
});

test("prune rewrites the audit log and deletes the logs and old files nothing keeps", () => {
	const s = store();
	const entries = [check(NOW - 30 * DAY, "routine-old"), check(NOW - 30 * DAY, "manual-old", { by: "you" }), check(NOW - 100 * DAY, "ancient", { event: "update", by: "you" }), check(NOW - DAY, "routine-new")];
	writeFileSync(join(s.dir, "audit.jsonl"), entries.map((e) => JSON.stringify(e)).join("\n") + "\nnot json\n");
	for (const job of ["routine-old", "manual-old", "ancient", "routine-new", "orphan-old", "orphan-new"]) {
		writeFileSync(s.logFile(job), "line\n");
		touch(s.logFile(job), job === "orphan-new" ? NOW - DAY : NOW - 30 * DAY);
	}
	for (const [name, age] of [["audit-2026-01-01.jsonl", 200], ["audit-2026-11-20.jsonl", 10], ["audit-2026-11-25.jsonl", 5], ["audit-2026-11-28.jsonl", 3]] as const) {
		writeFileSync(join(s.dir, name), "{}\n");
		touch(join(s.dir, name), NOW - age * DAY);
	}
	writeFileSync(join(s.logs, "notes.txt"), "not a job log");
	touch(join(s.logs, "notes.txt"), NOW - 300 * DAY);

	expect(s.prune(NOW)).toEqual({ entries: 3, logs: 3, rotated: 2 });
	expect(s.recentAudit().map((e) => e.job)).toEqual(["manual-old", "routine-new"]);
	for (const job of ["manual-old", "routine-new", "orphan-new"]) expect(existsSync(s.logFile(job))).toBe(true);
	for (const job of ["routine-old", "ancient", "orphan-old"]) expect(existsSync(s.logFile(job))).toBe(false);
	expect(existsSync(join(s.dir, "audit-2026-11-28.jsonl")) && existsSync(join(s.dir, "audit-2026-11-25.jsonl"))).toBe(true);
	expect(existsSync(join(s.dir, "audit-2026-11-20.jsonl")) || existsSync(join(s.dir, "audit-2026-01-01.jsonl"))).toBe(false);
	expect(existsSync(join(s.logs, "notes.txt"))).toBe(true);
	// Nothing left to do: the audit log isn't rewritten again.
	const before = readFileSync(join(s.dir, "audit.jsonl"), "utf8");
	expect(s.prune(NOW)).toEqual({ entries: 0, logs: 0, rotated: 0 });
	expect(readFileSync(join(s.dir, "audit.jsonl"), "utf8")).toBe(before);
	// A missing audit log is fine.
	expect(store().prune(NOW)).toEqual({ entries: 0, logs: 0, rotated: 0 });
});

test("a scheduled check that repeats the item's previous one is routine", () => {
	const s = store();
	const old = NOW - 10 * DAY;
	const warn = { tone: "warning" as const, text: "Update available: 1.0.0 → 1.1.0" };
	const entries = [check(old, "first", warn), check(old + 1, "repeat", warn), check(old + 2, "other-item", { ...warn, item: "brew:jq" }), check(old + 3, "failed", { tone: "danger", text: "Check failed: offline" }), check(old + 4, "failed-again", { tone: "danger", text: "Check failed: offline" }), check(old + 5, "back", warn)];
	writeFileSync(join(s.dir, "audit.jsonl"), entries.map((e) => JSON.stringify(e)).join("\n") + "\n");
	expect(s.prune(NOW).entries).toBe(2);
	expect(s.recentAudit().map((e) => e.job)).toEqual(["first", "other-item", "failed", "back"]);
});

test("Activity stays within ToolBelt's tree limits with a long history", () => {
	const s = store();
	const audit: AuditEntry[] = [];
	let at = Date.now() - 60 * DAY;
	for (let r = 0; audit.length < 6000; r++) {
		const run = `run-${r}`;
		const n = r % 10 === 0 ? 60 : r % 3;
		for (let i = 0; i < n; i++) audit.push({ ...check((at += 1000), `job-${r}-${i}`, { tone: "warning", text: `Update available: 1.0.${i} → 1.1.${i}` }), item: `brew:tool-${i}`, name: `tool-${i}`, run: n > 1 ? run : undefined });
		if (n > 1) audit.push({ at: (at += 1000), event: "run", text: `Scheduled check: Checked ${n} · no new updates`, tone: "success", by: "schedule", run, detail: { kind: "check", jobs: String(n) } });
		else audit.push({ at: (at += 1000), event: "changed", item: "brew:x", name: "x", text: "Setting intervalHours: 6 → 12", tone: "info", by: "you" });
	}
	const engine = { audit, jobs: [], store: s, runOf: () => null, nextCheck: () => undefined, active: () => [] } as never;
	const tree = activity(engine, "screen:activity", { instance: "person", filters: {} } as never, new Map() as never) as { children: { type: string; id?: string; rows?: unknown[]; text?: string }[] };
	// What the SDK sends: JSON, so undefined fields drop out.
	validateTree(JSON.parse(JSON.stringify(tree)));
	expect(JSON.stringify(tree).length).toBeLessThan(LIMITS.messageBytes / 2);
	const table = tree.children.find((c) => c.id === "audit")!;
	expect(table.rows!.length).toBeGreaterThan(50);
	expect(table.rows!.length).toBeLessThanOrEqual(ACTIVITY_ROWS);
	expect(tree.children.at(-1)).toMatchObject({ type: "text", text: expect.stringContaining("Search or filter to find older ones") });
});
