// Per-record history under the SDK's fake host: the records each change to Upkeep's own settings
// reports, reverting them (and the refusals), what snapshots leave out, and that nothing that
// reaches software is recorded or revertible. Software comes from a fake provider over files in
// a temporary folder: nothing on this Mac is checked or updated.
import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RecordChange } from "@toolbelt/sdk";
import { fakeHost } from "@toolbelt/sdk/testing";
import { createUpkeep, HISTORY } from "../plugin";
import { Store } from "../lib/store";
import type { Candidate, Item, Provider } from "../lib/types";
import { PROVIDERS } from "../providers";
import { ACTIONS } from "../ui";

const root = mkdtempSync(join(tmpdir(), "upkeep-records-"));
const shell = process.env.SHELL;

const fake: Provider = {
	id: "fake",
	label: "Fake provider",
	available: async () => true,
	discover: async () => [],
	check: async (item) => ({ installed: readFileSync(join(root, `${item.ref}.installed`), "utf8").trim(), latest: readFileSync(join(root, `${item.ref}.latest`), "utf8").trim() }),
	plan: async (item, target) => ({ steps: [{ argv: ["/bin/sh", "-c", `printf %s "$1" > "$2"`, "sh", target, join(root, `${item.ref}.installed`)] }], warnings: [] }),
	recipe: () => ({ check: "fake check", update: "fake update" }),
	channels: () => [
		{ value: "", label: "Stable" },
		{ value: "beta", label: "Beta" },
	],
};

beforeAll(() => {
	process.env.SHELL = "/usr/bin/true";
	PROVIDERS.push(fake);
});
afterAll(() => {
	process.env.SHELL = shell;
	PROVIDERS.splice(PROVIDERS.indexOf(fake), 1);
	rmSync(root, { recursive: true, force: true });
});
let cleanup: (() => void)[] = [];
afterEach(() => {
	for (const f of cleanup) f();
	cleanup = [];
});

const now = Date.now();
function fakeItem(ref: string, installed: string, latest: string, over: Partial<Item> = {}): Item {
	writeFileSync(join(root, `${ref}.installed`), installed);
	writeFileSync(join(root, `${ref}.latest`), latest);
	return { id: `fake:${ref}`, provider: "fake", ref, name: ref, kind: "package", identity: `fake:${ref}`, data: {}, addedAt: now, policy: "notify", ...over, state: { installed, latest, outdated: latest !== installed, checkedAt: now, nextAt: now + 86_400_000, failures: 0 } };
}
const candidate = (ref: string): Candidate => {
	writeFileSync(join(root, `${ref}.installed`), "1.0.0");
	writeFileSync(join(root, `${ref}.latest`), "1.0.0");
	return { id: `fake:${ref}`, provider: "fake", ref, name: ref, kind: "package", identity: `fake:${ref}`, data: {}, installed: "1.0.0" };
};

async function start(items: Item[] = [], candidates: Candidate[] = []) {
	const dir = mkdtempSync(join(root, "data-"));
	writeFileSync(join(dir, "items.json"), JSON.stringify(items));
	if (candidates.length) writeFileSync(join(dir, "discovered.json"), JSON.stringify({ at: now, candidates, errors: {} }));
	const upkeep = createUpkeep(dir);
	const host = fakeHost(upkeep.definition);
	cleanup.push(() => {
		upkeep.engine.stop();
		host.close();
	});
	await host.hello();
	for (const s of ["screen:monitored", "screen:discover", "screen:settings"]) await host.open(s);
	/** Reverts a record as the host does: with the action that reported it. */
	const revert = (record: RecordChange, name: string) => host.revert({ ...record, name, revert: record.revert } as never);
	return { ...upkeep, host, dir, revert };
}
const idle = async (engine: ReturnType<typeof createUpkeep>["engine"]) => {
	const end = Date.now() + 5000;
	while (engine.jobs.some((j) => j.state === "queued" || j.state === "running")) {
		if (Date.now() > end) throw new Error("timed out");
		await Bun.sleep(10);
	}
};

test("declarations: snapshots leave out the scan cache and the sandbox; only settings changes are revertible", async () => {
	const { host } = await start();
	expect(host.history).toEqual({ exclude: ["cache", "sandbox"] });
	expect(host.history).toEqual(HISTORY);
	const revertible = Object.keys(ACTIONS).filter((id) => host.revertible(id)).sort();
	expect(revertible).toEqual(["auto-updates-on", "monitor", "monitor-many", "monitor-new", "pin", "recipe-save", "remove", "remove-many", "skip", "unpin", "unskip"]);
	// Nothing that runs commands or reaches software: ToolBelt never reverts those either.
	for (const id of revertible) expect(ACTIONS[id].effect).not.toBe("external");
	for (const id of ["auto-updates-off", "recipe-approve", "check", "check-all", "scan"]) expect(host.revertible(id)).toBe(false);
});

test("the Settings screen's fields are left to ToolBelt's own records", async () => {
	const { host, engine } = await start();
	for (const [field, value] of [["intervalHours", "3"], ["useGh", false], ["folders", "~/src"], ["acOnly", false], ["window", "night"]] as const) {
		const r = await host.event("screen:settings", "field", { form: "settings", field, value });
		expect(r).toMatchObject({ handled: true });
		expect(r.records).toEqual([]);
	}
	expect(engine.settings).toMatchObject({ intervalHours: 3, useGh: false, folders: "~/src", acOnly: false, window: "night" });
});

test("item dialog edits are recorded by item, as the dialog shows them, and aren't revertible", async () => {
	const it = fakeItem("tool", "1.0.0", "1.0.0");
	const { host } = await start([it]);
	await host.event("screen:monitored", "settings", { rowId: it.id });
	const edit = (field: string, value: unknown) => host.event("screen:monitored", "field", { form: "item", field, value });
	expect((await edit("policy", "minor")).records).toEqual([{ row: it.id, field: "When there's an update", from: "Notify only", to: "Auto: minor + patches" }]);
	expect((await edit("channel", "beta")).records).toEqual([{ row: it.id, field: "Channel", from: "Stable", to: "Beta" }]);
	expect((await edit("interval", "168")).records).toEqual([{ row: it.id, field: "Check every", from: "Default (6 h)", to: "week" }]);
	expect((await edit("pinned", true)).records).toEqual([{ row: it.id, field: "Pinned", from: "off", to: "on" }]);
	// The same value again changes nothing: no record.
	expect((await edit("policy", "minor")).records).toEqual([]);
});

test("skip: recorded, reverted, and refused once the skip changed again or the item is gone", async () => {
	const it = fakeItem("tool", "1.0.0", "1.1.0");
	const { host, engine, revert } = await start([it]);
	const r = await host.event("screen:monitored", "skip", { rowId: it.id });
	expect(r.records).toEqual([{ row: it.id, field: "Skipped version", from: "none", to: "1.1.0", revert: { skip: null, was: "1.1.0" } }]);
	const back = await revert(r.records[0], "skip");
	expect(back).toMatchObject({ handled: true });
	expect(back.error).toBeUndefined();
	expect(engine.item(it.id)!.skip).toBeUndefined();
	// The revert is a change of its own, recorded the other way round, and can be reverted too.
	expect(back.records).toEqual([{ row: it.id, field: "Skipped version", from: "1.1.0", to: "none", revert: { skip: "1.1.0", was: null } }]);
	expect(engine.audit.at(-1)).toMatchObject({ event: "changed", item: it.id, by: "you", text: "Offers version 1.1.0 again (reverted)" });

	// Skipped again, then a newer version skipped over it: the first record moved on.
	await host.event("screen:monitored", "skip", { rowId: it.id });
	engine.item(it.id)!.state.latest = "1.2.0";
	await host.event("screen:monitored", "skip", { rowId: it.id });
	const refused = await revert(r.records[0], "skip");
	expect(refused).toMatchObject({ handled: false, error: "“tool”'s Skipped version changed again since." });
	expect(refused.records).toEqual([]);
	expect(engine.item(it.id)!.skip).toBe("1.2.0");

	engine.remove(it.id);
	expect(await revert(r.records[0], "skip")).toMatchObject({ handled: false, error: "fake:tool isn't watched any more." });
});

test("pin and unpin: recorded, reverted, refused when Pinned changed since", async () => {
	const it = fakeItem("tool", "1.0.0", "1.1.0");
	const { host, engine, revert } = await start([it]);
	const pin = await host.event("screen:monitored", "pin", { rowId: it.id });
	expect(pin.records).toEqual([{ row: it.id, field: "Pinned", from: "off", to: "on", revert: { pinned: false, was: true } }]);
	// Pinning a pinned item changes nothing: no record.
	expect((await host.event("screen:monitored", "pin", { rowId: it.id })).records).toEqual([]);
	const back = await revert(pin.records[0], "pin");
	expect(back.error).toBeUndefined();
	expect(engine.item(it.id)!.pinned).toBe(false);
	expect(back.records).toEqual([{ row: it.id, field: "Pinned", from: "on", to: "off", revert: { pinned: true, was: false } }]);
	// Already unpinned since: the pin's record moved on.
	expect(await revert(pin.records[0], "pin")).toMatchObject({ handled: false, error: "“tool”'s Pinned changed again since." });
	const unpin = await host.event("screen:monitored", "pin", { rowId: it.id }).then(() => host.event("screen:monitored", "unpin", { rowId: it.id }));
	expect(unpin.records).toEqual([{ row: it.id, field: "Pinned", from: "on", to: "off", revert: { pinned: true, was: false } }]);
	expect((await revert(unpin.records[0], "unpin")).error).toBeUndefined();
	expect(engine.item(it.id)!.pinned).toBe(true);
});

test("automatic updates: turning them on can be reverted to off; turning them off, or a revert's record, can't turn them on", async () => {
	const { host, engine, revert } = await start();
	const on = await host.event("screen:settings", "auto-updates-on");
	expect(on.records).toEqual([{ row: "settings", rowTitle: "Upkeep settings", field: "Allow automatic updates", from: "off", to: "on", revert: { autoUpdates: false } }]);
	const back = await revert(on.records[0], "auto-updates-on");
	expect(back.error).toBeUndefined();
	expect(engine.settings.autoUpdates).toBe(false);
	// Turning them on asks first, from Settings: the revert's record carries nothing to revert.
	expect(back.records).toEqual([{ row: "settings", rowTitle: "Upkeep settings", field: "Allow automatic updates", from: "on", to: "off" }]);
	expect(await revert(on.records[0], "auto-updates-on")).toMatchObject({ handled: false, error: "Automatic updates are already off." });

	await host.event("screen:settings", "auto-updates-on");
	const off = await host.event("screen:settings", "auto-updates-off");
	expect(off.records).toEqual([{ row: "settings", rowTitle: "Upkeep settings", field: "Allow automatic updates", from: "on", to: "off" }]);
	expect((await host.event("screen:settings", "auto-updates-off")).records).toEqual([]);
});

test("watching: reverting stops watching, unless its settings changed since; stopping is reverted with the settings it had", async () => {
	const a = candidate("a");
	const b = candidate("b");
	const { host, engine, revert } = await start([], [a, b]);
	const watch = await host.event("screen:discover", "monitor-many", { rowIds: [a.id, b.id] });
	expect(watch.records).toEqual([
		{ row: a.id, kind: "add", to: "a (Fake provider)", revert: { unwatch: { policy: "notify" } } },
		{ row: b.id, kind: "add", to: "b (Fake provider)", revert: { unwatch: { policy: "notify" } } },
	]);
	await idle(engine);
	// b's settings changed since it was added: reverting that would forget them.
	await host.event("screen:monitored", "pin", { rowId: b.id });
	expect(await revert(watch.records[1], "monitor-many")).toMatchObject({ handled: false, error: "“b”'s settings changed since Upkeep started watching it: use Stop watching instead." });
	expect(engine.item(b.id)).toBeDefined();
	const unwatch = await revert(watch.records[0], "monitor-many");
	expect(unwatch.error).toBeUndefined();
	expect(engine.item(a.id)).toBeUndefined();
	expect(unwatch.records).toMatchObject([{ row: a.id, kind: "remove", from: "a (Fake provider)" }]);
	expect(await revert(watch.records[0], "monitor-many")).toMatchObject({ handled: false, error: "fake:a isn't watched any more." });

	// Stop watching b, pinned and with its own policy: reverting watches it again with both.
	engine.update(b.id, { policy: "patch" }, "Policy");
	const stop = await host.event("screen:monitored", "remove", { rowId: b.id });
	expect(stop.records).toEqual([{ row: b.id, kind: "remove", from: "b (Fake provider)", revert: { watch: { ...b, installed: "1.0.0" }, settings: { policy: "patch", pinned: true } } }]);
	expect(engine.item(b.id)).toBeUndefined();
	const again = await revert(stop.records[0], "remove");
	expect(again.error).toBeUndefined();
	expect(engine.item(b.id)).toMatchObject({ id: b.id, name: "b", policy: "patch", pinned: true, state: { installed: "1.0.0" } });
	expect(again.records).toEqual([{ row: b.id, kind: "add", to: "b (Fake provider)", revert: { unwatch: { policy: "patch", pinned: true } } }]);
	expect(await revert(stop.records[0], "remove")).toMatchObject({ handled: false, error: "“b” is watched again already." });
	await idle(engine);

	// Several at once: one record each.
	const many = await host.event("screen:monitored", "remove-many", { rowIds: [b.id, "fake:nothing"] });
	expect(many.records.map((r) => [r.row, r.kind])).toEqual([[b.id, "remove"]]);
});

test("a recipe: adding it can be reverted; reviewing its commands is recorded, not revertible", async () => {
	const { host, engine, revert } = await start();
	await host.event("screen:settings", "add-recipe");
	for (const [field, value] of Object.entries({ name: "My tool", version: "/bin/echo 1.0.0", latest: "/bin/echo 1.0.0", update: "/usr/bin/true" })) {
		// The draft's fields are a dialog's draft (a `view` form): nothing to record.
		expect((await host.event("screen:settings", "field", { form: "recipe", field, value })).records).toEqual([]);
	}
	const save = await host.event("screen:settings", "recipe-save");
	const id = (save.data as { item: string }).item;
	expect(save.records).toMatchObject([{ row: id, kind: "add", to: "My tool (Custom recipes)" }]);
	await idle(engine);
	expect((await revert(save.records[0], "recipe-save")).error).toBeUndefined();
	expect(engine.item(id)).toBeUndefined();

	// An agent's recipe, then the person's review.
	const agent = "agent:s1:settings";
	await host.open("screen:settings", agent);
	await host.event("screen:settings", "add-recipe", undefined, { instance: agent, origin: "agent" });
	for (const [field, value] of Object.entries({ name: "Agent tool", version: "/bin/echo 1.0.0", latest: "/bin/echo 1.0.0", update: "/usr/bin/true" })) await host.event("screen:settings", "field", { form: "recipe", field, value }, { instance: agent, origin: "agent" });
	const added = await host.event("screen:settings", "recipe-save", undefined, { instance: agent, origin: "agent" });
	const agentId = (added.data as { item: string }).item;
	await host.event("screen:settings", "review-recipe", { rowId: agentId });
	const approve = await host.event("screen:settings", "recipe-approve");
	expect(approve.records).toEqual([{ row: agentId, field: "Commands", from: "not reviewed", to: "reviewed" }]);
	await idle(engine);
});

test("checks, updates and rollbacks report no records: reverting can't undo what they did to software", async () => {
	const it = fakeItem("tool", "1.0.0", "1.1.0");
	const { host, engine } = await start([it]);
	expect((await host.event("screen:monitored", "check", { rowId: it.id })).records).toEqual([]);
	await idle(engine);
	expect((await host.event("screen:monitored", "update", { rowId: it.id })).records).toEqual([]);
	await idle(engine);
	expect(engine.item(it.id)!.state.installed).toBe("1.1.0");
	expect((await host.event("screen:monitored", "rollback", { rowId: it.id })).records).toEqual([]);
	await idle(engine);
	expect((await host.event("screen:monitored", "check-all")).records).toEqual([]);
	await idle(engine);
});

test("the Settings screen says a restore brings back settings, not software", async () => {
	const { host } = await start();
	expect(JSON.stringify(host.tree("screen:settings"))).toContain("never the software: apps, tools and packages stay at the versions installed now");
});

test("the last scan lives in cache/, which snapshots leave out; an earlier version's file is read until the next scan", () => {
	const dir = mkdtempSync(join(root, "store-"));
	const legacy = { at: 1, candidates: [], errors: {} };
	writeFileSync(join(dir, "discovered.json"), JSON.stringify(legacy));
	const store = new Store(dir);
	expect(store.discovered()).toEqual(legacy);
	store.saveDiscovered({ at: 2, candidates: [], errors: {} });
	expect(existsSync(join(dir, "discovered.json"))).toBe(false);
	expect(JSON.parse(readFileSync(join(dir, "cache", "discovered.json"), "utf8"))).toEqual({ at: 2, candidates: [], errors: {} });
	expect(new Store(dir).discovered()).toMatchObject({ at: 2 });
	expect(HISTORY.exclude).toContain("cache");
});
