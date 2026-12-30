# Upkeep architecture

Upkeep owns its screens, providers, software-update engine, data schema, migrations, tests and
release packages. Toolbelt owns rendering, plugin package installation, runtime processes and
managed-data recovery. Upkeep's software-update queue is separate from Toolbelt's plugin-package
update manager.

## Runtime and UI

Toolbelt launches the bundled entry with its Bun runtime in an independent process. The plugin
uses the public `@toolbelt/sdk` package and bounded JSON-lines messages over stdin/stdout; stderr
is diagnostic output. UI is a declarative tree rendered by Toolbelt, without plugin browser
JavaScript. The manifest declares format/protocol versions (protocol 3), compatibility,
capabilities, surfaces and agent access. SDK build version is diagnostic rather than an exact
host-version match.

The stable plugin id is `upkeep`. Content screens (tabs) are `monitored` (titled Updates), `discover` and
`activity`; `settings` is a settings screen (`role: "settings"`), shown in ToolBelt's Settings → Plugin settings; the menu bar popover shows Upkeep's lines (below). The former `queue` screen was
removed; running work is the top of Activity. `plugin.ts` (`createUpkeep`) handles lifecycle and
events and connects the SDK to Store and Engine; `index.ts` runs it with the SDK's `dataDir()`. `ui.ts` builds the screen trees, action keys, forms, run cards,
review/bulk/log/history dialogs and the lines.

Each screen's search and filters are an SDK *view*, declared in `VIEWS` (`ui.ts`): Updates has
search and the `kind` filter, Discover search, Activity search and the `what`/`by` filters, all
starting unfiltered. The SDK applies `search`/`filter` events, keeps one view per open instance
and passes it to the screen functions, which render from engine state plus that view and nothing
else. Toolbelt saves the person's view, so Upkeep persists none. Every person's screen (window,
popover, paired devices) shares the `PERSON` instance; AI agents read and act through `agent:…`
instances with views of their own (manifest `agent.access: "act"`). Filter option values (`kind`,
`what`, `by` keys) are the agent-visible view schema: keep them stable.

Every action id the trees and toasts use, and every form, is declared in `ACTIONS`/`FORMS`
(`ui.ts`) with its effect; ToolBelt rejects a tree with an undeclared id and asks the person
before an agent's change as the effect requires. Updates, rollbacks, cancellations and
**Run in Terminal** are `external`; Stop watching (`remove`, `remove-many`) is `destructive`;
checks, scans, watching, skips, pins, settings and recipe saves are `write`; dialogs and
navigation are `view`; a `view` whose label says update (Review & update…, Review them first…)
says in its `describe` that it only opens a dialog, and `update-many` that it leaves out rows
that need their own Update. **Run in Terminal**, the recipe review (`review-recipe`,
`recipe-approve`) and removing a copy (`remove-copy`, `remove-copy-now`) are `agent: false`. Automatic updates are switched on by the confirmed
`auto-updates-on` action, not a form field, so an agent's request always asks. The row's
`update*` id names its confirmation (`updateActionFor`); the handler refuses any id other than
the one `offeredUpdate` gives the row now. Handlers return started run and job ids in the
result's `data` (`{ run, jobs }` or `{ run, job }`), the added recipe's id with whether it was
reviewed, and the ids a batch left out.

Approval previews (`preview.ts`, `onPreview`): every update id, `update-many`, `update-safe`,
`update-now`, `rollback` and the cancels (`cancel`, `run-cancel`, `cancel-dialog-job`) are
declared `preview: true` (`PREVIEWED`). Before the person allows an agent's run, Upkeep describes
it in light Markdown: the item, installed → target version as of the last check (and that the
latest check failed, when it did), and the exact commands the job would run (`commandLine`:
environment, then the arguments as typed) as a code list, with the plan's warnings, password,
app-quit and handoff notes; for Sparkle and Go it says Upkeep only opens the app's updater or the
download page. Batches list which items update together, with their commands, and which are left
out and why (`reviewReason`); cancels say what stops where it is and what won't start. Marks: a
`change` on the row's `installed` cell (from installed to the target or rollback version), on the
`bulk-in` list items when *Review them first…* is open, and on a queued job leaving the queue.
Describing is pure: plans come from the providers' plan step with a context whose commands and
network reads throw (`PURE`), nothing is saved or queued, and in probe mode there's no preview.
It declines with a reason (`{ unavailable }`) for an unknown item, a row that offers a different
or no update, no known newer version, a plan that can't be computed (an unreviewed recipe), nothing
to roll back to, or finished work. Text stays within `PREVIEW_LIMITS` (long lists end "…and n more")
and at most 50 marks.

Events carry their `origin`. An agent's are handled like the person's, recorded with `by:
"agent"` (Activity's "An agent"), and never mark a custom recipe reviewed: such a recipe isn't
checked or run (`runnable`) until the person opens **Review its commands…** and allows it. A
thrown error is the event's result error; for the person it's also a toast.

Dialogs (with their drafts) and run-card dismissal live in plugin memory, per instance: every
person's screen shares the `PERSON` dialog, drawn on the screen it was opened on, and each
agent instance has its own, dropped when that instance closes. Opening, closing and navigation
happen only in `onEvent`. Per-instance `onOpen`/`onClose` track which surfaces the person has
open: a finished run's toast is skipped only when the person is looking at its card (or
following it in their review dialog), so work an agent started still reaches the person.
Toolbelt owns renderer selection, scroll and other immediate UI state.

Every request is a *run* (`Engine.startRun`/`batch`): a scan, "check all", a batch of updates, one
update or one scheduled tick. Its jobs carry the run id, and when the last one ends the engine
summarizes it (`summarize`) and, for runs of several jobs or with quiet checks, records one
`run` audit entry. A scheduled check is *quiet* (`Job.quiet`) when it changes nothing about its
item (same installed and latest version, same block, no earlier failure) or fails with the same
error as last time: it records no `check` entry and its log file is deleted when it ends; the
run entry counts it in `detail.quiet` (`detail.jobs` is the run's size). The
surface that started a run shows a card with its progress and outcome; rows show a pulsing
status dot; the review dialog follows an update it started. When the card isn't in view, a
toast offers **Show**, which uses SDK navigation (allowed by the host only right after a user
event) to open the outcome. A single status function (`statusOf`) decides an item's group, dot
and actions; `reviewReason`/`updateActionFor` keep row confirmations consistent with bulk
eligibility. Scans store a comparison with the previous scan (`ScanDiff`) in `cache/discovered.json`.

Required capabilities are `ui.core`, `ui.action-key`, `ui.split-action`, `ui.lines`, `navigate`
and `lifecycle`; `ui.toast-key` is optional (⌘Z on the skip toast's Undo). ToolBelt 0.20.0 or
newer is required. `toolbelt.json` declares
supported host/Bun ranges, macOS targets and data schema support. The package bundles its
JavaScript dependencies and uses host-provided runtime paths, not sibling checkouts.

## Code ownership

| Location | Responsibility |
| --- | --- |
| `index.ts` | Runs the plugin definition with the SDK's data folder |
| `plugin.ts` | SDK lifecycle, surfaces, per-instance dialogs, event dispatch and review/confirmation flows |
| `preview.ts` | Approval previews: what an agent's update, rollback or cancel would run, without running anything |
| `records.ts` | Per-record history: what each change to Upkeep's own settings did (`ctx.recorded`) and reverting it (`onRevert`) |
| `ui.ts` | Action and form declarations, declarative screens, tables, dialogs, lines and action shortcuts |
| `lib/engine.ts` | Queue, runs and summaries, scan comparison, scheduling, safety policy, update/check/rollback orchestration and audit |
| `lib/store.ts` | Managed JSON files, audit rotation, retention and per-job logs |
| `lib/types.ts` | Items, providers, plans, steps and execution context |
| `lib/exec.ts` | PATH discovery, direct command execution, streaming, timeouts and cancellation |
| `lib/copies.ts` | Tools installed more than once: every copy on the PATH, who manages it and which one runs |
| `lib/nvm.ts` | nvm's folder and current default Node, resolved at use |
| `lib/version.ts`, `lib/notes.ts` | Version/channel policy and release-note parsing |
| `providers/` | Discovery, checks, plans, notes, recipes and provider-specific rollback; `sandbox.ts`: sandbox mode's fakes |
| `lib/sandbox.ts` | Sandbox mode: the fake catalog, the pretend command, recipe confinement, refused commands and no network |
| `migrate.ts`, `lib/migration.ts` | Managed-data initialization/schema compatibility |
| `scripts/build.ts` | SDK validation, bundling, archives and release metadata |
| `test/` | Provider, engine, migration, fake-host plugin and unpacked-package behavior |

## Providers and update safety

Providers cover Homebrew formulae/casks, Sparkle apps, runtimes/tools, global packages, git
clones and custom recipes. Runtime/tool providers include Node through nvm, Bun, Deno, uv,
Rust, Go and Claude Code. Package providers include npm, uv tools, pipx and Cargo installs.
Provider contracts define availability, discovery, checking, planning and recipe descriptions,
with optional notes, channels and rollback. Register a provider in `providers/index.ts` and
keep its version/channel and auth requirements in provider code.

Discovery runs only on request. Watching an item opts it into scheduled checks; notification
is the default policy. Automatic software updates require both the global switch and an item
policy, and still pass item/plan safety checks. Passwords, app interaction and unverified
custom commands are excluded from unattended work. Built-in command steps use argument lists;
custom shell recipes require a matching fingerprint of the commands the user reviewed.

The engine runs at most three jobs concurrently. Item/provider groups serialize conflicting
work. Jobs expose live logs and explicit cancellation. Checks use stored deadlines, interval
jitter and failure backoff. Active startup schedules a first tick after three seconds and
subsequent ticks every 30 seconds; the default item interval is six hours. Jobs are in memory, except
that an update or rollback under way is noted on disk (Recovery, below); settings, items, discovered results (with the last scan comparison), audit and logs persist.
Audit entries may carry an optional `run` id, and runs of several jobs add a `run` entry; both
are additive to schema 1, and older `started` entries are hidden in Activity.

Activity renders the newest rows within a budget (`ACTIVITY_ROWS` rows, `ACTIVITY_ENTRIES`
entries counting each run's items, at most 200 items per run) so its tree stays under the host's
value and frame limits however long the history is; search and filters apply to everything in
memory (the newest 2,000 entries), and a note says when older rows are hidden.
`test/retention.test.ts` validates the tree of a long history with the SDK's `validateTree`.

**Retention** (`Store.prune`, `RETENTION`): on the first tick of an active start and then daily
(`Engine.prune`; never in a probe), the audit log is rewritten atomically without expired
entries. Routine entries go after 7 days: scheduled checks that found everything up to date or
said the same as the item's previous check, and summaries of scheduled check runs that were
all up to date or all quiet. Everything else goes after 90 days. Job logs go when no kept entry
refers to them (logs no entry refers to, such as a running job's, after two days of no
writes); rotated `audit-*.jsonl` files go after 90 days, keeping at most two. Pruning is
idempotent, so an interrupted run is finished by the next.

Tools installed more than once (`lib/copies.ts`) are found from the login PATH by reading folders
and links only, at start and after every run: a command in several folders that is not one file.
macOS's own folders are left out, and so are scripts that only start another copy. The file's
place says who manages it (Cellar, nvm, `node_modules`, rustup…); the first on the PATH runs. A
provider may say how to take a copy away (`removal`, only uv in `~/.local/bin`): the engine offers
it when a managed copy at least as new has all its commands. The `remove` job is the person's
only. It runs the copy that stays before moving the files to the Trash (`/usr/bin/trash`, macOS
15), then stops watching. Scans keep apps sharing a bundle id in `cache/discovered.json` (`apps`).
Items sharing an identity are linked across providers and rechecked after updates. Bulk
eligibility is shared by the UI and event handler. Sparkle compares bundle versions while
showing marketing version plus build number, so a build-only update retains its release notes.
An update plan is shown before execution, and the installed version is checked afterwards.
A provider that caches what's installed implements `invalidate()`; the engine calls it after every
update or rollback command, whatever its outcome, so that check never reads a remembered version.
An unchanged version that is still behind is a warning even when versions don't compare, and a
check that fails after successful commands is reported as unverified, not as a failed update.
nvm's default moves with each Node update, so `lib/nvm.ts` resolves it at use: `pathNow()` and
the npm provider follow it, and `nvm` and `npm` share a `lock` so their jobs never overlap.
Provider rollback is an explicit provider operation; it is not a promise to undo all external
changes or interrupted commands.

## Recovery

- **Files.** `items.json` and `settings.json` are written with a copy (`.bak`), each synced and
  renamed into place. A file that is missing, doesn't parse or isn't the right shape is replaced
  by its copy at start; without a usable copy Upkeep starts empty. Either way the unreadable file
  is renamed to `<file>.damaged-<time>` before anything is written, Activity records it and
  Updates shows a card until the next start.
- **Stopping commands.** Each command leads its own process group (`detached`). Cancel and time
  limits signal the group (SIGTERM, then SIGKILL after 5 seconds), and the job ends, releasing its
  lock, only when the group is gone. An update stopped or failed partway is followed by a check.
- **Interrupted updates.** `cache/running.json` (outside snapshots) names each update or rollback
  before its first command starts, with its process group; if it can't be written, the command
  doesn't run. It's cleared when the job ends. What's left at an active start is checked, never run
  again: the check holds the provider's lock and waits for a command that outlived Upkeep.
  These checks (`Job.recheck`) never start an automatic update. A probe does none of this.

## Lines

`lines(engine)` in `ui.ts` builds what ToolBelt shows for Upkeep in the menu bar popover, on
paired devices and to agents (`ctx.lines`, capability `ui.lines`). `plugin.ts` sends them at
start, wherever it sets the badge, and after each event or revert, only when they changed.

| Line | Urgency | Buttons |
| --- | --- | --- |
| An item with an update that is blocked or needs the password (`engine.needsYou()`), id = item id | `waiting` | Review… (`review`, leaves), Skip this version (`skip`) |
| An item past its end of life, or within 180 days of it, id = item id | `late` when past, else `later` | Review… (`review`, leaves) |
| One line when updates are ready (`bulkUpdatable`), id `safe-updates` | `later` | Review… (`review-safe`, leaves) |

Items being updated or rolled back have no line. No update runs from a line: events with surface
`lines` are handled only for the ids in `LINE_ACTIONS` (`review`, `skip`, `review-safe`), and any
other is refused. `review` and `review-safe` call `navigate("monitored", …)` and open their dialog
for the person's instance on the Updates screen (a dialog is drawn only on the screen it names),
so updating is always the dialog's own button there. `skip` from a line skips the line's item
whatever dialog is open. Every person's skip answers with a toast ("Skipped <name> <version>")
whose Undo sends `unskip` (person only): it puts the skip back through the same code as reverting
the skip's record, refuses if the skip changed since, and records the change; the first record
stays in the history.

## History

ToolBelt keeps snapshots of the data folder and, per change, the records Upkeep reports
(`records.ts`). Upkeep records only changes to its own settings, row by row, with the item's id as
the row (the Updates, Discover and Settings rows name it) and display text, not raw values:

| Change | Record | Revert |
| --- | --- | --- |
| `monitor`, `monitor-many`, `monitor-new`, `recipe-save` | `add` per item started | Stops watching, refused if the item's settings changed since (it would forget them) or it's busy |
| `remove`, `remove-many` | `remove` per item, with its candidate and settings | Watches it again with those settings (and a check), refused if it's watched again already |
| `skip` | Skipped version | Puts the earlier skip back, refused if the skip changed again |
| `pin`, `unpin` | Pinned | Pins or unpins back, refused if Pinned changed again |
| `auto-updates-on` | Allow automatic updates, row `settings` (`rowTitle` "Upkeep settings", so History doesn't read "Row settings") | Turns them off, refused if they're off already. The revert's record carries nothing to revert |
| `auto-updates-off` | Allow automatic updates | None: turning them on asks first (`AUTO_UPDATES_CONFIRM`) |
| `recipe-approve` | Commands: not reviewed → reviewed | None |
| `item` form fields (the item dialog) | The field's label, option labels | None: ToolBelt reverts only its own field records, and those can't find a dialog's form |
| `settings` form fields (Settings screen) | ToolBelt's own records (row `""`) | ToolBelt's generic field revert |

Those actions are declared `revertible: true`; `onRevert` puts the change back as the person (`by:
"you"` in the audit log), reports the reverse change, and throws `InvalidInput` with the reason
when the item or setting moved on since or is gone. Checks, scans, updates, rollbacks, cancels
and Run in Terminal report nothing and aren't revertible: what they did to software can't be put
back. Item ids longer than 256 characters and records past 200 per result are dropped by the SDK.

Snapshots leave out `cache/` (the last scan's results, `cache/discovered.json`, rebuilt by a scan)
and `sandbox/` (sandbox mode's fake software and recipe scratch folder): `HISTORY` in `plugin.ts`.
A restore leaves both as they are, so sandbox mode behaves like a real Mac, whose software a
restore never touches. Restoring brings back settings, items (with their last check's versions,
until the next check), the audit log and job logs. The Settings screen's `RESTORE_NOTE` says so.
`prepare` with reason `restore` is refused while work is queued or running, as for an upgrade.

## Sandbox mode

ToolBelt sets `TOOLBELT_SANDBOX=1` when it is testing Upkeep (a sandboxed plugin development
profile, the browser preview, scratch runs). `lib/sandbox.ts` reads it straight from the
environment (`sandboxed()`), so it needs no newer SDK. Then:

- `providers()` (`providers/index.ts`) returns `SANDBOX_PROVIDERS` (`providers/sandbox.ts`)
  instead of `PROVIDERS`: fakes with the real ids and labels (Homebrew, Sparkle apps, Node.js,
  Bun, npm) over a fake catalog (`CATALOG`), saved in `<data>/sandbox/world.json`, plus the real
  custom-recipe provider. They discover, check, write release notes and plan from that catalog; a
  Sparkle app's plan is a hand-off, as for real. Items not in the catalog check as blocked.
- `run()` in `lib/exec.ts` sends every command through `sandboxRun`: the plans' pretend command
  (`upkeep-sandbox install|open …`) runs in-process, prints progress, can be cancelled and changes
  only the catalog; a custom recipe (`/bin/zsh -c …`) runs under `/usr/bin/sandbox-exec` in
  `<data>/sandbox/scratch` (also its HOME and TMPDIR, PATH `/usr/bin:/bin`) with no network, no
  writes outside it and only programs from `/bin` and `/usr/bin`; anything else (package managers,
  `pmset`, `codesign`, `osascript`, the login shell) is refused with exit 126 without running.
  Without `sandbox-exec` recipes don't run. `initPath` starts no login shell.
- The engine's fetches throw (`noNetwork`), and `index.ts` replaces `fetch` with one that throws.
- `page()` (`ui.ts`) starts every screen's summary with "Sandbox: fake software".

Everything else (screens, safety rules, approvals, previews, audit, rollback) is the real code.

## Data and lifecycle

The SDK's `dataDir()` resolves the directory Toolbelt supplies through `TOOLBELT_DATA_DIR`.
Store keeps `items.json`, `settings.json`, `cache/discovered.json` (the last scan; earlier
versions kept `discovered.json` at the top, read until the next scan replaces it), append-only/rotated `audit.jsonl`
and `logs/<job>.log` there. JSON state writes use temporary files and rename. The engine creates
its password-rejection helper in this managed directory. Package files remain immutable.

Schema 1 uses this file layout. `migrate.ts` calls the SDK migration helper and validates the
requested source/target schemas. Initialization and schema 1→1 are no-ops; unsupported schemas
fail. Toolbelt snapshots managed data, runs migration on a staged copy, probes the candidate,
promotes code/data and commits the active selection after readiness. A failed candidate can
return to the matching code/data selection. These directory operations do not roll back real
apps, tools, repositories or services updated by Upkeep.

`TOOLBELT_LIFECYCLE_MODE=probe` suppresses login-shell startup, scheduling, queue submission and
event handling. A staged candidate can become ready and render its data without checking or
changing external software. Active startup initializes PATH and starts the normal scheduler.

The SDK prepare hook delegates to `Engine.prepareShutdown()`. Any queued or running operation
returns a busy result without cancelling it. Once idle, preparation freezes queue submission
and stops both scheduling timers. The host can then stop the process and safely change the
managed package/data selection. A user can wait for work to finish or explicitly cancel it;
an upgrade itself never cancels real software work.

## Distribution and verification

`toolbelt.json` is the source manifest; the build rewrites its entry to bundled `index.js` and
includes bundled `migrate.js` and `NOTICE`. Per-target `.tar.gz` archives, checksum sidecars and
`toolbelt-release.json` are produced in `dist/`. The descriptor binds source commit, identity,
version, target filenames, sizes and hashes. GitHub release assets are the distribution source;
Toolbelt performs no dependency installation or plugin source build.
The build is local-only. [Release commands](releases.md) prepare a version PR; merging it authorizes CI publication after validation.

Tests use temporary homes, scratch-file recipes and fixture feeds. They cover policy/auth
boundaries, provider parsing, Sparkle builds/notes, queue/cancel/persistence, migration rejection,
safe shutdown and inert probe behavior. Package tests unpack real archives outside the source
checkout and exercise protocol readiness, validated screens, actions, migration and restart
without ambient dependencies, plus SDK-applied search/filters, event results, independent agent
instances, an agent's unreviewed recipe and a declined preview that sends nothing else. `test/plugin.test.ts` runs the plugin under the SDK's
`fakeHost` (declarations, rendered ids, result data, the update-id check, confirmations,
per-instance dialogs and toasts, and approval previews through `preview()`: text, marks, declines,
limits, and that nothing is sent, run or changed while describing) with a fake provider.
`test/records.test.ts` covers the records each settings change reports, reverts and their refusals,
the `history` exclusions and the scan cache's location. Visual and keyboard checks use the standalone Plugin Tester with
its production renderer and isolated profiles.
