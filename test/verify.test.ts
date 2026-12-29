// Is an update real? The flows where Upkeep once said the wrong thing, end to end with fake
// tools on a temporary PATH: nothing here touches installed software.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Engine, summarize, type Job } from "../lib/engine";
import { pathNow, run, setLoginPath, which } from "../lib/exec";
import { inNvmDefault } from "../lib/nvm";
import { Store } from "../lib/store";
import type { Candidate, Ctx, Item } from "../lib/types";
import { brewProvider } from "../providers/brew";
import { npmProvider } from "../providers/packages";
import { NVM_KEEP_SCRIPT, uvProvider } from "../providers/runtimes";

const saved = { NVM_DIR: process.env.NVM_DIR, fetch: globalThis.fetch };
let dir: string;
let loginPath: string | null;
let engine: Engine;

const script = (path: string, body: string) => {
	mkdirSync(join(path, ".."), { recursive: true });
	writeFileSync(path, `#!/bin/sh\n${body}\n`);
	chmodSync(path, 0o755);
};
const until = async (check: () => boolean) => {
	const end = Date.now() + 10_000;
	while (!check()) {
		if (Date.now() > end) throw new Error("timed out");
		await Bun.sleep(10);
	}
};
const idle = () => until(() => engine.active().length === 0);

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "upkeep-verify-"));
	// Test files share a process: another one may have read the login PATH already.
	loginPath = setLoginPath(`${dir}/bin:/usr/bin:/bin`);
	process.env.NVM_DIR = join(dir, "nvm");
	engine = new Engine(new Store(join(dir, "data")), () => {});
	brewProvider.invalidate!();
});
afterEach(() => {
	engine.stop();
	brewProvider.invalidate!();
	setLoginPath(loginPath);
	if (saved.NVM_DIR === undefined) delete process.env.NVM_DIR;
	else process.env.NVM_DIR = saved.NVM_DIR;
	globalThis.fetch = saved.fetch;
	rmSync(dir, { recursive: true, force: true });
});

// ── Homebrew ──────────────────────────────────────────────────────────────
const LATEST: Record<string, string> = { one: "1.1.0", two: "2.1.0", tmux: "3.8a" };

/** A `brew` whose installed versions are files; `upgrade` runs `body` with $f as the file. */
function fakeBrew(installed: Record<string, string>, body = 'cp "$D/latest/$2" "$f"') {
	for (const d of ["cellar", "latest"]) mkdirSync(join(dir, d));
	for (const [n, v] of Object.entries(installed)) {
		writeFileSync(join(dir, "cellar", n), v);
		writeFileSync(join(dir, "latest", n), LATEST[n]);
	}
	script(join(dir, "bin/brew"), `D='${dir}'
case "$1" in
info) printf '{"casks":[],"formulae":['; s=
  for n in ${Object.keys(installed).join(" ")}; do i=$(cat "$D/cellar/$n"); l=$(cat "$D/latest/$n"); o=true; [ "$i" = "$l" ] && o=false
    printf '%s{"name":"%s","full_name":"%s","versions":{"stable":"%s"},"installed":[{"version":"%s","installed_on_request":true}],"outdated":%s,"pinned":false}' "$s" "$n" "$n" "$l" "$i" "$o"; s=,; done
  printf ']}';;
upgrade) f="$D/cellar/$2"; ${body};;
esac`);
	return Object.keys(installed).map((n): Candidate => ({ id: `brew:${n}`, provider: "brew", ref: n, name: n, kind: "package", identity: `tool:${n}`, data: { type: "formula", name: n } }));
}

async function updateAll(cands: Candidate[]): Promise<Job[]> {
	const items = engine.add(cands);
	await idle();
	const r = engine.batch("update", items, "you", "Update", undefined, (it) => it.state.latest)!;
	const jobs = engine.jobsOf(r);
	await idle();
	return jobs;
}

test("Homebrew: every update of a batch is verified against what's installed after it", async () => {
	const jobs = await updateAll(fakeBrew({ one: "1.0.0", two: "2.0.0", tmux: "3.8" }));
	expect(jobs.map((j) => [j.result, j.tone])).toEqual([
		["Updated 1.0.0 → 1.1.0", "success"],
		["Updated 2.0.0 → 2.1.0", "success"],
		["Updated 3.8 → 3.8a", "success"],
	]);
	expect(engine.updates()).toEqual([]);
	expect(engine.item("brew:two")!.state).toMatchObject({ installed: "2.1.0", outdated: false, previous: "2.0.0" });
});

test("an update that exits 0 without updating is never reported as updated", async () => {
	const jobs = await updateAll(fakeBrew({ one: "1.0.0", tmux: "3.8" }, "true"));
	expect(jobs.map((j) => j.tone)).toEqual(["warning", "warning"]);
	expect(jobs[0].result).toBe("Ran without errors, but it's at 1.0.0, not 1.1.0");
	expect(engine.updates().length).toBe(2);
});

test("a command that fails after changing something leaves no stale version behind", async () => {
	const [job] = await updateAll(fakeBrew({ one: "1.0.0" }, 'cp "$D/latest/$2" "$f"; exit 1'));
	expect(job.state).toBe("failed");
	engine.enqueue("check", engine.item("brew:one")!, "you");
	await idle();
	expect(engine.item("brew:one")!.state).toMatchObject({ installed: "1.1.0", outdated: false });
});

test("when only the check afterwards fails, the update isn't called failed", async () => {
	const [job] = await updateAll(fakeBrew({ one: "1.0.0" }, 'cp "$D/latest/$2" "$f"; rm "$D/latest/$2"; printf "#!/bin/sh\\nexit 1\\n" > "$D/bin/new"; chmod +x "$D/bin/new"; mv "$D/bin/new" "$D/bin/brew"'));
	expect(job.state).toBe("done");
	expect(job.tone).toBe("warning");
	expect(job.result).toContain("the result couldn't be checked");
	expect(engine.item("brew:one")!.state.nextAt).toBeLessThan(Date.now() + 11 * 60_000);
});

test("a run where every check failed doesn't say all up to date", () => {
	const job = (state: string) => ({ state, title: "x" }) as unknown as Job;
	const r = { kind: "check" } as Parameters<typeof summarize>[0];
	expect(summarize(r, [job("failed"), job("failed")], engine)).toEqual({ text: "Nothing could be checked · 2 failed", tone: "danger" });
	expect(summarize(r, [job("failed"), job("done")], engine).text).toBe("Checked 2 · all up to date · 1 failed");
});

// ── nvm and npm ───────────────────────────────────────────────────────────
const node = (v: string) => join(dir, "nvm/versions/node", v);
function fakeNvm(alias: string) {
	mkdirSync(join(dir, "nvm/alias"), { recursive: true });
	writeFileSync(join(dir, "nvm/alias/default"), `${alias}\n`);
	writeFileSync(join(dir, "nvm/nvm.sh"), 'nvm() { PATH="$NVM_DIR/versions/node/$2/bin:$PATH"; }\n');
	for (const [v, npm] of [["v24.1.0", "12.2.3"], ["v24.2.0", "11.21.3"]]) {
		for (const [p, version] of [["npm", npm], ["corepack", "0.37.0"]]) {
			mkdirSync(join(node(v), "lib/node_modules", p), { recursive: true });
			writeFileSync(join(node(v), "lib/node_modules", p, "package.json"), JSON.stringify({ version }));
		}
		mkdirSync(join(node(v), "bin"), { recursive: true });
		script(join(node(v), "bin/node"), `sed 's/.*"version":"\\([^"]*\\)".*/\\1/' "$3"`); // node -p <version> <package.json>
		// Like the real one, npm works on the Node that `env node` finds, not on its own.
		script(join(node(v), "bin/npm"), `root=$(dirname "$(dirname "$(command -v node)")")
echo "$root $*" >> '${dir}/npm.log'
[ "$1" = ls ] && cat "$root/lib/node_modules/npm/package.json" | sed 's/.*/{"dependencies":{"npm":&}}/'
[ "$1" = install ] && printf '{"version":"%s"}' "\${3#npm@}" > "$root/lib/node_modules/npm/package.json"
exit 0`);
	}
}
const npmItem = (npm: string): Candidate => ({ id: "npm:npm", provider: "npm", ref: "npm", name: "npm", kind: "package", identity: "npm:npm", data: { name: "npm", npm } });

test("npm packages update in nvm's default Node, not the one from when they were added or Upkeep started", async () => {
	fakeNvm("v24.2.0");
	setLoginPath(`${node("v24.1.0")}/bin:${dir}/bin:/usr/bin:/bin`); // read before the default moved
	globalThis.fetch = (async () => Response.json({ version: "12.2.3" })) as unknown as typeof fetch;
	expect(which("npm")).toBe(join(node("v24.2.0"), "bin/npm"));
	const [job] = await updateAll([npmItem(join(node("v24.1.0"), "bin/npm"))]);
	expect(job.result).toBe("Updated 11.21.3 → 12.2.3");
	expect(engine.item("npm:npm")!.data.npm).toBe(join(node("v24.2.0"), "bin/npm"));
	const log = readFileSync(join(dir, "npm.log"), "utf8");
	expect(log).toContain(`${node("v24.2.0")} install -g npm@12.2.3`);
	expect(log).not.toContain(node("v24.1.0"));
});

test("paths follow nvm's default only when they're nvm's and the default is installed", () => {
	fakeNvm("24");
	const nvm = join(dir, "nvm");
	expect(inNvmDefault(join(node("v24.1.0"), "bin"), nvm)).toBe(join(node("v24.2.0"), "bin"));
	expect(inNvmDefault(`${nvm}//versions/node/v24.1.0/bin`, `${nvm}/`)).toBe(join(node("v24.2.0"), "bin"));
	expect(inNvmDefault("/opt/homebrew/bin/npm", nvm)).toBe("/opt/homebrew/bin/npm");
	expect(pathNow()).toBe(`${dir}/bin:/usr/bin:/bin`);
	writeFileSync(join(nvm, "alias/default"), "lts/*\n");
	expect(inNvmDefault(join(node("v24.1.0"), "bin"), nvm)).toBe(join(node("v24.1.0"), "bin"));
});

test("a Node update keeps a newer npm, and only a newer one", async () => {
	fakeNvm("v24.2.0");
	const keep = (to: string, from: string) => run(["/bin/bash", "-c", NVM_KEEP_SCRIPT, "nvm-keep", to, from]);
	expect(await keep("v24.2.0", "v24.1.0")).toMatchObject({ code: 0, out: "Keeping npm 12.2.3\n" });
	expect(readFileSync(join(dir, "npm.log"), "utf8")).toBe(`${node("v24.2.0")} install -g npm@12.2.3\n`);
	writeFileSync(join(node("v24.1.0"), "lib/node_modules/npm/package.json"), '{"version":"11.9.0"}');
	expect(await keep("v24.2.0", "v24.1.0")).toMatchObject({ code: 0, out: "" });
});

test("Node and npm updates never run at the same time", () => {
	const nvm: Candidate = { id: "nvm:default", provider: "nvm", ref: "default", name: "Node.js", kind: "runtime", identity: "tool:node", data: {} };
	const it = (c: Candidate) => ({ ...c, addedAt: 0, policy: "notify", state: { outdated: true, failures: 0, nextAt: 0 } }) as Item;
	const groups = [nvm, npmItem("/x/npm")].map((c) => engine.enqueue("update", it(c), "you", "1")!.group);
	expect(groups).toEqual(["node", "node"]);
	for (const j of engine.jobs) engine.cancel(j.id);
	expect(npmProvider.lock).toBe("node");
});

// ── uv ────────────────────────────────────────────────────────────────────
test("a uv that can't update itself is held back with the reason, not offered", async () => {
	const uv = join(dir, "bin/uv");
	const check = (refusal: string) => {
		script(uv, `[ "$2" = version ] && { echo "uv 0.12.1"; exit 0; }\n${refusal}`);
		const ctx = { run, output: async (a: string[]) => (await run(a)).out, json: async () => ({ tag_name: "0.14.0" }), log: () => {} } as unknown as Ctx;
		return uvProvider.check({ data: { bin: uv, repo: "astral-sh/uv" } } as unknown as Item, ctx);
	};
	expect((await check('echo "error: Self-update is only available for uv binaries installed via the standalone installation scripts." >&2; exit 2')).blocked).toContain("Can't update itself");
	expect((await check("exit 0")).blocked).toBeUndefined();
	expect((await check('echo "error: offline" >&2; exit 2')).blocked).toBeUndefined();
});
