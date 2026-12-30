// Upkeep under the SDK's fake host, which checks what ToolBelt checks: messages, results and
// every rendered action and form id against the declarations. Software comes from a fake
// provider whose "update" writes a file in a temporary folder, and custom recipes run commands on
// files there: nothing on this Mac is checked or updated.
import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PERSON, RESERVED_EVENTS, type Node } from "@toolbelt/sdk";
import { fakeHost } from "@toolbelt/sdk/testing";
import { createUpkeep } from "../plugin";
import type { Candidate, Item, Provider } from "../lib/types";
import { PROVIDERS } from "../providers";
import { customCandidate, recipeHash } from "../providers/custom";
import { ACTIONS, AUTO_UPDATES_CONFIRM, FORMS, LINE_ACTIONS, SAFE_LINE } from "../ui";
import { code, commandLine, PREVIEWED } from "../preview";

const root = mkdtempSync(join(tmpdir(), "upkeep-plugin-"));
const shell = process.env.SHELL;
const AGENT = "agent:s1:monitored";

/** A provider that knows only files in `root`: `<ref>.installed` and `<ref>.latest`. */
const fake: Provider = {
	id: "fake",
	label: "Fake provider",
	available: async () => true,
	discover: async () => [],
	check: async (item) => ({ installed: readFileSync(join(root, `${item.ref}.installed`), "utf8").trim(), latest: readFileSync(join(root, `${item.ref}.latest`), "utf8").trim() }),
	plan: async (item, target) => ({ steps: [{ argv: ["/bin/sh", "-c", `printf %s "$1" > "$2"`, "sh", target, join(root, `${item.ref}.installed`)], label: `fake install ${target}` }], warnings: [] }),
	recipe: () => ({ check: "fake check", update: "fake update" }),
};

beforeAll(() => {
	// Starting the plugin reads the login PATH: keep the person's shell startup files out of it.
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
	return { id: `fake:${ref}`, provider: "fake", ref, name: ref, kind: "package", identity: `fake:${ref}`, data: {}, addedAt: now, policy: "notify", ...over, state: { installed, latest, outdated: latest !== installed, checkedAt: now, nextAt: now + 86_400_000, failures: 0, ...over.state } };
}

/** A plugin with these items (and Discover candidates) in a fresh data folder, under the fake host. */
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
	return { ...upkeep, host, dir };
}

const find = (node: unknown, pred: (n: any) => boolean): any => {
	if (!node || typeof node !== "object") return undefined;
	if (pred(node)) return node;
	for (const v of Object.values(node)) {
		const hit = Array.isArray(v) ? v.map((c) => find(c, pred)).find(Boolean) : typeof v === "object" ? find(v, pred) : undefined;
		if (hit) return hit;
	}
	return undefined;
};
const table = (tree: Node | undefined, id: string) => find(tree, (n) => n.type === "table" && n.id === id);
const row = (tree: Node | undefined, id: string) => table(tree, "items")?.rows.find((r: any) => r.id === id);
const until = async (check: () => boolean, ms = 5000) => {
	const end = Date.now() + ms;
	while (!check()) {
		if (Date.now() > end) throw new Error("timed out");
		await Bun.sleep(10);
	}
};

test("declarations: every action and form, with honest effects; none is a built-in event", async () => {
	const { host } = await start();
	// The SDK also sends revertible actions as `revert: true`, for ToolBelt versions that read only that.
	const wire = Object.fromEntries(Object.entries(ACTIONS).map(([id, a]) => [id, a.revertible ? { ...a, revert: true } : a]));
	expect(host.declarations.actions).toEqual(wire);
	expect(host.declarations.forms).toEqual(FORMS);
	for (const id of Object.keys(ACTIONS)) expect(RESERVED_EVENTS as readonly string[]).not.toContain(id);
	const effect = (id: string) => ACTIONS[id].effect;
	for (const id of ["update", "update-app", "update-major", "update-auth", "update-own", "update-open", "update-many", "update-safe", "update-now", "rollback", "terminal"]) expect(effect(id)).toBe("external");
	for (const id of ["remove", "remove-many"]) expect(effect(id)).toBe("destructive");
	for (const id of ["review", "notes", "review-safe", "settings", "history", "log", "add-recipe", "run-dismiss"]) expect(effect(id)).toBe("view");
	// Labels that say "update" on a view say it opens; a batch says what it leaves out.
	for (const id of ["review", "review-safe"]) expect(ACTIONS[id].describe).toStartWith("Opens");
	expect(ACTIONS["update-many"].describe).toContain("the rest are left out");
	expect(ACTIONS["update-now"].describe).toContain("Open opens its own updater");
	// Only the person runs a recipe review or hands an update to their Terminal.
	for (const id of ["terminal", "review-recipe", "recipe-approve", "remove-copy", "remove-copy-now"]) expect(ACTIONS[id].agent).toBe(false);
	expect(FORMS).toEqual({ settings: { effect: "write" }, item: { effect: "write" }, recipe: { effect: "view" } });
});

test("every screen, dialog and run card renders with declared ids only, for the person and an agent", async () => {
	const up = fakeItem("minor", "1.0.0", "1.1.0");
	const major = fakeItem("major", "1.0.0", "2.0.0");
	const blocked = fakeItem("blocked", "1.0.0", "1.1.0", { state: { blocked: "Has local changes" } as Item["state"] });
	const done = fakeItem("done", "1.0.0", "1.0.0");
	const recipe = { ...customCandidate({ name: "Reviewed recipe", version: "echo 1", latest: "echo 1", update: "true" }), addedAt: now, policy: "notify" as const, state: { outdated: false, nextAt: now + 86_400_000, failures: 0 } };
	const reviewedRecipe = { ...recipe, reviewed: recipeHash(recipe.data) };
	const unreviewed = { ...customCandidate({ name: "Unreviewed recipe", version: "echo 1", latest: "echo 1", update: "true" }), addedAt: now, policy: "notify" as const, state: { outdated: false, nextAt: now + 86_400_000, failures: 0 } };
	const candidate: Candidate = { id: "fake:new", provider: "fake", ref: "new", name: "new", kind: "package", identity: "fake:new", data: {}, installed: "1" };
	const { host, engine } = await start([up, major, blocked, done, reviewedRecipe, unreviewed], [candidate, { ...candidate, id: up.id, ref: "minor", name: "minor" }]);
	const surfaces = ["screen:monitored", "screen:discover", "screen:activity", "screen:settings"];
	for (const s of surfaces) await host.open(s);
	for (const s of surfaces) await host.open(s, `agent:s1:${s.slice(7)}`);
	// Runs: one finished with a card, one running (an update whose fake install waits a moment).
	await host.event("screen:monitored", "check", { rowId: done.id });
	const slow = { ...fake, id: "fake", plan: async () => ({ steps: [{ argv: ["/bin/sleep", "0.3"] }], warnings: [] }) };
	PROVIDERS.splice(PROVIDERS.indexOf(fake), 1, slow);
	cleanup.push(() => PROVIDERS.splice(PROVIDERS.indexOf(slow), 1, fake));
	await host.event("screen:monitored", "update", { rowId: up.id });
	await host.idle();
	// Each dialog, in the person's instance and an agent's.
	for (const instance of [PERSON, AGENT]) {
		for (const [name, payload] of [["review", { rowId: major.id }], ["review-safe", {}], ["settings", { rowId: up.id }], ["history", { rowId: up.id }], ["log", { rowId: engine.jobs[0].id }]] as const) {
			const r = await host.event("screen:monitored", name, payload, { instance, origin: instance === PERSON ? "person" : "agent" });
			expect(r).toMatchObject({ handled: true });
			await until(() => !!(host.tree("screen:monitored", instance) as any)?.dialog);
			expect(host.rejected).toEqual([]);
			await host.event("screen:monitored", "dialog-close", { dialog: "x" }, { instance, origin: instance === PERSON ? "person" : "agent" });
		}
	}
	// The person's screens share one dialog: the recipe draft, then a recipe review.
	await host.event("screen:settings", "add-recipe");
	expect(host.tree("screen:settings")).toMatchObject({ dialog: { id: "recipe" } });
	await host.event("screen:monitored", "review-recipe", { rowId: unreviewed.id });
	expect(host.tree("screen:monitored")).toMatchObject({ dialog: { id: "recipe-review" } });
	await until(() => engine.jobs.every((j) => j.state !== "queued" && j.state !== "running"));
	await Bun.sleep(300); // the coalesced redraw
	expect(host.rejected).toEqual([]);
	expect(host.invalid).toEqual([]);
	for (const s of surfaces) expect(host.tree(s)).toBeDefined();
	expect(find(host.tree("screen:monitored"), (n) => n.type === "card" && n.title === "Update minor")).toBeDefined();
});

test("an update runs only as the action the row offers, and returns its run and job ids", async () => {
	const minor = fakeItem("minor", "1.0.0", "1.1.0");
	const blocked = fakeItem("blocked", "1.0.0", "1.1.0", { state: { blocked: "Has local changes" } as Item["state"] });
	const { host, engine } = await start([minor, blocked]);
	await host.open("screen:monitored");
	await host.open("screen:monitored", AGENT);
	expect(row(host.tree("screen:monitored", AGENT), minor.id).actions[0]).toBe("update");

	// Another update id carries another confirmation: refused, nothing starts.
	for (const name of ["update-major", "update-app", "update-auth", "update-own", "update-open"]) {
		const r = await host.event("screen:monitored", name, { rowId: minor.id }, { instance: AGENT, origin: "agent" });
		expect(r.handled).toBe(true);
		expect(r.error).toContain("now offers a different update (update");
	}
	const r = await host.event("screen:monitored", "update", { rowId: blocked.id }, { instance: AGENT, origin: "agent" });
	expect(r.error).toContain("has no update to start now");
	expect(engine.jobs).toEqual([]);
	// The person sees the error where they acted; an agent gets it in the result only.
	expect(r.toasts).toEqual([]);
	const mine = await host.event("screen:monitored", "update-major", { rowId: minor.id });
	expect(mine.toasts.map((t) => t.tone)).toEqual(["error"]);

	const ok = await host.event("screen:monitored", "update", { rowId: minor.id }, { instance: AGENT, origin: "agent" });
	expect(ok.error).toBeUndefined();
	const data = ok.data as { run: string; jobs: string[] };
	expect(data.run).toBe(engine.runs[0].id);
	expect(data.jobs).toEqual([engine.jobs[0].id]);
	expect(engine.jobs[0]).toMatchObject({ type: "update", by: "agent", itemId: minor.id });
	await until(() => engine.item(minor.id)!.state.installed === "1.1.0");
	expect(readFileSync(join(root, "minor.installed"), "utf8")).toBe("1.1.0");
	expect(engine.audit.at(-1)).toMatchObject({ event: "update", by: "agent" });
	// Busy now? Nothing more starts, and the row offers no update.
	expect(row(host.tree("screen:monitored"), minor.id).actions).not.toContain("update");
});

test("checks, batches and watching return what they started", async () => {
	const a = fakeItem("a", "1.0.0", "1.0.1");
	const b = fakeItem("b", "1.0.0", "2.0.0");
	const cand: Candidate = { id: "fake:c", provider: "fake", ref: "c", name: "c", kind: "package", identity: "fake:c", data: {}, installed: "1.0.0" };
	writeFileSync(join(root, "c.installed"), "1.0.0");
	writeFileSync(join(root, "c.latest"), "1.0.0");
	const { host, engine } = await start([a, b], [cand]);
	for (const s of ["screen:monitored", "screen:discover"]) await host.open(s, `agent:s1:${s.slice(7)}`);
	const as = (s: string) => ({ instance: `agent:s1:${s.slice(7)}`, origin: "agent" as const });

	const check = await host.event("screen:monitored", "check", { rowId: a.id }, as("screen:monitored"));
	const job = engine.jobs.at(-1)!;
	expect(check.data).toEqual({ run: job.run, job: job.id });
	const all = await host.event("screen:monitored", "check-many", { rowIds: [a.id, b.id] }, as("screen:monitored"));
	expect(all.data).toMatchObject({ run: expect.any(String), jobs: expect.any(Array) });
	await until(() => engine.active().length === 0);

	// A batch leaves out what needs individual review and says which.
	const many = await host.event("screen:monitored", "update-many", { rowIds: [a.id, b.id] }, as("screen:monitored"));
	expect(many.data).toMatchObject({ run: expect.any(String), notIncluded: [b.id] });
	expect((many.data as { jobs: string[] }).jobs).toHaveLength(1);
	expect(many.toasts[0].text).toContain("1 of the selected needs individual review");
	await until(() => engine.active().length === 0);

	const watch = await host.event("screen:discover", "monitor", { rowId: cand.id }, as("screen:discover"));
	// (Bun's asymmetric matchers write into what they match: compare copies.)
	expect(structuredClone(watch.data)).toMatchObject({ watching: [cand.id], run: expect.any(String) });
	expect(engine.getRun((watch.data as { run: string }).run)?.by).toBe("agent");
	await until(() => engine.active().length === 0);
	// Nothing started (Upkeep is stopping): said so, with no ids.
	expect(engine.prepareShutdown()).toEqual({ ready: true });
	const none = await host.event("screen:monitored", "check", { rowId: a.id }, as("screen:monitored"));
	expect(structuredClone(none.data)).toMatchObject({ run: null, reason: expect.stringContaining("Nothing started") });
});

test("a recipe an agent saves is never marked reviewed and doesn't run until the person reviews it", async () => {
	const { host, engine } = await start();
	const SETTINGS = "agent:s1:settings";
	await host.open("screen:settings");
	await host.open("screen:settings", SETTINGS);
	await host.open("screen:monitored");
	const as = { instance: SETTINGS, origin: "agent" as const, agent: "Claude Code" };
	const version = join(root, "recipe-version");
	writeFileSync(version, "1.0.0");
	await host.event("screen:settings", "add-recipe", {}, as);
	expect(host.tree("screen:settings", SETTINGS)).toMatchObject({ dialog: { id: "recipe", actions: [{ id: "recipe-save", label: "Add for review" }] } });
	// The draft is the agent's: the person's screen shows no dialog.
	expect((host.tree("screen:settings") as any).dialog).toBeUndefined();
	const fields = { name: "Agent recipe", version: `/bin/cat '${version}'`, latest: "/bin/echo 1.1.0", update: `/bin/echo 1.1.0 > '${version}'` };
	for (const [field, value] of Object.entries(fields)) expect(await host.event("screen:settings", "field", { form: "recipe", field, value }, as)).toMatchObject({ handled: true });
	const saved = await host.event("screen:settings", "recipe-save", { dialog: "recipe" }, as);
	expect(saved.data).toEqual({ item: "custom:agent-recipe", reviewed: false });
	const it = engine.item("custom:agent-recipe")!;
	expect(it.reviewed).toBeUndefined();
	expect(engine.jobs).toEqual([]); // not even checked
	expect(engine.audit.at(-1)?.by).toBe("agent");
	expect(engine.audit.at(-1)?.text).toContain("Added by Claude Code, not reviewed");
	await host.idle();
	await Bun.sleep(300);
	const r = row(host.tree("screen:monitored"), it.id);
	expect(r.actions).toEqual(["review-recipe", "notes", "settings", "history", "pin", "remove"]);
	expect(r.cells.status.text).toBe("Review its commands before they run");
	// Starting it anyway fails without running anything.
	const forced = await host.event("screen:monitored", "check", { rowId: it.id });
	expect(forced.data).toMatchObject({ job: expect.any(String) });
	await until(() => engine.active().length === 0);
	expect(it.state.error).toContain("Nobody has reviewed this recipe");
	expect(readFileSync(version, "utf8")).toBe("1.0.0");

	// An agent can't review it, even by sending the person's actions.
	expect(await host.event("screen:monitored", "review-recipe", { rowId: it.id }, { instance: AGENT, origin: "agent" })).toMatchObject({ handled: false });
	expect(await host.event("screen:monitored", "recipe-approve", { dialog: "recipe-review" }, { instance: AGENT, origin: "agent" })).toMatchObject({ handled: false });
	expect(it.reviewed).toBeUndefined();

	// The person reviews it: now it's checked.
	await host.event("screen:monitored", "review-recipe", { rowId: it.id });
	expect(host.tree("screen:monitored")).toMatchObject({ dialog: { id: "recipe-review", actions: [{ id: "recipe-approve" }] } });
	const approved = await host.event("screen:monitored", "recipe-approve", { dialog: "recipe-review" });
	expect(approved.data).toMatchObject({ job: expect.any(String) });
	expect(it.reviewed).toBe(recipeHash(it.data));
	await until(() => it.state.latest === "1.1.0");

	// The person's own save is their review.
	await host.event("screen:settings", "add-recipe");
	for (const [field, value] of Object.entries({ ...fields, name: "My recipe" })) await host.event("screen:settings", "field", { form: "recipe", field, value });
	expect((await host.event("screen:settings", "recipe-save", { dialog: "recipe" })).data).toEqual({ item: "custom:my-recipe", reviewed: true });
	expect(engine.item("custom:my-recipe")!.reviewed).toBe(recipeHash(engine.item("custom:my-recipe")!.data));
});

test("turning on automatic updates and stopping watching ask first", async () => {
	const item = fakeItem("watched", "1.0.0", "1.0.0");
	const { host, engine } = await start([item], [{ id: item.id, provider: "fake", ref: "watched", name: "watched", kind: "package", identity: item.identity, data: {}, installed: "1.0.0" }]);
	for (const s of ["screen:settings", "screen:discover", "screen:monitored"]) await host.open(s);
	const card = () => find(host.tree("screen:settings"), (n) => n.type === "card" && n.id === "auto");
	expect(card().actions).toEqual([{ id: "auto-updates-on", label: "Allow automatic updates", checked: false, confirm: AUTO_UPDATES_CONFIRM }]);
	// It's no longer a form field anyone could flip without the question.
	expect(find(host.tree("screen:settings"), (n) => n.id === "autoUpdates")).toBeUndefined();
	expect(await host.event("screen:settings", "field", { form: "settings", field: "autoUpdates", value: true })).toMatchObject({ handled: false });
	expect(engine.settings.autoUpdates).toBe(false);
	await host.event("screen:settings", "auto-updates-on", { rowId: "auto" }, { instance: PERSON, origin: "person" });
	expect(engine.settings.autoUpdates).toBe(true);
	expect(card().actions).toEqual([{ id: "auto-updates-off", label: "Allow automatic updates", checked: true }]);
	await host.event("screen:settings", "auto-updates-on", { rowId: "auto" });
	expect(engine.settings.autoUpdates).toBe(true); // turning on is idempotent, never a toggle
	await host.event("screen:settings", "auto-updates-off", { rowId: "auto" });
	expect(engine.settings.autoUpdates).toBe(false);

	const confirmOf = (tree: Node | undefined, id: string) => table(tree, id).actions.find((a: any) => a.id === "remove").confirm;
	expect(confirmOf(host.tree("screen:discover"), "candidates")).toContain("nothing is uninstalled");
	expect(confirmOf(host.tree("screen:monitored"), "items")).toContain("Nothing is uninstalled");
	expect(find(host.tree("screen:monitored"), (n) => n.id === "remove-many")?.confirm).toBeString();
});

test("dialogs belong to their instance, and a run's toast reaches the person unless they're watching it", async () => {
	const a = fakeItem("a", "1.0.0", "1.0.1");
	const { host, engine } = await start([a]);
	await host.open("screen:monitored", AGENT);
	await host.event("screen:monitored", "history", { rowId: a.id }, { instance: AGENT, origin: "agent" });
	expect(host.tree("screen:monitored", AGENT)).toMatchObject({ dialog: { id: "history" } });
	await host.open("screen:monitored");
	expect((host.tree("screen:monitored") as any).dialog).toBeUndefined();
	await host.event("screen:monitored", "settings", { rowId: a.id });
	expect(host.tree("screen:monitored")).toMatchObject({ dialog: { id: "settings" } });
	expect(host.tree("screen:monitored", AGENT)).toMatchObject({ dialog: { id: "history" } });
	// The agent's instance closing takes its dialog with it; the person's stays.
	await host.closeInstance("screen:monitored", AGENT);
	await host.open("screen:monitored", AGENT);
	expect((host.tree("screen:monitored", AGENT) as any).dialog).toBeUndefined();
	expect(host.tree("screen:monitored")).toMatchObject({ dialog: { id: "settings" } });
	await host.event("screen:monitored", "dialog-close", { dialog: "settings" });

	// Only the agent has the screen open: its finished check reaches the person as a toast.
	await host.closeInstance("screen:monitored");
	const toasts = () => host.messages.filter((m) => m.type === "toast");
	await host.event("screen:monitored", "check", { rowId: a.id }, { instance: AGENT, origin: "agent" });
	await until(() => toasts().length === 1);
	expect(structuredClone(toasts()[0])).toMatchObject({ text: expect.stringMatching(/^Agent: Check a: /), action: { id: "show-run" } });
	expect(toasts()[0]).not.toHaveProperty("event"); // sent after the event: the person's

	// The person watching the card: no toast. Dismissing it is theirs alone.
	await host.open("screen:monitored");
	await host.event("screen:monitored", "check", { rowId: a.id });
	await until(() => engine.active().length === 0);
	await Bun.sleep(50);
	expect(toasts()).toHaveLength(1);
	const run = engine.runs.at(-1)!;
	await host.event("screen:monitored", "run-dismiss", { rowId: run.id }, { instance: AGENT, origin: "agent" });
	await Bun.sleep(300);
	expect(find(host.tree("screen:monitored"), (n) => n.type === "card" && n.id === run.id)).toBeDefined();
	expect(find(host.tree("screen:monitored", AGENT), (n) => n.type === "card" && n.id === run.id)).toBeUndefined();
});

test("navigation comes only from events, to whoever sent them", async () => {
	const a = fakeItem("a", "1.0.0", "1.0.1");
	const { host, engine } = await start([a]);
	// From a screen the dialog opens where the person is; from a line the screen is shown first.
	await host.open("screen:monitored");
	expect((await host.event("screen:monitored", "review", { rowId: a.id })).navigations).toEqual([]);
	await host.event("screen:monitored", "dialog-close");
	const r = await host.line(SAFE_LINE, "review-safe");
	expect(r.navigations).toEqual([{ screen: "monitored" }]);
	await host.event("screen:monitored", "check", { rowId: a.id }, { instance: AGENT, origin: "agent" });
	await until(() => engine.active().length === 0);
	// The run's card is on the screen the agent used: Show goes there.
	const shown = await host.event("toast", "show-run", { run: engine.runs.at(-1)!.id });
	expect(shown.navigations).toEqual([{ screen: "monitored" }]);
	expect(host.messages.filter((m) => m.type === "navigate").every((m) => m.type === "navigate" && !!m.event)).toBe(true);
});

// ── lines: what the menu bar popover and paired devices show ─────────────

test("lines: what waits for the person, end of life, and one line for the ready updates", async () => {
	const blocked = fakeItem("repo", "1.0.0", "1.1.0", { state: { blocked: "Has local changes" } as Item["state"] });
	const password = fakeItem("tool", "1.0.0", "1.2.0", { state: { needsAuth: true } as Item["state"] });
	const past = fakeItem("old", "1.0.0", "1.0.0", { state: { eol: { past: true } } as Item["state"] });
	const near = fakeItem("aging", "2.0.0", "2.0.0", { state: { eol: { at: new Date(now + 30 * 86_400_000).toISOString().slice(0, 10), past: false } } as Item["state"] });
	const far = fakeItem("young", "3.0.0", "3.0.0", { state: { eol: { at: new Date(now + 400 * 86_400_000).toISOString().slice(0, 10), past: false } } as Item["state"] });
	const major = fakeItem("major", "1.0.0", "2.0.0");
	const safe = ["a", "b", "c", "d", "e", "f", "g"].map((n) => fakeItem(n, "1.0.0", "1.0.1"));
	const { host } = await start([blocked, password, past, near, far, major, fakeItem("done", "1.0.0", "1.0.0"), ...safe]);
	const review = { id: "review", label: "Review…", leaves: true };
	const facts = (installed: string, available?: string) => [{ label: "Installed", value: installed }, ...(available ? [{ label: "Available", value: available }] : []), { label: "Source", value: "Fake provider" }];
	expect(host.invalid).toEqual([]);
	expect(host.lines).toEqual([
		{ id: blocked.id, title: "repo is blocked", reason: "Has local changes", urgency: "waiting", detail: { facts: facts("1.0.0", "1.1.0") }, actions: [review, { id: "skip", label: "Skip this version" }] },
		{ id: password.id, title: "tool needs your password", reason: "Update available: 1.0.0 → 1.2.0", urgency: "waiting", detail: { facts: facts("1.0.0", "1.2.0") }, actions: [review, { id: "skip", label: "Skip this version" }] },
		{ id: past.id, title: "old is past its end of life", reason: "End of life: no more security fixes", urgency: "late", detail: { facts: facts("1.0.0") }, actions: [review] },
		{ id: near.id, title: "aging nears its end of life", reason: `End of life on ${near.state.eol!.at}`, urgency: "later", detail: { facts: facts("2.0.0") }, actions: [review] },
		{
			id: SAFE_LINE,
			title: "7 safe updates are ready",
			reason: "a, b, c, d +3",
			urgency: "later",
			detail: { facts: ["a", "b", "c", "d", "e", "f"].map((label) => ({ label, value: "1.0.0 → 1.0.1" })) },
			actions: [{ id: "review-safe", label: "Review…", leaves: true }],
		},
	]);
	// Every button is declared, none destructive, and none starts an update.
	for (const l of host.lines)
		for (const a of l.actions ?? []) {
			expect(LINE_ACTIONS.has(a.id)).toBe(true);
			expect(["view", "write"]).toContain(ACTIONS[a.id].effect);
		}
});

test("lines: nothing watched or nothing to do sends none; they follow the data", async () => {
	const a = fakeItem("a", "1.0.0", "1.0.0");
	const { host, engine } = await start([a]);
	expect(host.lines).toEqual([]);
	writeFileSync(join(root, "a.latest"), "1.0.1");
	await host.event("screen:monitored", "check", { rowId: a.id });
	await until(() => engine.active().length === 0);
	await until(() => host.lines.length === 1);
	expect(host.lines[0]).toMatchObject({ id: SAFE_LINE, title: "1 safe update is ready", reason: "a", detail: { facts: [{ label: "a", value: "1.0.0 → 1.0.1" }] } });
	// Updating it (from the screen) takes the line away while it runs and once it's done.
	await host.event("screen:monitored", "update", { rowId: a.id });
	await until(() => engine.active().length === 0);
	await until(() => host.lines.length === 0);
	expect(readFileSync(join(root, "a.installed"), "utf8")).toBe("1.0.1");
});

test("lines: Review… shows the Updates screen and opens the review dialog there; nothing runs", async () => {
	const blocked = fakeItem("repo", "1.0.0", "1.1.0", { state: { blocked: "Has local changes" } as Item["state"] });
	const safe = fakeItem("safe", "1.0.0", "1.0.1");
	const { host, engine, dialogs } = await start([blocked, safe]);
	await host.open("screen:monitored");
	await host.open("screen:activity");
	const r = await host.line(blocked.id, "review");
	expect(r.navigations).toEqual([{ screen: "monitored", select: blocked.id }]);
	expect(dialogs.get(PERSON)).toMatchObject({ surface: "screen:monitored", kind: "review", review: { itemId: blocked.id } });
	await until(() => find(host.tree("screen:monitored"), (n) => n.type === "page")?.dialog !== undefined);
	expect(find(host.tree("screen:activity"), (n) => n.type === "page")?.dialog).toBeUndefined();
	// The line stays until the data changes: the dialog is where the person finishes.
	expect(host.lines.map((l) => l.id)).toEqual([blocked.id, SAFE_LINE]);

	const bulk = await host.line(SAFE_LINE, "review-safe");
	expect(bulk.navigations).toEqual([{ screen: "monitored" }]);
	expect(dialogs.get(PERSON)).toEqual({ surface: "screen:monitored", kind: "bulk" });
	expect(JSON.stringify(find(host.tree("screen:monitored"), (n) => n.type === "page")?.dialog)).toContain("update-safe");
	expect(engine.runs).toHaveLength(0);
	expect(engine.jobs).toHaveLength(0);
	expect(readFileSync(join(root, "safe.installed"), "utf8")).toBe("1.0.0");
});

test("lines: only their own buttons are handled; an update never starts from a line", async () => {
	const safe = fakeItem("safe", "1.0.0", "1.0.1");
	const { host, engine } = await start([safe]);
	for (const [name, payload] of [["update", { rowId: safe.id }], ["update-safe", { rowId: SAFE_LINE }], ["update-many", { rowIds: [safe.id] }], ["check", { rowId: safe.id }], ["rollback", { rowId: safe.id }], ["remove", { rowId: safe.id }]] as const) {
		expect(LINE_ACTIONS.has(name)).toBe(false);
		expect((await host.event("lines", name, payload)).handled).toBe(false);
	}
	await expect(host.line(SAFE_LINE, "update-safe")).rejects.toThrow("no line");
	expect(engine.runs).toHaveLength(0);
	expect(engine.item(safe.id)).toBeDefined();
	expect(readFileSync(join(root, "safe.installed"), "utf8")).toBe("1.0.0");
});

test("lines: Skip this version skips in place, with a toast whose Undo takes it back", async () => {
	const blocked = fakeItem("repo", "1.0.0", "1.1.0", { state: { blocked: "Has local changes" } as Item["state"] });
	const other = fakeItem("other", "1.0.0", "2.0.0");
	const { host, engine, dialogs } = await start([blocked, other]);
	// A review dialog open for another item: the line's skip is the line's item, and the dialog stays.
	await host.open("screen:monitored");
	await host.event("screen:monitored", "review", { rowId: other.id });
	const r = await host.line(blocked.id, "skip");
	expect(r.navigations).toEqual([]);
	expect(engine.item(blocked.id)!.skip).toBe("1.1.0");
	expect(engine.item(other.id)!.skip).toBeUndefined();
	expect(dialogs.get(PERSON)).toMatchObject({ kind: "review", review: { itemId: other.id } });
	expect(r.records).toEqual([{ row: blocked.id, field: "Skipped version", from: "none", to: "1.1.0", revert: { skip: null, was: "1.1.0" } }]);
	expect(r.toasts).toHaveLength(1);
	expect(r.toasts[0]).toMatchObject({ text: "Skipped repo 1.1.0", action: { id: "unskip", label: "Undo", payload: { rowId: blocked.id, skip: null, was: "1.1.0" } } });
	expect(host.lines).toEqual([]);

	const undo = await host.event("toast", "unskip", r.toasts[0].action!.payload);
	expect(engine.item(blocked.id)!.skip).toBeUndefined();
	expect(undo.records).toEqual([{ row: blocked.id, field: "Skipped version", from: "1.1.0", to: "none", revert: { skip: "1.1.0", was: null } }]);
	expect(undo.toasts.map((t) => t.text)).toEqual(["repo 1.1.0 is offered again"]);
	expect(engine.audit.at(-1)).toMatchObject({ event: "changed", item: blocked.id, by: "you", text: "Offers version 1.1.0 again (undone)" });
	expect(host.lines.map((l) => l.id)).toEqual([blocked.id]);

	// Undo twice, after the skip changed, for an item that's gone, or from an agent: refused, nothing changes.
	expect(await host.event("toast", "unskip", r.toasts[0].action!.payload)).toMatchObject({ error: "“repo”'s Skipped version changed again since.", records: [] });
	await host.event("screen:monitored", "dialog-close");
	const again = await host.event("screen:monitored", "skip", { rowId: blocked.id });
	expect(again.toasts[0]).toMatchObject({ text: "Skipped repo 1.1.0", action: { id: "unskip" } });
	expect((await host.event("toast", "unskip", again.toasts[0].action!.payload, { instance: AGENT, origin: "agent" })).handled).toBe(false);
	expect((await host.event("toast", "unskip", { rowId: blocked.id, was: 3 })).handled).toBe(false);
	expect(engine.item(blocked.id)!.skip).toBe("1.1.0");
	// An agent's skip sends the person no toast.
	await host.event("toast", "unskip", again.toasts[0].action!.payload);
	expect((await host.event("screen:monitored", "skip", { rowId: blocked.id }, { instance: AGENT, origin: "agent" })).toasts).toEqual([]);
	engine.remove(blocked.id, "you");
	expect(await host.event("toast", "unskip", again.toasts[0].action!.payload)).toMatchObject({ error: "That item isn't watched any more", records: [] });
});

// ── approval previews: what an agent's update, rollback or cancel would do ─

/** Everything describing could change: the items, jobs, runs, history and the saved file. */
const state = (up: Awaited<ReturnType<typeof start>>) => JSON.stringify([up.engine.items, up.engine.jobs.map((j) => [j.id, j.state]), up.engine.runs.length, up.engine.audit.length, readFileSync(join(up.dir, "items.json"), "utf8")]);
/** Previews an agent's action, checking nothing was sent (the fake host) and nothing changed. */
async function preview(up: Awaited<ReturnType<typeof start>>, name: string, payload: unknown, instance = AGENT) {
	const before = state(up);
	const p = await up.host.preview("screen:monitored", name, payload, { instance });
	expect(state(up)).toBe(before);
	return p;
}

test("previews: declared on every update, rollback and cancel, and nothing else", () => {
	for (const [id, d] of Object.entries(ACTIONS)) expect([id, !!d.preview]).toEqual([id, PREVIEWED.has(id)]);
	for (const id of ["update", "update-app", "update-major", "update-auth", "update-own", "update-open", "update-many", "update-safe", "update-now", "rollback", "cancel", "run-cancel", "cancel-dialog-job"]) expect(PREVIEWED.has(id)).toBe(true);
});

test("previews: an update names the item, from → to, its exact commands, and marks the installed version", async () => {
	const minor = fakeItem("minor", "1.0.0", "1.1.0", { name: "Mini*tool" });
	const up = await start([minor]);
	await up.host.open("screen:monitored", AGENT);
	const p = await preview(up, "update", { rowId: minor.id });
	const plan = await fake.plan(minor, "1.1.0", {} as never);
	expect(p.text).toContain("Updates **Mini\\*tool** from `1.0.0` to `1.1.0` with Fake provider, as of the last check");
	expect(p.text).toContain(`- ${code(commandLine(plan.steps[0]))}`);
	expect(p.marks).toEqual([{ kind: "change", row: minor.id, column: "installed", from: "1.0.0", to: "1.1.0" }]);
	// Nothing ran: the fake install would have written the new version.
	expect(readFileSync(join(root, "minor.installed"), "utf8")).toBe("1.0.0");
	expect(up.engine.jobs).toEqual([]);
});

test("previews: when the latest check failed, the text says it's from the check before", async () => {
	const stale = fakeItem("stale", "1.0.0", "1.1.0", { state: { error: "HTTP 503", failures: 2 } as Item["state"] });
	const up = await start([stale]);
	await up.host.open("screen:monitored", AGENT);
	const p = await preview(up, "update", { rowId: stale.id });
	expect(p.text).toContain("as of the last check just now (the most recent check failed: HTTP 503)");
});

test("previews: an app that updates itself says Upkeep only opens its updater; a recipe shows its own command", async () => {
	const app: Item = { id: "sparkle:/Applications/Scratch.app", provider: "sparkle", ref: "/Applications/Scratch.app", name: "Scratch", kind: "app", identity: "app:scratch", data: { app: "/Applications/Scratch.app", feed: "https://example.invalid/appcast.xml" }, addedAt: now, policy: "notify", state: { installed: "1.0", latest: "1.1", outdated: true, checkedAt: now, nextAt: now + 86_400_000, failures: 0 } };
	const cand = customCandidate({ name: "Scratch tool", version: "echo 1", latest: "echo 2", update: "echo `date` > /dev/null" });
	const recipe: Item = { ...cand, addedAt: now, policy: "notify", reviewed: recipeHash(cand.data), state: { installed: "1", latest: "2", outdated: true, checkedAt: now, nextAt: now + 86_400_000, failures: 0 } };
	const up = await start([app, recipe]);
	await up.host.open("screen:monitored", AGENT);
	const opened = await preview(up, "update-open", { rowId: app.id });
	expect(opened.text).toContain("Doesn't install **Scratch** itself: it opens **Scratch**'s own updater, which offers `1.1`");
	expect(opened.text).toContain("- `/usr/bin/open /Applications/Scratch.app`");
	expect(opened.marks).toEqual([{ kind: "change", row: app.id, column: "installed", from: "1.0", to: "1.1", note: "if it's installed in Scratch's updater" }]);
	const own = await preview(up, "update-own", { rowId: recipe.id });
	expect(own.text).toContain("- ``/bin/zsh -c 'echo `date` > /dev/null'``");
	expect(own.text).toStartWith("Updates **Scratch tool** from `1` to `2` with its recipe's own command");
	expect(own.text).toContain("*Your own command, run in a shell exactly as you reviewed it. Upkeep can't vouch for it.*");
	expect(own.text).not.toContain("read it before you run it");
});

test("previews: several items list which update together, with their commands, and which are left out", async () => {
	const a = fakeItem("a", "1.0.0", "1.0.1");
	const b = fakeItem("b", "1.0.0", "1.2.0");
	const major = fakeItem("major", "1.0.0", "2.0.0");
	const current = fakeItem("current", "1.0.0", "1.0.0");
	const up = await start([a, b, major, current]);
	await up.host.open("screen:monitored", AGENT);
	const p = await preview(up, "update-many", { rowIds: [a.id, b.id, major.id, current.id, "fake:gone"] });
	expect(p.text).toStartWith("Of the 4 selected items, 2 items update together as one run, one job each, as of the last check:");
	expect(p.text).toContain("- **a** `1.0.0` → `1.0.1`: `/bin/sh -c");
	expect(p.text).toContain("- **major**: left out (major version); it needs its own Update");
	expect(p.text).toContain("- **current**: left out (no update to install)");
	expect(p.marks?.map((m) => m.row)).toEqual([a.id, b.id]);
	// Everything ready, from the toolbar: the text says it all; from its review dialog, the list is marked.
	const safe = await preview(up, "update-safe", {});
	expect(safe.text).toStartWith("Of the 3 updates known, 2 items update together");
	expect(safe.marks).toEqual([]);
	await up.host.event("screen:monitored", "review-safe", {}, { instance: AGENT, origin: "agent" });
	const fromDialog = await preview(up, "update-safe", {});
	const none = await preview(up, "update-many", { rowIds: [major.id] });
	expect(none.text).toStartWith("Of the 1 selected item, none can update together, so nothing would update.");
	expect(none.marks).toEqual([]);
	expect(fromDialog.marks).toEqual([{ kind: "change", list: "bulk-in", item: a.id, from: "1.0.0", to: "1.0.1" }, { kind: "change", list: "bulk-in", item: b.id, from: "1.0.0", to: "1.2.0" }]);
	expect(up.engine.jobs).toEqual([]);
});

test("previews: a long batch stays within the limit and says how many more", async () => {
	const items = Array.from({ length: 60 }, (_, i) => fakeItem(`pkg-with-a-long-name-${i}`, "1.0.0", "1.0.1"));
	const up = await start(items);
	await up.host.open("screen:monitored", AGENT);
	const p = await preview(up, "update-many", { rowIds: items.map((i) => i.id) });
	expect(p.text!.length).toBeLessThanOrEqual(2000);
	expect(p.text).toMatch(/- …and \d+ more/);
	expect(p.marks).toHaveLength(50);
});

test("previews: declined with a reason when Upkeep can't say what would run", async () => {
	const minor = fakeItem("minor", "1.0.0", "1.1.0");
	const unknown = fakeItem("unknown", "1.0.0", "1.0.0", { state: { outdated: true, latest: undefined } as unknown as Item["state"] });
	const cand = customCandidate({ name: "Unreviewed", version: "echo 1", latest: "echo 2", update: "true" });
	const unreviewed: Item = { ...cand, addedAt: now, policy: "notify", state: { installed: "1", latest: "2", outdated: true, checkedAt: now, nextAt: now + 86_400_000, failures: 0 } };
	const up = await start([minor, unknown, unreviewed]);
	await up.host.open("screen:monitored", AGENT);
	expect(await preview(up, "update", { rowId: "fake:gone" })).toEqual({ unavailable: "That item isn't watched any more." });
	expect((await preview(up, "update-major", { rowId: minor.id })).unavailable).toContain("now offers a different update (update)");
	expect((await preview(up, "update-own", { rowId: unreviewed.id })).unavailable).toContain("Nobody has reviewed this recipe's commands yet");
	expect((await preview(up, "rollback", { rowId: minor.id })).unavailable).toBe("Upkeep has nothing to roll minor back to.");
	expect((await preview(up, "update-now", {})).unavailable).toBe("The review dialog isn't open on this screen.");
	expect((await preview(up, "cancel", { rowId: "no-such-job" })).unavailable).toContain("already finished");
	// Actions without a preview: none.
	expect(await preview(up, "check", { rowId: minor.id })).toEqual({});
});

test("previews: a rollback shows the provider's commands; the review dialog's Update now describes its update", async () => {
	const node: Item = { id: "nvm:node", provider: "nvm", ref: "node", name: "Node.js", kind: "runtime", identity: "tool:node", data: {}, addedAt: now, policy: "notify", state: { installed: "24.1.0", latest: "24.1.0", previous: "22.3.0", outdated: false, checkedAt: now, nextAt: now + 86_400_000, failures: 0 } };
	const minor = fakeItem("minor", "1.0.0", "1.1.0");
	const up = await start([node, minor]);
	await up.host.open("screen:monitored", AGENT);
	const back = await preview(up, "rollback", { rowId: node.id });
	expect(back.text).toContain("Rolls **Node.js** back from `24.1.0` to `22.3.0`");
	expect(back.text).toContain("/bin/bash -c 'source \"$NVM_DIR/nvm.sh\" && nvm alias default \"$1\"' nvm-rollback v22.3.0`");
	expect(back.marks).toEqual([{ kind: "change", row: node.id, column: "installed", from: "24.1.0", to: "22.3.0" }]);
	await up.host.event("screen:monitored", "review", { rowId: minor.id }, { instance: AGENT, origin: "agent" });
	const now_ = await preview(up, "update-now", {});
	expect(now_.text).toContain("Updates **minor** from `1.0.0` to `1.1.0`");
	expect(now_.marks).toEqual([]);
});

test("previews: cancelling says what stops and what won't start, and stops nothing", async () => {
	const a = fakeItem("a", "1.0.0", "1.0.1");
	const b = fakeItem("b", "1.0.0", "1.0.1");
	const slow = { ...fake, id: "fake", serial: true, plan: async () => ({ steps: [{ argv: ["/bin/sleep", "1"] }], warnings: [] }) };
	PROVIDERS.splice(PROVIDERS.indexOf(fake), 1, slow);
	cleanup.push(() => PROVIDERS.splice(PROVIDERS.indexOf(slow), 1, fake));
	const up = await start([a, b]);
	await up.host.open("screen:monitored", AGENT);
	await up.host.event("screen:monitored", "update-many", { rowIds: [a.id, b.id] }, { instance: AGENT, origin: "agent" });
	await until(() => up.engine.jobs.some((j) => j.state === "running"));
	await Bun.sleep(400); // the coalesced redraw from starting, so the preview is the only message
	const run = up.engine.runs.at(-1)!;
	const p = await preview(up, "run-cancel", { rowId: run.id });
	expect(p.text).toStartWith(`Stops **${run.title}**:`);
	expect(p.text).toContain("running now; Upkeep stops `/bin/sleep 1` where it is. A half-run command can't be undone");
	expect(p.text).toContain("waiting, so it won't start; nothing of it has run");
	const waiting = up.engine.jobs.find((j) => j.state === "queued")!;
	expect((await preview(up, "cancel", { rowId: waiting.id })).marks).toEqual([{ kind: "remove", row: waiting.id, note: "leaves the queue" }]);
	expect(up.engine.jobs.filter((j) => j.state === "running" || j.state === "queued")).toHaveLength(2);
	up.engine.cancelRun(run.id);
	await until(() => up.engine.active().length === 0);
});
