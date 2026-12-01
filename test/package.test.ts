import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve, join } from "node:path";
import { createHash } from "node:crypto";
import { parsePackageManifest } from "@toolbelt/sdk/package";
import { validateMessage } from "@toolbelt/sdk/validation";
import { PROTOCOL_VERSION } from "@toolbelt/sdk/protocol";
import { customCandidate } from "../providers/custom";

const root = mkdtempSync(join(tmpdir(), "upkeep-package-"));
const unpacked = join(root, "package");
const data = join(root, "data");
let child: ReturnType<typeof Bun.spawn> | undefined;
let messages: any[] = [];
/** The person's trees by surface; agent instances' trees by `surface|instance`. */
let trees = new Map<string, any>();
let agentTrees = new Map<string, any>();
const PERSON = "person";
const env = { HOME: root, TMPDIR: root, PATH: "/usr/bin:/bin:/usr/sbin:/sbin", SHELL: "/usr/bin/true", TOOLBELT_PLUGIN: "upkeep", TOOLBELT_DATA_DIR: data, TOOLBELT_PACKAGE_ROOT: unpacked, TOOLBELT_PLUGIN_VERSION: "0.0.1" };

async function until(check: () => boolean, ms = 5000) {
 const end = Date.now() + ms;
 while (!check()) {
  if (Date.now() > end) throw new Error("Timed out waiting for package; messages: " + JSON.stringify(messages).slice(-1500));
  await Bun.sleep(10);
 }
}
const send = (message: unknown) => { if (!child || typeof child.stdin === "number" || !child.stdin) throw new Error("not running"); child.stdin.write(JSON.stringify(message) + "\n"); };
async function launch(mode: "active" | "probe" = "active", extraEnv: Record<string, string> = {}) {
 messages = []; trees = new Map(); agentTrees = new Map();
 child = Bun.spawn([process.execPath, join(unpacked, "index.js")], { cwd: unpacked, env: { ...env, TOOLBELT_LIFECYCLE_MODE: mode, ...extraEnv }, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
 const processChild = child;
 void (async () => {
  let buffer = "";
  const decoder = new TextDecoder();
  for await (const chunk of processChild.stdout as ReadableStream<Uint8Array>) {
   buffer += decoder.decode(chunk, { stream: true });
   let n: number;
   while ((n = buffer.indexOf("\n")) >= 0) {
    const line = buffer.slice(0, n); buffer = buffer.slice(n + 1);
    if (!line) continue;
    const m = JSON.parse(line); validateMessage(m); messages.push(m);
    if (m.type === "render") {
     if (m.instance === PERSON) trees.set(m.surface, m.tree);
     else agentTrees.set(`${m.surface}|${m.instance}`, m.tree);
    }
   }
  }
 })();
 send({ type: "hello", protocol: PROTOCOL_VERSION, plugin: { id: "upkeep" }, host: { name: "contract-test", version: "0.1.0" } });
 await until(() => messages.some((m) => m.type === "ready"));
 for (const surface of ["monitored", "discover", "activity", "settings"].map((s) => `screen:${s}`).concat("quick")) send({ type: "open", surface, instance: PERSON });
 await until(() => trees.size === 5);
}
async function stop() {
 if (!child) return;
 const p = child; child = undefined;
 if (p.exitCode === null) {
  if (p.stdin && typeof p.stdin !== "number") p.stdin.end();
  const exited = await Promise.race([p.exited.then(() => true), Bun.sleep(1000).then(() => false)]);
  if (!exited) p.kill();
 }
 await p.exited;
}
let eventId = 0;
const event = (surface: string, name: string, payload?: unknown) => send({ type: "event", id: `e${++eventId}`, surface, instance: PERSON, name, payload, origin: "person" });

beforeAll(async () => {
 const build = Bun.spawn([process.execPath, "run", "build"], { cwd: resolve(import.meta.dir, ".."), stdout: "pipe", stderr: "pipe" });
 if (await build.exited !== 0) throw new Error(await new Response(build.stderr).text());
 const descriptor = JSON.parse(readFileSync(resolve(import.meta.dir, "../dist/toolbelt-release.json"), "utf8"));
 expect(descriptor.repo).toBe("tkarakai/toolbelt-upkeep");
 const candidate = descriptor.packages.find((p: any) => p.target === `darwin-${process.arch}`)!;
 const archive = resolve(import.meta.dir, "../dist", candidate.asset);
 const bytes = readFileSync(archive);
 expect(createHash("sha256").update(bytes).digest("hex")).toBe(candidate.sha256);
 expect(bytes.byteLength).toBe(candidate.size);
 mkdirSync(unpacked); mkdirSync(data);
 const tar = Bun.spawnSync(["tar", "-xzf", archive, "-C", unpacked]);
 expect(tar.exitCode).toBe(0);
 const manifest = parsePackageManifest(JSON.parse(readFileSync(join(unpacked, "toolbelt.json"), "utf8")));
 expect(manifest.id).toBe("upkeep");
 expect(existsSync(join(unpacked, "node_modules"))).toBe(false);
});
afterAll(async () => { await stop(); rmSync(root, { recursive: true, force: true }); });

test("clean release archive: all screens, opt-in, reversible Discover, scratch update, logs and restart", async () => {
 await launch();
 expect(messages.find((m) => m.type === "hello")).toMatchObject({ protocol: 3, capabilities: expect.arrayContaining(["ui.core", "ui.action-key", "lifecycle"]) });
 // Snapshots leave out the last scan and sandbox mode's fakes.
 expect(messages.find((m) => m.type === "hello").declarations.history).toEqual({ exclude: ["cache", "sandbox"] });
 expect(JSON.stringify(trees.get("screen:monitored"))).toContain("Nothing watched yet");
 for (const file of ["items.json", "discovered.json", "audit.jsonl"]) expect(existsSync(join(data, file))).toBe(false);
 await stop();
 const candidate = customCandidate({ name: "Discover toggle fixture", version: "/bin/echo 1.0.0", latest: "/bin/echo 1.0.0", update: "/usr/bin/true" });
 writeFileSync(join(data, "discovered.json"), JSON.stringify({ at: Date.now(), candidates: [candidate], errors: {} }));
 await launch();
 const findTable = (node: any): any => node?.type === "table" && node.id === "candidates" ? node : (node?.children ?? []).map(findTable).find(Boolean);
 for (const action of ["monitor", "remove", "monitor", "remove"]) {
  const table = findTable(trees.get("screen:discover"));
  expect(table.rows[0].actions).toEqual([action]);
  // Watching doesn't ask; stopping does (it forgets the item's settings).
  if (action === "monitor") expect(table.actions.find((a: any) => a.id === action).confirm).toBeUndefined();
  else expect(table.actions.find((a: any) => a.id === action).confirm).toBeString();
  event("screen:discover", action, { rowId: candidate.id });
  await until(() => findTable(trees.get("screen:discover")).rows[0].actions[0] !== action);
 }
 await stop();
 writeFileSync(join(data, "audit.jsonl"), "");
 await launch();
 const version = join(root, "version"); writeFileSync(version, "1.0.0\n");
 event("screen:settings", "add-recipe");
 const fields = { name: "Integration fixture", version: `/bin/cat '${version}'`, latest: "/bin/echo 1.1.0", update: `/bin/echo 1.1.0 > '${version}'` };
 for (const [field, value] of Object.entries(fields)) event("screen:settings", "field", { form: "recipe", field, value });
 event("screen:settings", "recipe-save");
 const items = () => JSON.parse(readFileSync(join(data, "items.json"), "utf8"));
 await until(() => existsSync(join(data, "items.json")) && items()[0]?.state.latest === "1.1.0");
 expect(items()[0]).toMatchObject({ policy: "notify", state: { installed: "1.0.0", outdated: true } });
 expect(readFileSync(version, "utf8").trim()).toBe("1.0.0");
 event("screen:monitored", "review", { rowId: items()[0].id });
 await until(() => JSON.stringify(trees.get("screen:monitored")).includes("What will run"));
 // The review dialog stays open and follows the update to its verified result.
 event("screen:monitored", "update-now");
 await until(() => items()[0].state.installed === "1.1.0");
 await until(() => JSON.stringify(trees.get("screen:monitored")).includes("Integration fixture: updated"));
 await until(() => JSON.stringify(trees.get("screen:activity")).includes("Updated 1.0.0"));
 expect(readFileSync(version, "utf8").trim()).toBe("1.1.0");
 const audit = readFileSync(join(data, "audit.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line));
 // One entry per outcome: the command line is in the job log, not a separate "started" entry.
 expect(audit.map((a) => a.event)).toEqual(["added", "changed", "check", "update"]);
 expect(audit.at(-1).run).toBeString();
 expect(readFileSync(join(data, "logs", `${audit.at(-1).job}.log`), "utf8")).toContain("Updated 1.0.0 → 1.1.0");
 await stop(); await launch();
 expect(JSON.stringify(trees.get("screen:monitored"))).toContain("Integration fixture");
 send({ type: "prepare", requestId: "upgrade-fixture", reason: "upgrade" });
 await until(() => messages.some((m) => m.type === "prepared" && m.requestId === "upgrade-fixture"));
 expect(messages.find((m) => m.type === "prepared")).toMatchObject({ ready: true });
 await stop();
}, 15000);

test("packaged prepare refuses an unsafe scratch update and does not interrupt it", async () => {
 await launch();
 const version = join(root, "busy-version"); writeFileSync(version, "1.0.0\n");
 event("screen:settings", "add-recipe");
 const fields = { name: "Busy lifecycle fixture", version: `/bin/cat '${version}'`, latest: "/bin/echo 1.1.0", update: `/bin/sleep 0.5; /bin/echo 1.1.0 > '${version}'` };
 for (const [field, value] of Object.entries(fields)) event("screen:settings", "field", { form: "recipe", field, value });
 event("screen:settings", "recipe-save");
 const item = () => JSON.parse(readFileSync(join(data, "items.json"), "utf8")).find((i: any) => i.name === fields.name);
 await until(() => item()?.state.latest === "1.1.0");
 // One click from the row (no review): the row and a run card show the progress.
 const table = (node: any): any => node?.type === "table" && node.id === "items" ? node : (node?.children ?? []).map(table).find(Boolean);
 const row = () => table(trees.get("screen:monitored"))?.rows.find((r: any) => r.id === item().id);
 await until(() => row()?.actions[0] === "update-own");
 expect(table(trees.get("screen:monitored")).actions.find((a: any) => a.id === "update-own")).toMatchObject({ confirm: expect.any(String), menu: [{ id: "review" }] });
 event("screen:monitored", "update-own", { rowId: item().id });
 await until(() => JSON.stringify(trees.get("screen:monitored")).includes(`"title":"Update ${fields.name}"`));
 send({ type: "prepare", requestId: "busy-upgrade", reason: "upgrade" });
 await until(() => messages.some((m) => m.type === "prepared" && m.requestId === "busy-upgrade"));
 expect(messages.find((m) => m.type === "prepared" && m.requestId === "busy-upgrade")).toMatchObject({ ready: false });
 expect(readFileSync(version, "utf8").trim()).toBe("1.0.0");
 await until(() => item().state.installed === "1.1.0");
 expect(readFileSync(version, "utf8").trim()).toBe("1.1.0");
 send({ type: "prepare", requestId: "finished-upgrade", reason: "upgrade" });
 await until(() => messages.some((m) => m.type === "prepared" && m.requestId === "finished-upgrade"));
 expect(messages.find((m) => m.type === "prepared" && m.requestId === "finished-upgrade")).toMatchObject({ ready: true });
 await stop();
});

test("staged probe renders but never polls due items or accepts external jobs", async () => {
 const file = join(data, "items.json");
 const items = JSON.parse(readFileSync(file, "utf8"));
 for (const item of items) { item.state.nextAt = 0; item.state.checkedAt = 123; }
 writeFileSync(file, JSON.stringify(items));
 const auditBefore = readFileSync(join(data, "audit.jsonl"), "utf8");
 const shell = join(root, "fixture-shell"); const marker = join(root, "shell-started");
 writeFileSync(shell, '#!/bin/sh\nexec /usr/bin/touch "$UPKEEP_SHELL_MARKER"\n'); chmodSync(shell, 0o700);
 const shellEnv = { SHELL: shell, UPKEEP_SHELL_MARKER: marker };
 await launch("probe", shellEnv);
 expect(trees.size).toBe(5);
 event("screen:monitored", "check-all");
 // Beyond the normal three-second startup tick: every item is intentionally overdue.
 await Bun.sleep(3200);
 expect(readFileSync(join(data, "audit.jsonl"), "utf8")).toBe(auditBefore);
 expect(JSON.parse(readFileSync(file, "utf8")).every((i: any) => i.state.checkedAt === 123)).toBe(true);
 expect(JSON.stringify(trees.get("screen:activity"))).toContain("Nothing running");
 expect(existsSync(marker)).toBe(false);
 await stop();
 // Prove the fixture would detect normal login-path initialization.
 await launch("active", shellEnv);
 expect(existsSync(marker)).toBe(true);
 await stop();
});

test("packaged migration preserves staged data, retries safely and rejects unknown schemas", async () => {
 const marker = join(data, "migration-marker"); writeFileSync(marker, "retain me");
 for (const fromSchema of [null, 1, 1, 2]) {
  const input = { type: "migrate", transactionId: "fixture", fromVersion: fromSchema === null ? null : "0.0.1", toVersion: "0.0.1", fromSchema, toSchema: 1, sourceDir: data, targetDir: data };
  const p = Bun.spawn([process.execPath, join(unpacked, "migrate.js")], { cwd: unpacked, env, stdin: new Response(JSON.stringify(input)), stdout: "pipe", stderr: "pipe" });
  const output = await new Response(p.stdout).text();
  expect(await p.exited).toBe(fromSchema === 2 ? 1 : 0);
  expect(output).toContain(fromSchema === 2 ? "migration-failed" : "migration-complete");
  expect(readFileSync(marker, "utf8")).toBe("retain me");
 }
});

test("views: the SDK applies the person's search and filters, agents read with their own, dialogs stay the person's", async () => {
 const now = Date.now();
 const item = (c: ReturnType<typeof customCandidate>, kind: string) => ({ ...c, kind, addedAt: now, policy: "notify", state: { installed: "1.0.0", latest: "1.0.0", outdated: false, checkedAt: now, nextAt: now + 86_400_000, failures: 0 } });
 const alpha = customCandidate({ name: "Alpha recipe", version: "/bin/echo 1.0.0", latest: "/bin/echo 1.0.0", update: "/usr/bin/true" });
 const beta = customCandidate({ name: "Beta tool", version: "/bin/echo 1.0.0", latest: "/bin/echo 1.0.0", update: "/usr/bin/true" });
 writeFileSync(join(data, "items.json"), JSON.stringify([item(alpha, "custom"), item(beta, "runtime")]));
 writeFileSync(join(data, "audit.jsonl"), [
  { at: now - 2000, event: "added", item: alpha.id, name: "Alpha recipe", text: "Watching", tone: "info", by: "you" },
  { at: now - 1000, event: "check", item: beta.id, name: "Beta tool", text: "Up to date at 1.0.0", tone: "success", by: "schedule" },
 ].map((e) => JSON.stringify(e)).join("\n") + "\n");
 for (const file of ["discovered.json", "cache"]) rmSync(join(data, file), { recursive: true, force: true });
 await launch();
 expect(messages.find((m) => m.type === "hello").declarations.views).toEqual({
  "screen:monitored": { search: true, filters: { kind: [] } },
  "screen:discover": { search: true },
  "screen:activity": { search: true, filters: { what: [], by: [] } },
 });
 const find = (node: any, id: string): any => node?.id === id && node.type === "table" ? node : (node?.children ?? []).map((n: any) => find(n, id)).find(Boolean);
 const names = (tree: any) => find(tree, "items").rows.map((r: any) => r.cells.name.text);
 expect(names(trees.get("screen:monitored")).sort()).toEqual(["Alpha recipe", "Beta tool"]);

 // The person's filter: applied by the SDK (not the plugin's event handler), reported for the host to save.
 event("screen:monitored", "filter", { filter: "kind", values: ["runtime"] });
 await until(() => names(trees.get("screen:monitored")).join() === "Beta tool");
 expect(trees.get("screen:monitored").filters[0]).toMatchObject({ id: "kind", selected: ["runtime"] });
 expect(messages).toContainEqual({ type: "view", surface: "screen:monitored", instance: PERSON, view: { filters: { kind: ["runtime"] } } });
 // The person's search on Activity.
 event("screen:activity", "search", { query: "alpha" });
 await until(() => trees.get("screen:activity").search.query === "alpha");
 const audit = JSON.stringify(find(trees.get("screen:activity"), "audit"));
 expect(audit).toContain("Alpha recipe");
 expect(audit).not.toContain("Beta tool");

 // An agent's own instance, opened with another view: rendered independently.
 send({ type: "open", surface: "screen:monitored", instance: "agent:one", view: { search: "alpha" } });
 await until(() => agentTrees.has("screen:monitored|agent:one"));
 const agent = agentTrees.get("screen:monitored|agent:one");
 expect(names(agent)).toEqual(["Alpha recipe"]);
 expect(agent.search.query).toBe("alpha");
 expect(agent.filters[0].selected).toEqual([]);
 expect(names(trees.get("screen:monitored"))).toEqual(["Beta tool"]);
 expect(messages.some((m) => m.type === "view" && m.instance === "agent:one")).toBe(false);

 // A dialog the person opens shows on the person's screen, never in an agent's instance.
 event("screen:monitored", "history", { rowId: beta.id });
 await until(() => trees.get("screen:monitored").dialog?.id === "history");
 send({ type: "open", surface: "screen:monitored", instance: "agent:two" });
 await until(() => agentTrees.has("screen:monitored|agent:two"));
 expect(agentTrees.get("screen:monitored|agent:two").dialog).toBeUndefined();
 expect(agentTrees.get("screen:monitored|agent:one").dialog).toBeUndefined();
 expect(names(agentTrees.get("screen:monitored|agent:two")).sort()).toEqual(["Alpha recipe", "Beta tool"]);
 for (const instance of ["agent:one", "agent:two"]) send({ type: "close", surface: "screen:monitored", instance });
 event("screen:monitored", "dialog-close");
 await until(() => trees.get("screen:monitored").dialog === undefined);

 // An agent acting adds a recipe in its own instance: every event gets a result, and the recipe
 // isn't marked reviewed, so nothing runs until the person reviews it.
 const acting = "agent:s1:settings";
 send({ type: "open", surface: "screen:settings", instance: acting });
 const agentEvent = (name: string, payload?: unknown) => { const id = `a${++eventId}`; send({ type: "event", id, surface: "screen:settings", instance: acting, name, payload, origin: "agent", agent: "Package test" }); return id; };
 const result = (id: string) => messages.find((m) => m.type === "result" && m.id === id);
 agentEvent("add-recipe");
 await until(() => agentTrees.get(`screen:settings|${acting}`)?.dialog?.id === "recipe");
 expect(trees.get("screen:settings").dialog).toBeUndefined();
 for (const [field, value] of Object.entries({ name: "Agent fixture", version: "/bin/echo 1.0.0", latest: "/bin/echo 2.0.0", update: "/usr/bin/true" })) agentEvent("field", { form: "recipe", field, value });
 const save = agentEvent("recipe-save", { dialog: "recipe" });
 await until(() => !!result(save));
 expect(result(save)).toEqual({ type: "result", id: save, handled: true, data: { item: "custom:agent-fixture", reviewed: false }, records: [{ row: "custom:agent-fixture", kind: "add", to: "Agent fixture (Custom recipes)", revert: { unwatch: { policy: "notify" } } }] });
 const saved = JSON.parse(readFileSync(join(data, "items.json"), "utf8")).find((i: any) => i.id === "custom:agent-fixture");
 expect(saved.reviewed).toBeUndefined();
 expect(saved.state.checkedAt).toBeUndefined();

 // Asked to describe updating it, the package declines (it was never checked) and sends
 // nothing else: a preview changes nothing. (Every message is validated as it arrives.)
 send({ type: "open", surface: "screen:monitored", instance: "agent:s1:monitored" });
 await until(() => agentTrees.has("screen:monitored|agent:s1:monitored"));
 await Bun.sleep(300);
 const from = messages.length;
 send({ type: "preview", id: "p1", surface: "screen:monitored", instance: "agent:s1:monitored", name: "update-own", payload: { rowId: "custom:agent-fixture" }, origin: "agent", agent: "Package test" });
 await until(() => messages.some((m) => m.type === "preview"));
 const answer = messages.find((m) => m.type === "preview");
 expect(answer).toMatchObject({ type: "preview", id: "p1", unavailable: "Agent fixture has no update to start now (it's up to date, pinned or the version is skipped)." });
 await Bun.sleep(100);
 expect(messages.slice(from).map((m) => m.type)).toEqual(["preview"]);
 await stop();
});
