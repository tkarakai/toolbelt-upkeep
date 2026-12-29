// Where nvm keeps Node, and which version its `default` alias means right now. The default moves
// with every Node update, so nothing may remember it: not a PATH read at start, not an item.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, normalize } from "node:path";
import { compare } from "./version";

export const nvmDir = () => process.env.NVM_DIR ?? join(homedir(), ".nvm");

export const nvmVersions = (dir = nvmDir()) => {
	try {
		return readdirSync(join(dir, "versions/node")).filter((v) => v.startsWith("v")).sort(compare);
	} catch {
		return [];
	}
};

/** The version nvm's `default` alias points at ("24" → the newest installed v24.x). */
export function nvmDefault(alias: string, installed: string[]): string | undefined {
	const a = alias.trim().replace(/^v/, "");
	if (!a || a === "node" || a === "stable") return installed.at(-1);
	return installed.filter((v) => v.replace(/^v/, "") === a || v.replace(/^v/, "").startsWith(a + ".")).at(-1);
}

/** The bin folder of nvm's default Node; undefined without a default that's installed. */
export function nvmDefaultBin(dir = nvmDir()): string | undefined {
	try {
		const v = nvmDefault(readFileSync(join(dir, "alias/default"), "utf8"), nvmVersions(dir));
		const bin = v && join(dir, "versions/node", v, "bin");
		return bin && existsSync(bin) ? bin : undefined;
	} catch {
		return undefined;
	}
}

/** A path inside one of nvm's Nodes ("…/v24.22.2/bin/npm"), moved to the default Node's bin. */
export function inNvmDefault(path: string, dir = nvmDir()): string {
	const root = join(dir, "versions/node") + "/";
	const at = normalize(path); // NVM_DIR="$HOME/.nvm/" puts "~/.nvm//versions/…" on the PATH
	if (!at.startsWith(root)) return path;
	const bin = nvmDefaultBin(dir);
	const rest = at.slice(root.length).match(/^[^/]+\/bin(\/.*)?$/);
	return bin && rest ? bin + (rest[1] ?? "") : path;
}
