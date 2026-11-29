// Approval previews: before the person allows an agent's update, rollback or cancel, Upkeep
// says what it would do — the item, from → to, and the exact commands as the job would run them —
// and marks the version that changes. Describing is pure: plans come from the providers' plan
// step with a context that refuses every command and network read, nothing is saved or queued,
// and what Upkeep knows comes from the last check ("as of the last check").
import { PREVIEW_LIMITS, relative, type EventInfo, type PreviewMark, type PreviewResult } from "@toolbelt/sdk";
import { bulkUpdatable, hasUpdate, type Engine, type Job } from "./lib/engine";
import { quote, show } from "./lib/exec";
import type { Ctx, Item, Plan, Step } from "./lib/types";
import { provider } from "./providers";
import { offeredUpdate, reviewReason, UPDATE_IDS, type Dialogs } from "./ui";

/** The actions Upkeep describes before an agent's run is allowed (declared `preview: true`). */
export const PREVIEWED = new Set([...UPDATE_IDS, "update-many", "update-safe", "update-now", "rollback", "cancel", "run-cancel", "cancel-dialog-job"]);

const refuse = () => {
	throw new Error("describing a change runs no commands and reads nothing from the network");
};
/** A provider context for plans while describing: any command or network read fails. */
const PURE: Ctx = { run: refuse, output: refuse, json: refuse, text: refuse, log: () => {} };

/** A command as the job runs it: its environment, then the arguments as you'd type them. */
export const commandLine = (s: Step) => [...Object.entries(s.env ?? {}).map(([k, v]) => `${k}=${quote(v)}`), show(s.argv)].join(" ");

/** Inline Markdown code that holds any text, backticks included. */
export function code(text: string): string {
	const ticks = Math.max(0, ...(text.match(/`+/g) ?? []).map((t) => t.length)) + 1;
	const fence = "`".repeat(ticks);
	const pad = text.startsWith("`") || text.endsWith("`") ? " " : "";
	return `${fence}${pad}${text}${pad}${fence}`;
}
/** Text that Markdown shows as written. */
const esc = (s: string) => s.replace(/([\\`*_[\]<>#])/g, "\\$1");
const name = (it: Item) => `**${esc(it.name)}**`;
const short = (s: string) => (s.length > PREVIEW_LIMITS.value ? `${s.slice(0, PREVIEW_LIMITS.value - 1)}…` : s);
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** Each command as a Markdown list item, in the order they run. */
const commands = (steps: Step[]) => steps.map((s) => `- ${code(commandLine(s))}${s.cwd ? ` (in ${code(s.cwd)})` : ""}`).join("\n");
/** One line for an item in a list: commands joined in order. */
const inline = (steps: Step[]) => steps.map((s) => code(commandLine(s))).join(", then ");

/** "as of the last check 2 hours ago", and a warning when the newest check failed. */
function asOf(it: Item): string {
	const s = it.state;
	const at = s.checkedAt ? `as of the last check ${relative(s.checkedAt)}` : "as of the last check";
	return s.error ? `${at} (the most recent check failed: ${esc(s.error.slice(0, 200))})` : at;
}

const versionMark = (it: Item, to: string, note?: string): PreviewMark => ({ kind: "change", row: it.id, column: "installed", from: short(it.state.installed ?? "?"), to: short(to), ...(note && { note: short(note) }) });

/** Keeps text within the limit: list lines are dropped from the end, with how many are left out. */
function fit(head: string, lines: string[], tail = ""): string {
	const room = PREVIEW_LIMITS.text - head.length - tail.length - 40;
	const kept: string[] = [];
	let used = 0;
	for (const l of lines) {
		if (used + l.length + 1 > room) break;
		kept.push(l);
		used += l.length + 1;
	}
	const more = lines.length - kept.length;
	const list = [...kept, ...(more ? [`- …and ${more} more`] : [])].join("\n");
	return [head, list, tail].filter(Boolean).join("\n\n").slice(0, PREVIEW_LIMITS.text);
}

/** What an update of one item does, from its plan. */
function updateText(it: Item, target: string, plan: Plan): string {
	const from = code(it.state.installed ?? "?");
	const via = it.provider === "custom" ? "its recipe's own command" : esc(provider(it.provider)?.label ?? it.provider);
	const parts: string[] = [];
	if (plan.handoff) {
		parts.push(`Doesn't install ${name(it)} itself: it opens ${it.provider === "go" ? "Go's download page" : `${name(it)}'s own updater`}, which offers ${code(target)} (installed: ${from}), ${asOf(it)}. Runs:`);
		parts.push(commands(plan.steps));
		parts.push(esc(plan.handoff));
	} else {
		parts.push(`Updates ${name(it)} from ${from} to ${code(target)} with ${via}, ${asOf(it)}. Runs, in order:`);
		parts.push(commands(plan.steps));
		// A recipe's warning says the same as this line, so it replaces the plan's warnings.
		if (plan.unverified) parts.push("*Your own command, run in a shell exactly as you reviewed it. Upkeep can't vouch for it.*");
		if (plan.needsAuth) parts.push("*Needs the administrator password: a macOS dialog from Upkeep asks for it, and it goes straight to sudo.*");
		if (plan.app) parts.push(`*Asks ${esc(plan.app.name)} to quit first if it's running (it may ask to save).*`);
		if (!plan.unverified) for (const w of plan.warnings) parts.push(esc(w));
		parts.push(`Afterwards Upkeep checks the installed version${plan.app ? " and the app's signature" : ""}.`);
	}
	return parts.join("\n\n");
}

/** Describes updating one item to its newest known version (its plan computed without running anything). */
async function single(engine: Engine, it: Item, mark: boolean): Promise<PreviewResult> {
	const target = it.state.latest;
	if (!target) return { unavailable: `Upkeep doesn't know a newer version of ${it.name} yet: check it first.` };
	let plan: Plan;
	try {
		plan = await engine.plan(it, target, PURE);
	} catch (e) {
		return { unavailable: `Upkeep couldn't work out the commands for ${it.name}: ${(e as Error).message}` };
	}
	return { text: fit(updateText(it, target, plan), []), marks: mark ? [versionMark(it, target, plan.handoff ? `if it's installed in ${it.name}'s updater` : undefined)] : [] };
}

/** Describes several items updating as one run: which update together (with their commands) and which are left out. */
async function many(engine: Engine, chosen: Item[], intro: string, notUpdating: Item[], mark: (it: Item, to: string) => PreviewMark | null): Promise<PreviewResult> {
	const together = chosen.filter(bulkUpdatable);
	const left = chosen.filter((i) => !bulkUpdatable(i));
	const lines: string[] = [];
	const marks: PreviewMark[] = [];
	for (const it of together) {
		const target = it.state.latest!;
		let plan: Plan;
		try {
			plan = await engine.plan(it, target, PURE);
		} catch (e) {
			return { unavailable: `Upkeep couldn't work out the commands for ${it.name}: ${(e as Error).message}` };
		}
		lines.push(`- ${name(it)} ${code(it.state.installed ?? "?")} → ${code(target)}: ${inline(plan.steps)}`);
		const m = mark(it, target);
		if (m && marks.length < PREVIEW_LIMITS.marks) marks.push(m);
	}
	const out = [...left.map((it) => `- ${name(it)}: left out (${esc(reviewReason(it) ?? "needs review")}); it needs its own Update`), ...notUpdating.map((it) => `- ${name(it)}: left out (no update to install)`)];
	const head = together.length
		? `${intro} ${together.length === 1 ? "1 item updates" : `${together.length} items update together`} as one run, ${together.length === 1 ? "one job" : "one job each"}, as of the last check:`
		: `${intro} none can update together, so nothing would update.`;
	const tail = together.length ? "Each job runs its commands, then Upkeep checks the installed version." : "";
	return { text: fit(head, [...lines, ...out], tail), marks };
}

/** What cancelling a job stops: nothing yet, or its commands where they are. */
async function cancelLine(engine: Engine, j: Job): Promise<string> {
	const it = j.itemId ? engine.item(j.itemId) : undefined;
	const what = it ? name(it) : esc(j.title);
	if (j.state === "queued") return `- ${what}: waiting, so it won't start; nothing of it has run`;
	if (j.type === "check" || j.type === "scan") return `- ${what}: ${j.type === "scan" ? "the scan" : "the check"} stops; it only reads, so nothing changes`;
	let steps: Step[] = [];
	if (it && j.type === "update") steps = await engine.plan(it, j.target ?? it.state.latest ?? "", PURE).then((p) => p.steps).catch(() => []);
	if (it && j.type === "rollback" && it.state.previous) steps = provider(it.provider)?.rollback?.(it, it.state.previous)?.steps ?? [];
	const versions = it && j.type === "update" ? ` (${code(it.state.installed ?? "?")} → ${code(j.target ?? it.state.latest ?? "?")})` : "";
	return `- ${what}${versions}: running now; Upkeep stops ${steps.length ? inline(steps) : "its command"} where it is. A half-run command can't be undone`;
}

async function cancelText(engine: Engine, jobs: Job[], title: string): Promise<PreviewResult> {
	const live = jobs.filter((j) => j.state === "queued" || j.state === "running");
	if (!live.length) return { unavailable: "That work has already finished." };
	const done = jobs.length - live.length;
	const lines = await Promise.all(live.sort((a, b) => (a.state === "running" ? 0 : 1) - (b.state === "running" ? 0 : 1)).map((j) => cancelLine(engine, j)));
	const tail = done ? `${plural(done, "job")} already finished ${done === 1 ? "stays" : "stay"} as ${done === 1 ? "it is" : "they are"}: cancelling undoes nothing.` : "Cancelling undoes nothing that already ran.";
	return { text: fit(`Stops ${title}:`, lines, tail), marks: [] };
}

/** `onPreview`: what an agent's update, rollback or cancel would do, or why Upkeep can't say. */
export async function describe(engine: Engine, dialogs: Dialogs, name_: string, payload: any, event: EventInfo): Promise<PreviewResult> {
	const rowId: string | undefined = payload?.rowId;
	const it = rowId ? engine.item(rowId) : undefined;
	const dialog = dialogs.get(event.instance);

	if (UPDATE_IDS.has(name_)) {
		if (!it) return { unavailable: "That item isn't watched any more." };
		const offered = offeredUpdate(engine, it);
		if (!offered) return { unavailable: `${it.name} has no update to start now (${hasUpdate(it) ? (it.state.blocked ?? "it's already updating") : "it's up to date, pinned or the version is skipped"}).` };
		if (offered !== name_) return { unavailable: `${it.name} now offers a different update (${offered}); read the screen again.` };
		return single(engine, it, true);
	}
	switch (name_) {
		case "update-now": {
			if (dialog?.kind !== "review") return { unavailable: "The review dialog isn't open on this screen." };
			const r = engine.item(dialog.review.itemId);
			if (!r || !r.state.outdated) return { unavailable: "There's no update to start now." };
			return single(engine, r, false);
		}
		case "update-many": {
			const ids: string[] = Array.isArray(payload?.rowIds) ? payload.rowIds : [];
			const items = ids.map((id) => engine.item(id)).filter((i): i is Item => !!i);
			if (!items.length) return { unavailable: "None of the selected rows is a watched item." };
			const chosen = items.filter(hasUpdate);
			return many(engine, chosen, `Of the ${plural(items.length, "selected item")},`, items.filter((i) => !hasUpdate(i)), (i, to) => versionMark(i, to));
		}
		case "update-safe": {
			const updates = engine.updates();
			if (!updates.length) return { unavailable: "Nothing has an update right now." };
			// From the "Review them first…" dialog, its list shows the changes; from the toolbar, the text does.
			const inDialog = dialog?.kind === "bulk";
			return many(engine, updates, `Of the ${plural(updates.length, "update")} known,`, [], (i, to) => (inDialog ? { kind: "change", list: "bulk-in", item: i.id, from: short(i.state.installed ?? "?"), to: short(to) } : null));
		}
		case "rollback": {
			if (!it) return { unavailable: "That item isn't watched any more." };
			const to = it.state.previous;
			const plan = to ? provider(it.provider)?.rollback?.(it, to) : null;
			if (!to || !plan) return { unavailable: `Upkeep has nothing to roll ${it.name} back to.` };
			const text = [`Rolls ${name(it)} back from ${code(it.state.installed ?? "?")} to ${code(to)}, the version before the last update. Runs, in order:`, commands(plan.steps), ...plan.warnings.map(esc), "Afterwards Upkeep checks the installed version."].join("\n\n");
			return { text: fit(text, []), marks: [versionMark(it, to)] };
		}
		case "cancel": {
			const j = rowId ? engine.jobs.find((x) => x.id === rowId) : undefined;
			if (!j) return { unavailable: "That job has already finished or isn't known." };
			const r = await cancelText(engine, [j], `**${esc(j.title)}**`);
			if (r && "text" in r) r.marks = [j.state === "queued" ? { kind: "remove", row: j.id, note: "leaves the queue" } : { kind: "change", row: j.id, from: "Running", to: "Cancelled" }];
			return r;
		}
		case "run-cancel": {
			const run = rowId ? engine.getRun(rowId) : undefined;
			if (!run || run.endedAt) return { unavailable: "That run has already finished." };
			return cancelText(engine, engine.jobsOf(run), `**${esc(run.title)}**`);
		}
		case "cancel-dialog-job": {
			const id = dialog?.kind === "review" ? dialog.review.jobId : dialog?.kind === "log" ? dialog.jobId : undefined;
			const j = id ? engine.jobs.find((x) => x.id === id) : undefined;
			if (!j) return { unavailable: "No running job is open in this dialog." };
			return cancelText(engine, [j], `**${esc(j.title)}**`);
		}
	}
	return null;
}
