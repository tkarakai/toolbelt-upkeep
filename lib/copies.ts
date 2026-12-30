// Tools installed more than once: every command found in several PATH folders that isn't the same
// file, who put each copy there, and which one runs. It only looks at files: names, links and
// folder names say it all, so it's cheap enough to repeat after every run.
import { accessSync, constants, existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { home, pathNow, tilde } from "./exec";
import { nvmDir } from "./nvm";
import { sandboxed, world } from "./sandbox";
import type { Candidate, Ctx } from "./types";
import { clean, compare } from "./version";

/** One installed copy of a command. */
export type Copy = {
	/** Where the PATH finds it, and the file that is (links followed). */
	path: string;
	real: string;
	/** Who put it there: "Homebrew", "npm", "rustup"; undefined for one nobody manages. */
	manager?: string;
	/** The Upkeep item (or candidate) it is, when a provider covers it. */
	id?: string;
	version?: string;
};
/** Commands with the same several copies ("uv" and "uvx"). The first copy is the one that runs. */
export type Duplicate = { name: string; commands: string[]; copies: Copy[] };
/** One app in several places. */
export type AppCopies = { name: string; copies: { path: string; version?: string }[] };

// macOS's own tools aren't a second copy anyone installed.
const SYSTEM = /^\/(usr\/)?s?bin$|^\/(System|Library\/Apple|var\/run)\//;
const NAMES: Record<string, string> = { node: "Node.js", rustc: "Rust", python3: "Python", bun: "Bun", deno: "Deno", go: "Go" };

const real = (p: string) => {
	try {
		return realpathSync(p);
	} catch {
		return p;
	}
};
const read = (p: string) => {
	try {
		return readFileSync(p, "utf8");
	} catch {
		return "";
	}
};
const runs = (p: string) => {
	try {
		if (!statSync(p).isFile()) return false;
		accessSync(p, constants.X_OK);
		return true;
	} catch {
		return false;
	}
};

/** The version a folder name gives: ".../Versions/3.12/bin/x", ".../releases/0.169.0-aarch64/x". */
const pathVersion = (p: string) => p.split("/").reverse().map((s) => s.match(/^v?(\d+(?:\.\d+)+)/)?.[1]).find(Boolean);

/** Who installed a file, from where it is. */
export function ownerOf(path: string, file: string): Copy & { key: string } {
	const copy = (key: string, manager: string | undefined, id?: string, version?: string) => ({ path, real: file, key, manager, id, version });
	const cellar = file.match(/\/Cellar\/([^/]+)\/([^/]+)\//);
	if (cellar) return copy(`brew:${cellar[1]}`, "Homebrew", `brew:${cellar[1]}`, cellar[2]);
	const cask = file.match(/\/Caskroom\/([^/]+)\/([^/]+)\//);
	if (cask) return copy(`cask:${cask[1]}`, "Homebrew", `brew:cask:${cask[1]}`, cask[2]);
	const inNvm = file.startsWith(join(real(nvmDir()), "versions/node") + "/");
	const pkg = file.match(/^(.*\/node_modules\/((?:@[^/]+\/)?[^/]+))\//);
	// npm and Corepack come with their Node: they're part of that copy.
	if (pkg && !/^(npm|corepack)$/.test(pkg[2])) {
		const version = read(join(pkg[1], "package.json")).match(/"version"\s*:\s*"([^"]+)"/)?.[1];
		return copy(`npm:${pkg[2]}`, "npm", `npm:${pkg[2]}`, version);
	}
	if (inNvm) return copy("nvm", "nvm", "nvm:default", pathVersion(file));
	if (pkg && existsSync(join(dirname(path), "brew"))) return copy("brew:node", "Homebrew", "brew:node");
	if (basename(file) === "rustup") return copy("rustup", "rustup", "rustup:stable");
	const tool = file.match(/\/uv\/tools\/([^/]+)\//);
	if (tool) return copy(`uv-tool:${tool[1]}`, "uv tool", `uv-tool:${tool[1]}`);
	const venv = file.match(/\/pipx\/venvs\/([^/]+)\//);
	if (venv) return copy(`pipx:${venv[1]}`, "pipx", `pipx:${venv[1]}`);
	if (file.startsWith("/usr/local/go/")) return copy("go", "go.dev's installer", "go:/usr/local/go");
	if (file.startsWith("/Library/Frameworks/Python.framework/")) return copy("python.org", "python.org's installer", undefined, pathVersion(file));
	return copy(`file:${dirname(path)}`, undefined, undefined, pathVersion(file));
}

/** A small script that only starts another copy is that copy. */
const startsOther = (c: Copy, others: Copy[]) => {
	try {
		if (statSync(c.real).size > 4096) return false;
	} catch {
		return false;
	}
	const text = read(c.real);
	return text.startsWith("#!") && others.some((o) => o !== c && (text.includes(o.real) || text.includes(o.path)));
};

/** Every tool with several copies on the PATH, by name. */
export function findCopies(path = pathNow()): Duplicate[] {
	if (sandboxed()) return fakeCopies();
	const where = new Map<string, string[]>();
	for (const dir of new Set(path.split(":").map((d) => d.replace(/\/+$/, "")))) {
		if (!dir.startsWith("/") || SYSTEM.test(dir)) continue;
		let names: string[] = [];
		try {
			names = readdirSync(dir);
		} catch {}
		for (const n of names) if (!n.startsWith(".")) where.set(n, [...(where.get(n) ?? []), join(dir, n)]);
	}
	const groups = new Map<string, Duplicate>();
	for (const [command, paths] of where) {
		if (paths.length < 2) continue;
		const all = paths.filter(runs).map((p) => ownerOf(p, real(p)));
		const files = all.filter((c, i) => all.findIndex((o) => o.real === c.real) === i);
		const copies = files.filter((c) => !startsOther(c, files));
		if (copies.length < 2) continue;
		// Commands a package brought along ("uvx") belong with it; unmanaged ones each stand alone.
		const key = copies.map((c) => c.key).join("|") + (copies.some((c) => c.manager) ? "" : `|${command}`);
		const g = groups.get(key);
		if (g) g.commands.push(command);
		else groups.set(key, { name: command, commands: [command], copies: copies.map(({ key: _, ...c }) => c) });
	}
	return [...groups.values()].map(named).sort((a, b) => a.name.localeCompare(b.name));
}

/** Names a group after its main command, and shows where that one is. */
function named(d: Duplicate): Duplicate {
	const ids = d.copies.map((c) => c.id?.split(/[:/]/).at(-1));
	const main = d.commands.find((c) => NAMES[c]) ?? d.commands.find((c) => ids.includes(c)) ?? [...d.commands].sort((a, b) => a.length - b.length || a.localeCompare(b))[0];
	const at = (c: Copy): Copy => {
		const path = join(dirname(c.path), main);
		return { ...c, path, real: real(path) };
	};
	return { name: NAMES[main] ?? main, commands: [main, ...d.commands.filter((c) => c !== main).sort()], copies: sandboxed() ? d.copies : d.copies.map(at) };
}

/** Is this item (or scan result) that copy? */
export function isCopy(c: Copy, it: Candidate): boolean {
	if (it.data.bin && it.data.bin === c.path) return true;
	if (!c.id) return false;
	if (c.id === "rustup:stable") return it.provider === "rustup" && it.ref.startsWith("stable");
	// Formulae from a tap are "brew:owner/tap/name"; the Cellar only has the name.
	return c.id === it.id || (it.provider === "brew" && it.data.type === "formula" && c.id === `brew:${it.ref.split("/").at(-1)}`);
}

/** "Homebrew's 0.13.17", "the one in ~/.local/bin (0.12.1)". */
export const copyName = (c: Copy) => (c.manager ? `${c.manager}'s ${c.version ?? "copy"}` : `the one in ${tilde(dirname(c.path))}${c.version ? ` (${c.version})` : ""}`);

export const newer = (a: Copy, b: Copy) => !!a.version && !!b.version && compare(a.version, b.version) > 0;

/** The version a copy says it is, by running it: proof that it works. Throws when it doesn't. */
export async function askVersion(path: string, ctx: Ctx): Promise<string> {
	if (sandboxed()) {
		const s = Object.values(world()).find((x) => x.path === path);
		if (!s) throw new Error(`Sandbox: no ${path}`);
		return s.installed;
	}
	const version = clean(await ctx.output([path, "--version"], { timeoutMs: 20_000 }));
	if (!/^\d/.test(version)) throw new Error(`${tilde(path)} doesn't say which version it is`);
	return version;
}

/** Is a file still there? */
export const present = (path: string) => (sandboxed() ? Object.values(world()).some((x) => x.path === path) : existsSync(path));

function fakeCopies(): Duplicate[] {
	const by = new Map<string, Copy[]>();
	for (const s of Object.values(world())) if (s.path) by.set(s.identity, [...(by.get(s.identity) ?? []), { path: s.path, real: s.path, manager: s.provider === "brew" ? "Homebrew" : undefined, id: `${s.provider}:${s.ref}`, version: s.installed }]);
	// The person's own folder comes first on a PATH, as it usually does.
	return [...by].filter(([, copies]) => copies.length > 1).map(([id, copies]) => ({ name: id.replace(/^tool:/, ""), commands: [id.replace(/^tool:/, "")], copies: copies.sort((a, b) => Number(b.path.startsWith(home)) - Number(a.path.startsWith(home))) }));
}

/** Apps with the same bundle id in more than one place. */
export function appCopies(apps: { path: string; bundleId?: string; name: string; version?: string }[]): AppCopies[] {
	const by = new Map<string, typeof apps>();
	for (const a of apps) if (a.bundleId) by.set(a.bundleId, [...(by.get(a.bundleId) ?? []), a]);
	return [...by.values()].filter((l) => l.length > 1).map((l) => ({ name: l[0].name, copies: l.map(({ path, version }) => ({ path, version })) })).sort((a, b) => a.name.localeCompare(b.name));
}
