// Sandbox mode (TOOLBELT_SANDBOX=1): fake providers over a fake catalog, refused real commands,
// confined custom recipes and no network. Everything runs in a temporary data folder.
import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fakeHost } from "@toolbelt/sdk/testing";
import { run } from "../lib/exec";
import { CATALOG, canConfine, fakeSoftware, SANDBOX_NOTE, SANDBOX_TOOL, scratchDir, setSandboxRoot } from "../lib/sandbox";
import { Engine } from "../lib/engine";
import { Store } from "../lib/store";
import type { Item } from "../lib/types";
import { provider, providers, PROVIDERS } from "../providers";
import { customCandidate, recipeHash } from "../providers/custom";
import { createUpkeep } from "../plugin";

const root = mkdtempSync(join(tmpdir(), "upkeep-sandbox-"));
const saved = { sandbox: process.env.TOOLBELT_SANDBOX, step: process.env.UPKEEP_SANDBOX_STEP_MS, shell: process.env.SHELL };
beforeAll(() => {
	process.env.TOOLBELT_SANDBOX = "1";
	process.env.UPKEEP_SANDBOX_STEP_MS = "5";
	process.env.SHELL = "/usr/bin/true";
});
afterAll(() => {
	for (const [k, v] of [["TOOLBELT_SANDBOX", saved.sandbox], ["UPKEEP_SANDBOX_STEP_MS", saved.step], ["SHELL", saved.shell]] as const) {
		if (v === undefined) delete process.env[k];
		else process.env[k] = v;
	}
	rmSync(root, { recursive: true, force: true });
});
let cleanup: (() => void)[] = [];
afterEach(() => {
	for (const f of cleanup) f();
	cleanup = [];
});
const fresh = () => {
	const dir = mkdtempSync(join(root, "data-"));
	setSandboxRoot(dir);
	return dir;
};
const until = async (check: () => boolean, ms = 5000) => {
	const end = Date.now() + ms;
	while (!check()) {
		if (Date.now() > end) throw new Error("timed out");
		await Bun.sleep(10);
	}
};
const item = (id: string, over: Partial<Item> = {}): Item => {
	const [p, ...rest] = id.split(":");
	return { id, provider: p!, ref: rest.join(":"), name: rest.join(":"), kind: "package", identity: id, data: {}, addedAt: 0, policy: "notify", ...over, state: { outdated: false, failures: 0, nextAt: Date.now() + 86_400_000, ...over.state } };
};

test("sandbox mode uses only fake providers; normal mode the real ones", () => {
	expect(providers().map((p) => p.id)).toEqual(["brew", "sparkle", "node", "bun", "uv", "npm", "custom"]);
	expect(providers()).not.toBe(PROVIDERS);
	process.env.TOOLBELT_SANDBOX = "0";
	try {
		expect(providers()).toBe(PROVIDERS);
	} finally {
		process.env.TOOLBELT_SANDBOX = "1";
	}
});

test("real commands are refused without running anything", async () => {
	fresh();
	for (const argv of [["/opt/homebrew/bin/brew", "upgrade", "jq"], ["brew", "outdated"], ["mas", "outdated"], ["/usr/sbin/softwareupdate", "-l"], ["/usr/bin/curl", "https://example.com"], ["/bin/zsh", "-ilc", "echo $PATH"], ["/usr/bin/osascript", "-e", "beep"]]) {
		const r = await run(argv);
		expect(r).toMatchObject({ code: 126, out: "" });
		expect(r.err).toContain("Sandbox: Upkeep doesn't run real commands");
	}
});

test("fake providers discover, check, plan, update and roll back only the fake catalog", async () => {
	fresh();
	const brew = provider("brew")!;
	const found = await brew.discover(null as never);
	expect(found.map((c) => c.id)).toEqual(["brew:jq", "brew:ripgrep", "brew:wget", "brew:uv", "brew:cask:sketchpad"]);
	const jq = item("brew:jq", { data: { type: "formula", name: "jq" } });
	expect(await brew.check(jq, null as never)).toEqual({ installed: "1.7.0", latest: "1.7.1", outdated: true });
	expect((await brew.notes!(jq, "1.6", "1.7.1", null as never)).map((n) => n.version)).toEqual(["1.7.1", "1.7.0"]);
	const plan = await brew.plan(jq, "1.7.1", null as never);
	expect(plan.steps).toEqual([{ argv: [SANDBOX_TOOL, "install", "brew", "jq", "1.7.1"], label: "Sandbox: pretend brew upgrade jq", timeoutMs: 300_000 }]);
	const lines: string[] = [];
	expect(await run(plan.steps[0]!.argv, { onLine: (l) => lines.push(l.text) })).toMatchObject({ code: 0, cancelled: false });
	expect(lines.at(-1)).toBe("==> Sandbox: jq 1.7.1 installed");
	expect(fakeSoftware("brew", "jq")?.installed).toBe("1.7.1");
	expect(brew.rollback!(jq, "1.7.0")?.steps[0]?.argv).toEqual([SANDBOX_TOOL, "install", "brew", "jq", "1.7.0"]);
	expect(brew.rollback!(jq, "9.9.9")).toBeNull();
	expect(await run([SANDBOX_TOOL, "install", "brew", "jq", "9.9.9"])).toMatchObject({ code: 1 });
	// A Sparkle app only "opens its updater"; something not in the catalog is blocked.
	const sparkle = provider("sparkle")!;
	const notebook = item("sparkle:/Applications/Notebook.app", { kind: "app" });
	expect((await sparkle.plan(notebook, "5.2", null as never)).handoff).toContain("pretend");
	expect(await brew.check(item("brew:git"), null as never)).toEqual({ blocked: "Not in the sandbox's fake catalog" });
	// Cancelling a fake install stops it before it changes anything.
	const abort = new AbortController();
	process.env.UPKEEP_SANDBOX_STEP_MS = "200";
	const pending = run([SANDBOX_TOOL, "install", "npm", "typescript", "5.7.2"], { signal: abort.signal });
	abort.abort();
	expect(await pending).toMatchObject({ cancelled: true });
	process.env.UPKEEP_SANDBOX_STEP_MS = "5";
	expect(fakeSoftware("npm", "typescript")?.installed).toBe("5.6.3");
});

test("the engine never reaches the network", async () => {
	const dir = fresh();
	const engine = new Engine(new Store(dir), () => {});
	cleanup.push(() => engine.stop());
	await expect(engine.quietCtx().json("https://api.github.com/repos/jqlang/jq/releases")).rejects.toThrow("Sandbox: Upkeep doesn't reach the network");
	await expect(engine.quietCtx().text("https://example.com")).rejects.toThrow("Sandbox");
});

test.skipIf(!canConfine())("custom recipes run confined to the scratch folder: no network, no writes or programs elsewhere", async () => {
	fresh();
	const scratch = scratchDir();
	const outside = join(root, "outside");
	const r = await run(["/bin/zsh", "-c", `pwd; echo "$HOME"; echo 1.2.3 > version; cat version; /usr/bin/curl -sS -m 3 https://example.com >/dev/null 2>&1 && echo network || echo no-network; echo x > ${JSON.stringify(outside)} 2>/dev/null || echo no-write; /usr/sbin/softwareupdate -l >/dev/null 2>&1 || echo no-exec`]);
	expect(r.code).toBe(0);
	expect(r.out.split("\n")).toEqual([scratch, scratch, "1.2.3", "no-network", "no-write", "no-exec", ""]);
	expect(readFileSync(join(scratch, "version"), "utf8")).toBe("1.2.3\n");
	expect(existsSync(outside)).toBe(false);
});

test("the plugin scans, checks, updates and rolls back fakes, and says it's a sandbox", async () => {
	const dir = mkdtempSync(join(root, "plugin-"));
	const upkeep = createUpkeep(dir);
	const host = fakeHost(upkeep.definition);
	cleanup.push(() => (upkeep.engine.stop(), host.close()));
	await host.hello();
	await host.open("screen:discover");
	const { engine } = upkeep;
	await host.event("screen:discover", "scan");
	await until(() => engine.active().length === 0 && !!engine.discovered);
	expect(engine.discovered!.candidates.map((c) => c.id).sort()).toEqual(CATALOG.map((s) => (s.data.type === "cask" ? `brew:cask:${s.ref}` : `${s.provider}:${s.ref}`)).sort());
	expect(engine.discovered!.errors).toEqual({});
	await host.event("screen:discover", "monitor", { rowId: "brew:jq" });
	await until(() => engine.active().length === 0 && engine.item("brew:jq")?.state.latest === "1.7.1");
	await host.open("screen:monitored");
	await host.event("screen:monitored", "update", { rowId: "brew:jq" });
	await until(() => engine.active().length === 0 && engine.item("brew:jq")?.state.installed === "1.7.1");
	expect(engine.item("brew:jq")!.state.previous).toBe("1.7.0");
	expect(fakeSoftware("brew", "jq")?.installed).toBe("1.7.1");
	await host.event("screen:monitored", "rollback", { rowId: "brew:jq" });
	await until(() => engine.active().length === 0 && engine.item("brew:jq")?.state.installed === "1.7.0");
	expect(fakeSoftware("brew", "jq")?.installed).toBe("1.7.0");
	expect(engine.audit.map((e) => e.event)).toEqual(expect.arrayContaining(["scan", "added", "check", "update", "rollback"]));
	// The fake catalog and the recipes' scratch folder live in the data folder.
	expect(existsSync(join(dir, "sandbox/world.json"))).toBe(true);
	await Bun.sleep(300); // the coalesced redraw
	for (const s of ["screen:monitored", "screen:discover"]) expect((host.tree(s) as { summary?: string }).summary).toStartWith(SANDBOX_NOTE);
	await host.open("screen:activity");
	expect((host.tree("screen:activity") as { summary?: string }).summary).toStartWith(`${SANDBOX_NOTE} · `);
	expect(host.rejected).toEqual([]);
	expect(host.invalid).toEqual([]);
});

test.skipIf(!canConfine())("a reviewed custom recipe checks and updates in the scratch folder only", async () => {
	const dir = mkdtempSync(join(root, "recipe-"));
	const upkeep = createUpkeep(dir);
	const host = fakeHost(upkeep.definition);
	cleanup.push(() => (upkeep.engine.stop(), host.close()));
	await host.hello();
	writeFileSync(join(scratchDir(), "v"), "1.0.0");
	const c = customCandidate({ name: "Scratch tool", version: "cat v", latest: "echo 1.1.0", update: "echo 1.1.0 > v" });
	const { engine } = upkeep;
	const [it] = engine.add([c], {}, "you");
	it!.reviewed = recipeHash(it!.data);
	engine.enqueue("check", it!, "you");
	await until(() => engine.active().length === 0 && it!.state.latest === "1.1.0");
	expect(it!.state.installed).toBe("1.0.0");
	await host.event("screen:monitored", "update-own", { rowId: it!.id });
	await until(() => engine.active().length === 0 && it!.state.installed === "1.1.0");
	expect(readFileSync(join(scratchDir(), "v"), "utf8").trim()).toBe("1.1.0");
});

test("a tool installed twice: the row says which copy runs, and only the person can remove the spare one", async () => {
	const dir = fresh();
	const { definition, engine } = createUpkeep(dir);
	const host = fakeHost(definition);
	cleanup.push(() => (engine.stop(), host.close()));
	await host.hello();
	await host.event("screen:discover", "scan", {});
	await until(() => !!engine.discovered && !engine.active().length);
	const spare = "uv:~/.local/bin/uv";
	await host.event("screen:discover", "monitor-many", { rowIds: [spare, "brew:uv"] });
	await until(() => !engine.active().length && engine.items.every((i) => !!i.state.checkedAt));
	const shown = async (screen: string) => (await host.open(screen), JSON.stringify(host.tree(screen)));
	const updates = () => shown("screen:monitored");
	expect(await updates()).toContain("2 copies: this one runs");
	expect(await updates()).toContain("2 copies: another runs");
	expect(await updates()).toContain("Remove this copy: Homebrew's 0.13.17 takes over. Nothing can update this one");
	await host.event("screen:discover", "copies", {});
	expect(await shown("screen:discover")).toContain("An older copy runs");
	await host.event("screen:discover", "dialog-done", {});

	// Nothing starts without its dialog, or for an agent, whatever dialog the person has open.
	await host.event("screen:monitored", "remove-copy-now", {});
	expect(engine.active()).toEqual([]);
	await host.event("screen:monitored", "remove-copy", { rowId: spare });
	expect(await updates()).toContain("To the Trash");
	for (const name of ["remove-copy", "remove-copy-now"]) await host.event("screen:monitored", name, { rowId: spare }, { origin: "agent", instance: "agent:s1:monitored" }).catch(() => {});
	expect(engine.active()).toEqual([]);
	expect(engine.item(spare)).toBeDefined();

	await host.event("screen:monitored", "remove-copy-now", {});
	await until(() => !engine.active().length);
	expect(engine.items.map((i) => i.id)).toEqual(["brew:uv"]);
	expect(engine.audit.at(-1)).toMatchObject({ event: "removed", by: "you", tone: "success", text: "Moved ~/.local/bin/uv to the Trash. uv is now Homebrew's 0.13.17" });
	expect(engine.copies).toEqual([]);
	expect(fakeSoftware("brew", "uv")?.installed).toBe("0.13.17");
	expect(await updates()).not.toContain("copies:");
});
