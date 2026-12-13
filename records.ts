// Per-record history: what each change to Upkeep's own settings did, row by row (`ctx.recorded`),
// and putting a change back later (`onRevert`). See docs/architecture.md, "History".
//
// Only Upkeep's own settings are recorded: what it watches, each item's skip and pin, automatic
// updates and recipe reviews (item dialog edits are recorded too, but can't be reverted: ToolBelt
// reverts only its own form-field records). The Settings screen's form fields need nothing here:
// ToolBelt records them and puts them back itself. Checks, scans, updates, rollbacks and
// cancellations are never recorded: reverting can't undo what they did to software on this Mac.
import { InvalidInput, type Context, type RecordChange, type RevertRecord } from "@toolbelt/sdk";
import type { By, Engine } from "./lib/engine";
import { POLICY_LABEL, type Candidate, type Item, type Policy } from "./lib/types";
import { provider } from "./providers";

/** The row of a change to Upkeep-wide settings that aren't form fields (automatic updates). */
export const SETTINGS_ROW = "settings";
/** What History calls that row: no screen has a row named `settings` (`rowTitle`, SDK 0.22.0). */
export const SETTINGS_TITLE = "Upkeep settings";

/** What an item's own settings are: what reverting "started watching" compares and "stopped watching" puts back. */
type ItemSettings = Pick<Item, "policy" | "channel" | "intervalHours" | "pinned" | "skip" | "reviewed">;
const settingsOf = (it: Item): ItemSettings => ({ policy: it.policy, channel: it.channel, intervalHours: it.intervalHours, pinned: it.pinned, skip: it.skip, reviewed: it.reviewed });
const same = (a: ItemSettings, b: ItemSettings) => (Object.keys(a) as (keyof ItemSettings)[]).every((k) => (a[k] ?? null) === (b[k] ?? null)) && (Object.keys(b) as (keyof ItemSettings)[]).every((k) => (a[k] ?? null) === (b[k] ?? null));

/** What reverting a record does, in its `revert` payload. */
export type Revert =
	/** Started watching: stop, unless its settings changed since. */
	| { unwatch: ItemSettings }
	/** Stopped watching: watch it again with these settings. */
	| { watch: Candidate; settings: ItemSettings }
	/** Skipped a version: put the skip back. */
	| { skip: string | null; was: string | null }
	/** Pinned or unpinned. */
	| { pinned: boolean; was: boolean }
	/** Turned automatic updates on: turn them off. */
	| { autoUpdates: false };

const onOff = (v: boolean) => (v ? "on" : "off");
const titled = (it: Pick<Item, "name" | "provider">) => `${it.name} (${provider(it.provider)?.label ?? it.provider})`;
const quoted = (it: Item) => `“${it.name}”`;

// ── what each change reports ─────────────────────────────────────────────

/** Started watching an item (Discover, or an added recipe): reverting stops watching it. */
export const watched = (it: Item): RecordChange => ({ row: it.id, kind: "add", to: titled(it), revert: { unwatch: settingsOf(it) } satisfies Revert });

/** Stopped watching an item: reverting watches it again with the settings it had. */
export function unwatched(it: Item): RecordChange {
	const { state, addedAt: _, policy: _p, channel: _c, intervalHours: _i, pinned: _n, skip: _s, reviewed: _r, ...candidate } = it;
	return { row: it.id, kind: "remove", from: titled(it), revert: { watch: { ...candidate, installed: state.installed }, settings: settingsOf(it) } satisfies Revert };
}

export const skipped = (it: Item, was: string | undefined, to: string | undefined): RecordChange => ({
	row: it.id,
	field: "Skipped version",
	from: was ?? "none",
	to: to ?? "none",
	revert: { skip: was ?? null, was: to ?? null } satisfies Revert,
});

export const pinned = (it: Item, was: boolean, to: boolean): RecordChange => ({ row: it.id, field: "Pinned", from: onOff(was), to: onOff(to), revert: { pinned: was, was: to } satisfies Revert });

/**
 * Automatic updates switched. Only turning them on can be reverted (back to off): turning them on
 * asks first, from Settings, never from a revert. So the record of a revert that turned them off
 * carries nothing to revert.
 */
export const autoUpdates = (to: boolean, revertible = true): RecordChange => ({
	row: SETTINGS_ROW,
	rowTitle: SETTINGS_TITLE,
	field: "Allow automatic updates",
	from: onOff(!to),
	to: onOff(to),
	...(to && revertible ? { revert: { autoUpdates: false } satisfies Revert } : {}),
});

/** The person reviewed a recipe's commands. Not revertible: un-reviewing them isn't a setting. */
export const recipeReviewed = (it: Item, was: boolean): RecordChange => ({ row: it.id, field: "Commands", from: was ? "changed since reviewed" : "not reviewed", to: "reviewed" });

/** The item dialog's fields as it shows them: option labels, not values. */
export function itemFieldText(engine: Engine, it: Item, field: string, value: unknown): string {
	if (field === "policy") return POLICY_LABEL[value as Policy] ?? String(value);
	if (field === "channel") return provider(it.provider)?.channels?.(it).find((c) => (c.value || "stable") === value)?.label ?? String(value);
	if (field === "interval") return value === "default" || value === undefined ? `Default (${engine.settings.intervalHours} h)` : String(value) === "168" ? "week" : `${value} h`;
	if (field === "pinned") return onOff(!!value);
	return String(value);
}

const ITEM_FIELD_LABEL: Record<string, string> = { policy: "When there's an update", channel: "Channel", interval: "Check every", pinned: "Pinned" };

/** An item field's value as the dialog's form holds it. */
export function itemFieldValue(it: Item, field: string): unknown {
	if (field === "policy") return it.policy;
	if (field === "channel") {
		const channels = provider(it.provider)?.channels?.(it);
		return it.channel ?? (channels?.[0].value || "stable");
	}
	if (field === "interval") return String(it.intervalHours ?? "default");
	if (field === "pinned") return !!it.pinned;
	return undefined;
}

/**
 * An item dialog edit, named by the item (ToolBelt's own record would name no row: the dialog
 * isn't a row's details). Not revertible: ToolBelt reverts only its own field records, and those
 * can't find a dialog's form. Undefined when the value didn't change.
 */
export function itemField(engine: Engine, it: Item, field: string, was: unknown, value: unknown): RecordChange | undefined {
	const label = ITEM_FIELD_LABEL[field];
	if (!label) return undefined;
	const from = itemFieldText(engine, it, field, was);
	const to = itemFieldText(engine, it, field, value);
	return from === to ? undefined : { row: it.id, field: label, from, to };
}

/**
 * Puts an item's skip back to what it was before a change (a revert from history, or the Undo of
 * the toast that answered a skip), and records that as a change of its own. Refused when the skip
 * changed again since.
 */
export function unskip(engine: Engine, it: Item, r: Extract<Revert, { skip: string | null }>, c: Context, how: "reverted" | "undone"): void {
	if ((it.skip ?? null) !== r.was) throw new InvalidInput(`${quoted(it)}'s Skipped version changed again since.`);
	engine.update(it.id, { skip: r.skip ?? undefined }, r.skip ? `Skipped version ${r.skip} (${how})` : `Offers version ${r.was} again (${how})`, "you");
	c.recorded(skipped(it, r.was ?? undefined, r.skip ?? undefined));
}

// ── putting a change back ────────────────────────────────────────────────

/** `onRevert`: puts one record back as the person, or refuses with why. Nothing outside Upkeep's settings changes. */
export function revert(engine: Engine, record: RevertRecord, c: Context): void {
	const r = record.revert as Revert;
	const by: By = "you";
	const it = engine.item(record.row);
	if (!r || typeof r !== "object") throw new InvalidInput("This change can't be reverted.");

	if ("autoUpdates" in r) {
		if (!engine.settings.autoUpdates) throw new InvalidInput("Automatic updates are already off.");
		engine.setSettings({ autoUpdates: false }, by);
		return void c.recorded(autoUpdates(false));
	}
	if ("watch" in r) {
		if (it) throw new InvalidInput(`${quoted(it)} is watched again already.`);
		const [added] = engine.add([r.watch], { ...r.settings }, by);
		if (!added) throw new InvalidInput(`${r.watch.name} can't be watched again.`);
		return void c.recorded(watched(added));
	}
	const name = record.row;
	if (!it) throw new InvalidInput(`${name} isn't watched any more.`);
	if ("unwatch" in r) {
		if (!same(settingsOf(it), r.unwatch)) throw new InvalidInput(`${quoted(it)}'s settings changed since Upkeep started watching it: use Stop watching instead.`);
		if (engine.jobs.some((j) => j.itemId === it.id && (j.state === "queued" || j.state === "running"))) throw new InvalidInput(`${quoted(it)} is being checked or updated: try again when that's done.`);
		engine.remove(it.id, by);
		return void c.recorded(unwatched(it));
	}
	if ("skip" in r) return unskip(engine, it, r, c, "reverted");
	if ("pinned" in r) {
		if (!!it.pinned !== r.was) throw new InvalidInput(`${quoted(it)}'s Pinned changed again since.`);
		engine.update(it.id, { pinned: r.pinned }, r.pinned ? `Pinned at ${it.state.installed} (reverted)` : "Unpinned (reverted)", by);
		return void c.recorded(pinned(it, r.was, r.pinned));
	}
	throw new InvalidInput("This change can't be reverted.");
}
