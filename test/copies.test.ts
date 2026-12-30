// Tools installed more than once, on a temporary PATH: which copy runs, whose each one is, and
// taking a spare one away. "The Trash" is a temporary folder: the real one is never used.
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { appCopies, findCopies } from "../lib/copies";
import { Engine } from "../lib/engine";
import { setLoginPath } from "../lib/exec";
import { Store } from "../lib/store";
import type { Item, Provider } from "../lib/types";
import { PROVIDERS } from "../providers";
import { uvToolProvider } from "../providers/packages";
import { uvFiles, uvProvider } from "../providers/runtimes";

let dir: string;
let loginPath: string | null;
let engine: Engine;
const nvm = process.env.NVM_DIR;

const script = (path: string, body: string) => {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, `#!/bin/sh\n${body}\n`);
	chmodSync(path, 0o755);
};
const link = (to: string, at: string) => {
	mkdirSync(dirname(at), { recursive: true });
	symlinkSync(to, at);
};
/** A Homebrew formula with these commands, linked into brew/bin. */
const formula = (name: string, version: string, commands = [name], says = version) => {
	for (const c of commands) {
		script(join(dir, `brew/Cellar/${name}/${version}/bin/${c}`), `echo "${c} ${says}"`);
		link(join(dir, `brew/Cellar/${name}/${version}/bin/${c}`), join(dir, `brew/bin/${c}`));
	}
};
const own = (command: string, version: string) => script(join(dir, "own", command), `echo "${command} ${version}"`);
const files = () => ["uv", "uvx"].map((c) => join(dir, "own", c));

/** The spare copy: "removing" it moves its files to a folder. */
const spare: Provider = {
	id: "spare",
	label: "Spare",
	available: async () => true,
	discover: async () => [],
	check: async () => ({}),
	plan: async () => ({ steps: [], warnings: [] }),
	recipe: () => ({ check: "", update: "" }),
	removal: () => ({ files: files(), step: { argv: ["/bin/mv", ...files(), join(dir, "trash")] } }),
};
beforeAll(() => void PROVIDERS.push(spare));
afterAll(() => void PROVIDERS.splice(PROVIDERS.indexOf(spare), 1));

beforeEach(() => {
	dir = realpathSync(mkdtempSync(join(tmpdir(), "upkeep-copies-")));
	mkdirSync(join(dir, "trash"));
	process.env.NVM_DIR = join(dir, "nvm");
	loginPath = setLoginPath(`${dir}/own:${dir}/brew/bin:${dir}/other:/usr/bin:/bin`);
	engine = new Engine(new Store(join(dir, "data")), () => {});
});
afterEach(() => {
	engine.stop();
	setLoginPath(loginPath);
	if (nvm === undefined) delete process.env.NVM_DIR;
	else process.env.NVM_DIR = nvm;
	rmSync(dir, { recursive: true, force: true });
});

const item = (over: Partial<Item> = {}): Item => ({ id: "spare:uv", provider: "spare", ref: "uv", name: "uv", kind: "runtime", identity: "tool:uv", data: { bin: join(dir, "own/uv") }, addedAt: 0, policy: "notify", ...over, state: { installed: "0.12.1", latest: "0.14.0", outdated: true, failures: 0, nextAt: Date.now() + 86_400_000, ...over.state } });
async function remove(by: "you" | "agent" = "you") {
	const it = item();
	engine.items = [it];
	const j = engine.enqueue("remove", it, by)!;
	const end = Date.now() + 10_000;
	while (engine.active().length && Date.now() < end) await Bun.sleep(10);
	return j;
}
const untouched = () => {
	expect(files().every((f) => existsSync(f))).toBe(true);
	expect(engine.items.length).toBe(1);
};

test("copies: in PATH order, with who manages each, a package's commands together", () => {
	own("uv", "0.12.1");
	own("uvx", "0.12.1");
	formula("uv", "0.13.17", ["uv", "uvx"]);
	expect(findCopies()).toEqual([
		{
			name: "uv",
			commands: ["uv", "uvx"],
			copies: [
				{ path: join(dir, "own/uv"), real: join(dir, "own/uv"), manager: undefined, id: undefined, version: undefined },
				{ path: join(dir, "brew/bin/uv"), real: join(dir, "brew/Cellar/uv/0.13.17/bin/uv"), manager: "Homebrew", id: "brew:uv", version: "0.13.17" },
			],
		},
	]);
});

test("copies: links to one file, launchers of another copy, macOS's own tools and other files aren't copies", () => {
	formula("jq", "1.7.1");
	link(join(dir, "brew/bin/jq"), join(dir, "own/jq"));
	formula("app", "1.0");
	script(join(dir, "own/app"), `exec '${dir}/brew/Cellar/app/1.0/bin/app' "$@"`);
	own("ls", "9");
	own("notes", "1");
	mkdirSync(join(dir, "other"), { recursive: true });
	writeFileSync(join(dir, "other/notes"), "not a program");
	mkdirSync(join(dir, "brew/bin/dir"), { recursive: true });
	mkdirSync(join(dir, "own/dir"), { recursive: true });
	link("/nowhere", join(dir, "own/gone"));
	link("/nowhere", join(dir, "other/gone"));
	expect(findCopies()).toEqual([]);
});

test("copies: npm packages, npm itself as part of its Node, rustup, and unrelated commands kept apart", () => {
	const node = join(dir, "nvm/versions/node/v24.1.0");
	setLoginPath(`${node}/bin:${dir}/brew/bin:${dir}/own:${dir}/other`);
	script(join(dir, "brew/bin/brew"), "");
	script(join(node, "bin/node"), "");
	formula("node", "26.7.0");
	for (const root of [node, join(dir, "brew")]) {
		script(join(root, "lib/node_modules/npm/bin/npm-cli.js"), "");
		link(join(root, "lib/node_modules/npm/bin/npm-cli.js"), join(root, "bin/npm"));
	}
	script(join(node, "lib/node_modules/@openai/codex/bin/codex.js"), "");
	writeFileSync(join(node, "lib/node_modules/@openai/codex/package.json"), '{ "name": "@openai/codex", "version": "0.171.0" }');
	link(join(node, "lib/node_modules/@openai/codex/bin/codex.js"), join(node, "bin/codex"));
	script(join(dir, "standalone/releases/0.169.0-aarch64/bin/codex"), "");
	link(join(dir, "standalone/releases/0.169.0-aarch64/bin/codex"), join(dir, "own/codex"));
	formula("rust", "1.98.0", ["rustc", "cargo"]);
	script(join(dir, "own/rustup"), "");
	for (const c of ["rustc", "cargo"]) link(join(dir, "own/rustup"), join(dir, "own", c));
	for (const c of ["aa", "bb"]) for (const d of ["own", "other"]) script(join(dir, d, c), `echo ${d}`);
	const found = findCopies();
	expect(found.map((d) => [d.name, d.commands.join(" "), d.copies.map((c) => `${c.id} ${c.version}`).join(", ")])).toEqual([
		["aa", "aa", "undefined undefined, undefined undefined"],
		["bb", "bb", "undefined undefined, undefined undefined"],
		["codex", "codex", "npm:@openai/codex 0.171.0, undefined 0.169.0"],
		["Node.js", "node npm", "nvm:default 24.1.0, brew:node 26.7.0"],
		["Rust", "rustc cargo", "brew:rust 1.98.0, rustup:stable undefined"],
	]);
});

test("copies: apps with one bundle id in two places", () => {
	const app = (path: string, version: string, bundleId?: string) => ({ path, name: "Zen", version, bundleId });
	expect(appCopies([app("/Applications/Zen.app", "1.19", "zen"), app("/Applications/Other.app", "1"), app("/Applications/Else.app", "1"), app("/Applications/Zen Browser.app", "1.21", "zen")])).toEqual([
		{ name: "Zen", copies: [{ path: "/Applications/Zen.app", version: "1.19" }, { path: "/Applications/Zen Browser.app", version: "1.21" }] },
	]);
});

test("removing a spare copy moves its files, stops watching it and leaves the other one running", async () => {
	for (const c of ["uv", "uvx"]) own(c, "0.12.1");
	formula("uv", "0.13.17", ["uv", "uvx"]);
	const j = await remove();
	expect(j).toMatchObject({ state: "done", tone: "success" });
	expect(j.result).toContain("uv is now Homebrew's 0.13.17; watch it in Discover");
	expect(existsSync(join(dir, "trash/uv")) && existsSync(join(dir, "trash/uvx"))).toBe(true);
	expect(files().some((f) => existsSync(f))).toBe(false);
	expect(engine.items).toEqual([]);
	expect(engine.copies).toEqual([]);
	expect(JSON.parse(readFileSync(join(dir, "data/items.json"), "utf8"))).toEqual([]);
	expect(engine.audit.at(-1)).toMatchObject({ event: "removed", by: "you", detail: { kept: join(dir, "brew/bin/uv") } });
});

test("removing never happens for an agent, or when the copy that stays is missing, older, broken or incomplete", async () => {
	for (const c of ["uv", "uvx"]) own(c, "0.12.1");
	// Nothing else to take over.
	expect((await remove()).result).toContain("no other copy can take over");
	untouched();
	// Another copy that nobody manages.
	for (const c of ["uv", "uvx"]) script(join(dir, "other", c), 'echo "uv 0.14.0"');
	expect((await remove()).result).toContain("no other copy can take over");
	untouched();
	rmSync(join(dir, "other"), { recursive: true });
	// Only one of its two commands.
	formula("uv", "0.13.17", ["uv"]);
	expect((await remove()).result).toContain("no other copy can take over");
	untouched();
	rmSync(join(dir, "brew"), { recursive: true });
	// Older.
	formula("uv", "0.11.0", ["uv", "uvx"]);
	expect((await remove()).result).toContain("no other copy can take over");
	untouched();
	rmSync(join(dir, "brew"), { recursive: true });
	// Newer by its folder, but really older.
	formula("uv", "0.13.17", ["uv", "uvx"], "0.10.0");
	expect((await remove()).result).toContain("older than this copy");
	untouched();
	rmSync(join(dir, "brew"), { recursive: true });
	// Doesn't start.
	formula("uv", "0.13.17", ["uv", "uvx"]);
	script(join(dir, "brew/Cellar/uv/0.13.17/bin/uvx"), "echo broken >&2; exit 1");
	expect((await remove()).result).toContain("doesn't work");
	untouched();
	rmSync(join(dir, "brew"), { recursive: true });
	formula("uv", "0.13.17", ["uv", "uvx"]);
	expect((await remove("agent")).result).toContain("Only you");
	untouched();
});

test("removing that leaves files behind says so and keeps watching", async () => {
	for (const c of ["uv", "uvx"]) own(c, "0.12.1");
	formula("uv", "0.13.17", ["uv", "uvx"]);
	const was = spare.removal;
	spare.removal = () => ({ files: files(), step: { argv: ["/bin/mv", files()[0], join(dir, "trash")] } });
	try {
		const j = await remove();
		expect(j.state).toBe("failed");
		expect(j.result).toContain("uvx is still there. Anything already moved is in the Trash");
		expect(engine.items.length).toBe(1);
	} finally {
		spare.removal = was;
	}
});

test("uv's removable files: only real files in its folder, never links into a package manager", () => {
	const folder = join(dir, "own");
	expect(uvFiles(join(folder, "uv"), folder)).toEqual([]);
	own("uv", "0.12.1");
	expect(uvFiles(join(folder, "uv"), folder)).toEqual([join(folder, "uv")]);
	own("uvx", "0.12.1");
	expect(uvFiles(join(folder, "uv"), folder)).toEqual(files());
	expect(uvFiles(join(dir, "elsewhere/uv"), folder)).toEqual([]);
	rmSync(join(folder, "uvx"));
	link("/bin/ls", join(folder, "uvx"));
	expect(uvFiles(join(folder, "uv"), folder)).toEqual([]);
	expect(uvProvider.removal!(item())).toBeNull(); // not in ~/.local/bin
});

test("uv tools keep updating with the uv that's left", async () => {
	formula("uv", "0.13.17");
	const tool = item({ id: "uv-tool:ruff", provider: "uv-tool", data: { name: "ruff", uv: join(dir, "own/uv") } });
	expect((await uvToolProvider.plan(tool, "1", null as never)).steps[0].argv[0]).toBe(join(dir, "brew/bin/uv"));
	own("uv", "0.12.1");
	expect((await uvToolProvider.plan(tool, "1", null as never)).steps[0].argv[0]).toBe(join(dir, "own/uv"));
});
