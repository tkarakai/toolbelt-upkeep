// Sandbox mode's providers (lib/sandbox.ts): the same ids and labels as the real ones, so the
// screens, safety rules and Sparkle hand-off behave as they do for real, but they discover,
// check and update only the fake catalog. Custom recipes stay, confined to the scratch folder.
import { compare } from "../lib/version";
import { tilde } from "../lib/exec";
import { fakeCandidate, fakeSoftware, SANDBOX_TOOL, world, type FakeSoftware } from "../lib/sandbox";
import type { Check, Item, Note, Plan, Provider } from "../lib/types";
import { customProvider } from "./custom";

const UPDATE_COMMAND: Record<string, (s: FakeSoftware) => string> = {
	brew: (s) => (s.data.type === "cask" ? `brew upgrade --cask --greedy ${s.ref}` : `brew upgrade ${s.ref}`),
	sparkle: (s) => `open ${s.ref}`,
	node: () => "nvm install --reinstall-packages-from=current",
	bun: () => "bun upgrade",
	uv: () => "uv self update",
	npm: (s) => `npm install -g ${s.ref}@latest`,
};

const install = (s: FakeSoftware, version: string, label: string): Plan["steps"][number] => ({
	argv: [SANDBOX_TOOL, "install", s.provider, s.ref, version],
	label: `Sandbox: pretend ${label}`,
	timeoutMs: 5 * 60_000,
});

function fakeProvider(id: string, label: string, serial = false): Provider {
	const software = (item: Item) => {
		const s = fakeSoftware(id, item.ref);
		if (!s) throw new Error(`Sandbox: ${item.name} isn't in the fake catalog`);
		return s;
	};
	return {
		id,
		label,
		serial,
		available: async () => true,
		discover: async () => Object.values(world()).filter((s) => s.provider === id).map(fakeCandidate),
		async check(item): Promise<Check> {
			const s = fakeSoftware(id, item.ref);
			if (!s) return { blocked: "Not in the sandbox's fake catalog" };
			const latest = s.versions.at(-1)!;
			return { installed: s.installed, latest, outdated: compare(latest, s.installed) > 0, ...(s.blocked && { blocked: s.blocked }) };
		},
		async notes(item, from, to): Promise<Note[]> {
			const s = software(item);
			return s.versions
				.filter((v) => compare(v, from) > 0 && compare(v, to) <= 0)
				.reverse()
				.map((version) => ({ version, body: `- Sandbox release notes for ${s.name} ${version}: fixes and improvements (fake).` }));
		},
		async plan(item, target): Promise<Plan> {
			const s = software(item);
			if (s.handoff)
				return { steps: [{ argv: [SANDBOX_TOOL, "open", id, s.ref], label: `Sandbox: pretend ${UPDATE_COMMAND[id]!(s)}` }], handoff: `Opens ${s.name}'s own updater (pretend). It installs the update itself`, warnings: [] };
			return { steps: [install(s, target, UPDATE_COMMAND[id]!(s))], warnings: [] };
		},
		removal(item) {
			const s = fakeSoftware(id, item.ref);
			return s?.path && s.blocked ? { files: [s.path], step: { argv: [SANDBOX_TOOL, "trash", id, s.ref], label: `Sandbox: pretend to move ${tilde(s.path)} to the Trash`, timeoutMs: 60_000 } } : null;
		},
		rollback(item, to) {
			const s = fakeSoftware(id, item.ref);
			if (!s || s.handoff || !s.versions.includes(to)) return null;
			return { steps: [install(s, to, `install ${s.ref} ${to}`)], warnings: [] };
		},
		recipe: (item) => {
			const s = fakeSoftware(id, item.ref);
			return { check: "Sandbox: reads Upkeep's fake catalog; nothing on this Mac", update: s ? `Sandbox: pretends ${UPDATE_COMMAND[id]!(s)}` : "Sandbox: not in the fake catalog" };
		},
	};
}

/** What Upkeep uses instead of `PROVIDERS` in sandbox mode, in Discover's order. */
export const SANDBOX_PROVIDERS: Provider[] = [
	fakeProvider("brew", "Homebrew", true),
	fakeProvider("sparkle", "Sparkle apps"),
	fakeProvider("node", "Node.js (nvm)"),
	fakeProvider("bun", "Bun"),
	fakeProvider("uv", "uv"),
	fakeProvider("npm", "npm (global)"),
	customProvider,
];
