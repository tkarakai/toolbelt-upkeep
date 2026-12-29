// Damage, cancellation and crashes: nothing the person chose is lost, and Upkeep knows what
// really happened. Temporary folders and custom recipes on scratch files only.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { validateTree } from "@toolbelt/sdk/validation";
import { Engine } from "../lib/engine";
import { groupAlive, run } from "../lib/exec";
import { Store } from "../lib/store";
import { customCandidate, recipeHash } from "../providers/custom";
import { monitored } from "../ui";

let dir: string;
let data: string;
let engines: Engine[];
const open = () => {
	const e = new Engine(new Store(data), () => {});
	engines.push(e);
	return e;
};
const until = async (check: () => boolean, ms = 10_000) => {
	const end = Date.now() + ms;
	while (!check()) {
		if (Date.now() > end) throw new Error("timed out");
		await Bun.sleep(20);
	}
};
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "upkeep-recovery-"));
	data = join(dir, "data");
	engines = [];
	writeFileSync(join(dir, "version"), "1.0.0\n");
});
afterEach(() => {
	for (const e of engines) e.stop();
	rmSync(dir, { recursive: true, force: true });
});

const recipe = (update: string) => customCandidate({ name: "Fake", version: `cat '${dir}/version'`, latest: "echo 1.1.0", update });
async function watched(update = "true") {
	const e = open();
	const c = recipe(update);
	const [it] = e.add([c], { reviewed: recipeHash(c.data), policy: "minor", pinned: false });
	await until(() => !!it.state.checkedAt && e.active().length === 0);
	return { e, it };
}
const file = (name: string) => join(data, name);
const damaged = () => readdirSync(data).filter((f) => f.includes(".damaged-"));

test("a damaged list or settings file is restored from its copy, kept, and reported", async () => {
	const { e } = await watched();
	e.setSettings({ intervalHours: 12 });
	e.stop();
	for (const [name, bad] of [["items.json", '[{"id":"custom:fa'], ["settings.json", "[]"]]) {
		writeFileSync(file(name!), bad!);
		const again = open();
		expect(again.items.map((i) => [i.name, i.policy])).toEqual([["Fake", "minor"]]);
		expect(again.settings.intervalHours).toBe(12);
		again.start("active");
		again.stop();
		expect(again.notices).toHaveLength(1);
		const tree = monitored(again, "screen:monitored", { search: "", filters: {}, instance: "person" } as unknown as Parameters<typeof monitored>[2], new Map());
		expect(() => validateTree(JSON.parse(JSON.stringify(tree)))).not.toThrow();
		expect(JSON.stringify(tree)).toContain("restored from its copy");
		expect(again.audit.at(-1)).toMatchObject({ event: "changed", tone: "warning" });
		expect(readFileSync(file(damaged().find((f) => f.startsWith(name!))!), "utf8")).toBe(bad!);
		expect(open().store.damage).toEqual([]); // repaired
	}
});

test("without a usable copy the damaged file is still never overwritten", async () => {
	const { e } = await watched();
	e.stop();
	writeFileSync(file("items.json"), "{}");
	writeFileSync(file("items.json.bak"), "");
	const again = open();
	expect(again.items).toEqual([]);
	again.setSettings({ intervalHours: 1 }); // saves items, before any start
	expect(damaged().map((f) => readFileSync(file(f), "utf8")).sort()).toEqual(["", "{}"]);
});

test("a missing list comes back from its copy; a fresh install reports nothing", async () => {
	expect(open().store.damage).toEqual([]);
	const { e } = await watched();
	e.stop();
	rmSync(file("items.json"));
	expect(open().items).toHaveLength(1);
});

test("a staged probe repairs and reports nothing", async () => {
	const { e } = await watched();
	e.stop();
	writeFileSync(file("items.json"), "x");
	const probe = open();
	probe.start("probe");
	expect(probe.items).toHaveLength(1);
	expect(readFileSync(file("items.json"), "utf8")).toBe("x");
	expect(damaged()).toEqual([]);
});

test("cancelling stops what the command started, and returns only when it's gone", async () => {
	const late = join(dir, "late");
	const ac = new AbortController();
	let pid = 0;
	setTimeout(() => ac.abort(), 300);
	const r = await run(["/bin/sh", "-c", `(sleep 2; touch '${late}') >/dev/null 2>&1 & (sleep 2; touch '${late}') & wait`], { signal: ac.signal, onStart: (p) => (pid = p) });
	expect(r.cancelled).toBe(true);
	expect(groupAlive(pid)).toBe(false);
	await Bun.sleep(2300);
	expect(existsSync(late)).toBe(false);
});

test("a part that ignores the polite signal is stopped too, before the job ends", async () => {
	let pid = 0;
	const r = await run(["/bin/sh", "-c", `(trap '' TERM; while :; do sleep 0.1; done) >/dev/null 2>&1 & wait`], { timeoutMs: 200, onStart: (p) => (pid = p) });
	expect(r.timedOut).toBe(true);
	expect(groupAlive(pid)).toBe(false);
}, 15_000);

test("an update cancelled after it changed something is looked at again", async () => {
	const { e, it } = await watched(`echo 1.1.0 > '${dir}/version'; sleep 10`);
	const job = e.enqueue("update", it, "you")!;
	await until(() => readFileSync(join(dir, "version"), "utf8").trim() === "1.1.0");
	e.cancel(job.id);
	await until(() => job.state === "cancelled" && e.active().length === 0);
	expect(it.state).toMatchObject({ installed: "1.1.0", outdated: false });
	expect(e.store.running()).toEqual([]);
});

test("no command runs when it can't be noted on disk first", async () => {
	const { e, it } = await watched(`echo 1.1.0 > '${dir}/version'`);
	e.store.saveRunning = () => {
		throw new Error("disk full");
	};
	const job = e.enqueue("update", it, "you")!;
	await until(() => job.state === "failed");
	expect(job.result).toContain("disk full");
	expect(readFileSync(join(dir, "version"), "utf8").trim()).toBe("1.0.0");
});

/** Start the update in another process and kill that process (not the update) partway. */
async function crash(update: string): Promise<number> {
	const { e } = await watched(update);
	e.stop();
	const script = join(dir, "crash.ts");
	writeFileSync(script, `import { Engine } from ${JSON.stringify(join(import.meta.dir, "../lib/engine.ts"))}; import { Store } from ${JSON.stringify(join(import.meta.dir, "../lib/store.ts"))};
const e = new Engine(new Store(${JSON.stringify(data)}), () => {}); e.enqueue("update", e.items[0], "you"); setInterval(() => {}, 1000);`);
	const p = Bun.spawn([process.execPath, script], { stdout: "ignore", stderr: "ignore" });
	const store = new Store(data);
	await until(() => !!store.running()[0]?.pid);
	p.kill("SIGKILL");
	await p.exited;
	return store.running()[0]!.pid!;
}

test("after a crash, an update that went on is waited for and reported, not run again", async () => {
	await crash(`echo run >> '${dir}/runs'; sleep 2; echo 1.1.0 > '${dir}/version'`);
	const e = open();
	e.start("active");
	expect(e.active()).toHaveLength(1);
	expect(e.prepareShutdown().ready).toBe(false);
	await until(() => e.active().length === 0);
	expect(e.items[0].state).toMatchObject({ installed: "1.1.0", outdated: false, previous: "1.0.0" });
	expect(e.audit.find((a) => a.event === "update")).toMatchObject({ tone: "success", text: "Upkeep stopped during an update (1.0.0 → 1.1.0), but it finished: it's at 1.1.0" });
	expect(readFileSync(join(dir, "runs"), "utf8")).toBe("run\n");
	expect(e.store.running()).toEqual([]);
}, 20_000);

test("after a crash that took the update with it, it says so and starts nothing", async () => {
	const pid = await crash(`echo run >> '${dir}/runs'; sleep 20`);
	await until(() => existsSync(join(dir, "runs")));
	process.kill(-pid, "SIGKILL");
	const e = open();
	e.settings = { ...e.settings, autoUpdates: true, acOnly: false };
	e.start("active");
	await until(() => e.active().length === 0);
	expect(e.audit.find((a) => a.event === "update")).toMatchObject({ tone: "warning", text: "Upkeep stopped during an update (1.0.0 → 1.1.0). It's still at 1.0.0: start it again" });
	expect(readFileSync(join(dir, "runs"), "utf8")).toBe("run\n");
	expect(e.updates()).toHaveLength(1);
}, 20_000);
