// Sandbox mode: ToolBelt sets TOOLBELT_SANDBOX=1 when it is testing Upkeep (a sandboxed plugin
// development profile, the browser preview, scratch test runs). Then nothing real is checked,
// updated or fetched: providers are fakes over a fake catalog in `<data>/sandbox/world.json`,
// their "commands" run in this process, custom recipes run confined to `<data>/sandbox/scratch`,
// every other command is refused and the network is off. Read straight from the environment,
// so it works with any SDK version.
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import type { Line, Result, RunOptions } from "./exec";
import type { Candidate, Kind } from "./types";

/** True when ToolBelt runs Upkeep in sandbox mode. */
export const sandboxed = () => process.env.TOOLBELT_SANDBOX === "1";

/** Shown on every screen in sandbox mode. */
export const SANDBOX_NOTE = "Sandbox: fake software";

/** The pretend command fake providers' plans run, handled inside Upkeep (`fakeCommand`). */
export const SANDBOX_TOOL = "upkeep-sandbox";

/** Custom recipes' shell, as `providers/custom.ts` runs it. */
const RECIPE_SHELL = "/bin/zsh";
const SANDBOX_EXEC = "/usr/bin/sandbox-exec";

let root = join(tmpdir(), "upkeep-sandbox");
/** Upkeep's data folder: the fake catalog and the recipes' scratch folder live under it. */
export function setSandboxRoot(dataDir: string) {
	root = join(dataDir, "sandbox");
}
export const sandboxDir = () => root;
/** Where custom recipes run in sandbox mode (also their HOME and TMPDIR). */
export function scratchDir(): string {
	const dir = join(root, "scratch");
	mkdirSync(dir, { recursive: true });
	return realpathSync(dir);
}

// ── the fake catalog ──────────────────────────────────────────────────────
/** One piece of fake software: what's installed, and every version that exists, oldest first. */
export type FakeSoftware = {
	provider: string;
	ref: string;
	name: string;
	kind: Kind;
	identity: string;
	location: string;
	description?: string;
	data: Record<string, string>;
	installed: string;
	versions: string[];
	/** Updates through its own updater (Sparkle): "updating" only opens it. */
	handoff?: boolean;
	note?: string;
	/** Its command, for tools that show up more than once. */
	path?: string;
	/** Why it can't be updated. */
	blocked?: string;
};

/** What a fresh sandbox finds: realistic names and versions, none of them real. */
export const CATALOG: FakeSoftware[] = [
	{ provider: "brew", ref: "jq", name: "jq", kind: "package", identity: "tool:jq", location: "brew formula · homebrew/core", description: "Lightweight and flexible command-line JSON processor", data: { type: "formula", name: "jq" }, installed: "1.7.0", versions: ["1.6", "1.7.0", "1.7.1"] },
	{ provider: "brew", ref: "ripgrep", name: "ripgrep", kind: "package", identity: "tool:rg", location: "brew formula · homebrew/core", description: "Search tool like grep and The Silver Searcher", data: { type: "formula", name: "ripgrep" }, installed: "14.0.3", versions: ["13.0.0", "14.0.3", "14.1.0", "14.1.1"] },
	{ provider: "brew", ref: "wget", name: "wget", kind: "package", identity: "tool:wget", location: "brew formula · homebrew/core", description: "Internet file retriever", data: { type: "formula", name: "wget" }, installed: "1.24.5", versions: ["1.21.4", "1.24.5"] },
	{ provider: "brew", ref: "uv", name: "uv", kind: "package", identity: "tool:uv", location: "brew formula · homebrew/core", description: "Python package manager", data: { type: "formula", name: "uv" }, installed: "0.13.17", versions: ["0.13.17", "0.14.0"], path: "/opt/homebrew/bin/uv" },
	{ provider: "uv", ref: "~/.local/bin/uv", name: "uv", kind: "runtime", identity: "tool:uv", location: "~/.local/bin/uv", data: {}, installed: "0.12.1", versions: ["0.12.1", "0.14.0"], path: join(homedir(), ".local/bin/uv"), blocked: "Can't update itself: uv's own installer didn't put this copy there (fake)" },
	{ provider: "brew", ref: "sketchpad", name: "Sketchpad", kind: "app", identity: "app:Sketchpad.app", location: "brew cask · /Applications/Sketchpad.app", description: "Drawing app (fake)", data: { type: "cask", name: "sketchpad" }, installed: "3.2.0", versions: ["3.1.4", "3.2.0", "3.3.0"], note: "updates itself too" },
	{ provider: "sparkle", ref: "/Applications/Notebook.app", name: "Notebook", kind: "app", identity: "app:Notebook.app", location: "/Applications/Notebook.app", description: "Notes app with a Sparkle updater (fake)", data: { app: "/Applications/Notebook.app" }, installed: "5.1", versions: ["5.0", "5.1", "5.2"], handoff: true },
	{ provider: "node", ref: "nvm", name: "Node.js", kind: "runtime", identity: "tool:node", location: "~/.nvm (nvm)", data: { manager: "nvm" }, installed: "22.11.0", versions: ["20.18.1", "22.11.0", "22.12.0"] },
	{ provider: "bun", ref: "bun", name: "Bun", kind: "runtime", identity: "tool:bun", location: "~/.bun/bin/bun", data: {}, installed: "1.3.2", versions: ["1.3.0", "1.3.2", "1.3.3", "1.3.4"] },
	{ provider: "npm", ref: "typescript", name: "typescript", kind: "package", identity: "npm:typescript", location: "npm global", data: { name: "typescript" }, installed: "5.6.3", versions: ["5.5.4", "5.6.3", "5.7.2"] },
	{ provider: "npm", ref: "eslint", name: "eslint", kind: "package", identity: "npm:eslint", location: "npm global", data: { name: "eslint" }, installed: "8.57.1", versions: ["8.56.0", "8.57.1", "9.17.0"] },
	{ provider: "npm", ref: "prettier", name: "prettier", kind: "package", identity: "npm:prettier", location: "npm global", data: { name: "prettier" }, installed: "3.4.2", versions: ["3.3.3", "3.4.2"] },
];

type World = Record<string, FakeSoftware>;
const key = (provider: string, ref: string) => `${provider}:${ref}`;
const worldFile = () => join(root, "world.json");

/** The fake software now: saved under the data folder, seeded from `CATALOG`. */
export function world(): World {
	try {
		const saved = JSON.parse(readFileSync(worldFile(), "utf8"));
		if (saved && typeof saved === "object") return saved as World;
	} catch {}
	return Object.fromEntries(CATALOG.map((s) => [key(s.provider, s.ref), structuredClone(s)]));
}
function saveWorld(w: World) {
	mkdirSync(root, { recursive: true });
	const tmp = `${worldFile()}.tmp`;
	writeFileSync(tmp, JSON.stringify(w, null, 2));
	renameSync(tmp, worldFile());
}
export const fakeSoftware = (provider: string, ref: string): FakeSoftware | undefined => world()[key(provider, ref)];

/** The candidate a scan finds for fake software. */
export function fakeCandidate(s: FakeSoftware): Candidate {
	const id = s.provider === "brew" && s.data.type === "cask" ? `brew:cask:${s.ref}` : `${s.provider}:${s.ref}`;
	return { id, provider: s.provider, ref: s.ref, name: s.name, kind: s.kind, identity: s.identity, installed: s.installed, location: s.location, description: s.description, data: { ...s.data }, ...(s.note && { note: s.note }) };
}

// ── commands ──────────────────────────────────────────────────────────────
const result = (r: Partial<Result>): Result => ({ code: 0, out: "", err: "", timedOut: false, cancelled: false, ...r });

/** Waits `ms`, or less when cancelled or timed out. */
function pause(ms: number, opts: RunOptions, deadline: number): Promise<"ok" | "cancelled" | "timeout"> {
	return new Promise((resolve) => {
		if (opts.signal?.aborted) return resolve("cancelled");
		const wait = Math.min(ms, Math.max(0, deadline - Date.now()));
		const timer = setTimeout(() => {
			opts.signal?.removeEventListener("abort", abort);
			resolve(Date.now() >= deadline ? "timeout" : "ok");
		}, wait);
		const abort = () => {
			clearTimeout(timer);
			resolve("cancelled");
		};
		opts.signal?.addEventListener("abort", abort, { once: true });
	});
}

/**
 * `upkeep-sandbox install <provider> <ref> <version>` and `upkeep-sandbox open <provider> <ref>`:
 * what a fake provider's update or rollback "runs". Prints progress like a package manager, takes
 * a moment (so it can be watched and cancelled) and changes only the fake catalog. `trash
 * <provider> <ref>` takes a fake copy away.
 */
export async function fakeCommand(argv: string[], opts: RunOptions = {}): Promise<Result> {
	const [, verb, provider, ref, version] = argv;
	const s = provider && ref ? fakeSoftware(provider, ref) : undefined;
	if (!s) return result({ code: 1, err: `${SANDBOX_TOOL}: no fake software ${provider}:${ref}` });
	const deadline = Date.now() + (opts.timeoutMs ?? 60_000);
	let out = "";
	const say = async (text: string): Promise<Result | null> => {
		const line: Line = { text, stream: "out" };
		out += text + "\n";
		opts.onLine?.(line);
		const waited = await pause(Number(process.env.UPKEEP_SANDBOX_STEP_MS ?? 600), opts, deadline);
		return waited === "ok" ? null : result({ code: 143, out, cancelled: waited === "cancelled", timedOut: waited === "timeout" });
	};
	if (verb === "open") {
		return (await say(`Sandbox: pretending to open ${s.name}'s own updater`)) ?? result({ out });
	}
	if (verb === "trash") {
		const stopped = await say(`==> Sandbox: pretending to move ${s.name} ${s.installed} to the Trash`);
		if (stopped) return stopped;
		const w = world();
		delete w[key(provider!, ref!)];
		saveWorld(w);
		return result({ out });
	}
	if (verb !== "install" || !version) return result({ code: 2, err: `${SANDBOX_TOOL}: unknown command ${argv.slice(1).join(" ")}` });
	if (!s.versions.includes(version)) return result({ code: 1, out, err: `${SANDBOX_TOOL}: ${s.name} has no version ${version}` });
	for (const text of [`==> Sandbox: fetching ${s.name} ${version} (pretend)`, `==> Sandbox: replacing ${s.installed} with ${version}`, `==> Sandbox: ${s.name} ${version} installed`]) {
		const stopped = await say(text);
		if (stopped) return stopped;
	}
	const w = world();
	w[key(provider!, ref!)] = { ...s, installed: version };
	saveWorld(w);
	return result({ out });
}

/** Whether recipes can be confined here (macOS's sandbox-exec). */
export const canConfine = () => existsSync(SANDBOX_EXEC);

/**
 * The confinement for custom recipes: no network, writes only in the scratch folder (and
 * /dev/null), and only programs from /bin and /usr/bin, so no package manager or updater runs.
 */
export function recipeProfile(scratch: string): string {
	const q = JSON.stringify(scratch);
	return `(version 1)(allow default)(deny network*)(deny file-write*)(allow file-write* (subpath ${q}) (literal "/dev/null"))(deny process-exec)(allow process-exec (subpath "/bin") (subpath "/usr/bin"))`;
}

/** Refuses a command in sandbox mode, without running anything. */
export const refused = (argv: string[]) =>
	result({ code: 126, err: `Sandbox: Upkeep doesn't run real commands (${argv[0] ?? "nothing"})` });

/**
 * Every command Upkeep runs goes here in sandbox mode (`lib/exec.ts`): the fake tool runs in
 * this process, a custom recipe runs confined to the scratch folder, anything else is refused.
 */
export function sandboxRun(argv: string[], opts: RunOptions, spawn: (argv: string[], opts: RunOptions) => Promise<Result>): Promise<Result> {
	if (argv[0] === SANDBOX_TOOL) return fakeCommand(argv, opts);
	if (argv[0] === RECIPE_SHELL && argv[1] === "-c" && argv.length === 3) {
		if (!canConfine()) return Promise.resolve(result({ code: 126, err: "Sandbox: recipes can't be confined on this system, so they don't run" }));
		const scratch = scratchDir();
		return spawn([SANDBOX_EXEC, "-p", recipeProfile(scratch), RECIPE_SHELL, "-c", argv[2]!], {
			...opts,
			cwd: scratch,
			env: { HOME: scratch, TMPDIR: scratch, PATH: "/usr/bin:/bin", LANG: "en_US.UTF-8", TERM: "dumb", NO_COLOR: "1" },
		});
	}
	return Promise.resolve(refused(argv));
}

/** In sandbox mode Upkeep never reaches the network. */
export function noNetwork(url: string): never {
	throw new Error(`Sandbox: Upkeep doesn't reach the network (${url})`);
}
