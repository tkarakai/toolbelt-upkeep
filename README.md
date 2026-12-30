# Toolbelt Upkeep

Upkeep keeps the apps, runtimes, packages and git clones you choose up to date. It is an
independently packaged macOS plugin for [Toolbelt](https://github.com/tkarakai/toolbelt).

## Use

In Toolbelt's plugin manager, enter `tkarakai/toolbelt-upkeep`, review the release and publisher,
and approve execution. Select a release tag or enable prereleases when installing a prerelease.
Toolbelt downloads the ready-to-run archive and manages installation, updates and removal.
Plugin code runs with your user privileges; process isolation is not a security sandbox.

- **Updates** groups what you watch by what needs doing (needs you, ready, review first, up to
  date, held back). **Update** is one click; **Review & update…** beside it shows commands and
  release notes first. Progress shows on the row, in a card at the top and in the review dialog,
  and every run ends with one summary of what changed.
- **Discover** scans only when asked and shows what's new, gone or changed since the last scan,
  including watched items it no longer finds. Stop watching never uninstalls software.
  It also lists tools and apps installed more than once, and which copy runs.
- **Activity** shows what's running now (live logs, cancellation) above the audit history, one
  entry per run with its items inside. Scheduled checks that change nothing are summarized
  without logs; routine entries are kept for 7 days, everything else for 90.
- **Settings** controls checking, automatic-update policy, discovery folders and custom recipes.
- **In ToolBelt's menu bar popover** (and "For you" on a paired device) Upkeep lists what it has
  for you: each update that is blocked or needs your password (**Review…**, **Skip this
  version**), software at or near its end of life (**Review…**), and one line when safe updates
  are ready (**Review…**). Review… opens the Updates screen with the review dialog; no update
  starts from the popover. Skipping there says what it skipped, with **Undo**.

Search and filters are the same on every screen and ToolBelt remembers them. AI agents can read
Upkeep through ToolBelt, each with its own search and filters, and act on it as you would, in a
screen and dialogs of their own. ToolBelt asks you first: every update, rollback, cancellation
and Stop watching asks each time, and other changes ask unless you let that agent make changes
for a while. Before you allow an update, rollback or cancellation, Upkeep says in ToolBelt's
approval what it would do: the item, from and to which version, and the exact commands it would
run (or that it only opens the app's own updater), and View details marks the version that
changes. Turning on automatic updates always asks. A custom recipe an agent adds doesn't run
until you review its commands (**Review its commands…** on its row). Activity shows what an agent
started as "An agent".

A fresh installation watches nothing. Items default to notify-only and automatic updates are
off globally. Passwords, app quitting and custom commands require attention. Custom commands
must be reviewed and never run automatically. Bulk updates exclude items requiring individual
review, including apps, major upgrades, blocked/auth-required items, pins and skipped versions.

ToolBelt's History keeps what each change to Upkeep's settings did, item by item: starting and
stopping watching, skipped versions, pins, automatic updates on or off, recipe reviews, each
item's settings and the Settings screen's options. Revert puts a change back, as you: stopping
watching comes back with the item's settings, Settings' options go back to what they were, and
turning automatic updates on goes back to off (turning them on always asks, so a revert never
does). Upkeep refuses a revert when the item or setting changed again since, or is gone. Edits in
an item's settings dialog are recorded but can't be reverted; change them back in the dialog.
Checks, scans, updates, rollbacks and cancellations aren't in it: reverting can't undo what they
did to software.

**Restoring Upkeep's data from a snapshot** (ToolBelt's History) brings back its settings, what
it watches and its activity, never the software: apps, tools and packages stay at the versions
installed now, and the Settings screen says so. Snapshots leave out the last scan's results
(`cache/`, which a scan rebuilds) and sandbox mode's fake software (`sandbox/`), and a restore
leaves them as they are. Versions shown after a restore come from the last check until the next.

Update the plugin through Toolbelt's plugin manager. Upkeep defers unloading or upgrading while
work is queued or running; let it finish (Activity › Now) or explicitly cancel it before retrying. Disabling
retains the package and data. Removal retains data unless you separately choose to delete it.
Plugin data recovery and snapshot restores do not undo software updates performed by its providers.

## Develop and maintain

Read [the architecture](docs/architecture.md) and [agent instructions](AGENTS.md).

```sh
bun install --frozen-lockfile
bun run typecheck
bun test
bun run build
```

The public `@toolbelt/sdk` dependency is pinned in `package.json` and `bun.lock`. No Toolbelt
source checkout is required. The host provides the Bun runtime; the build bundles JavaScript
dependencies. Toolbelt does not build this source or install dependencies at runtime.

Open a built archive in ToolBelt's plugin development mode (Settings → Plugins → Plugin
development, or the browser preview) in a **sandboxed** profile, enter its publisher repository
and approve execution. In sandbox mode (`TOOLBELT_SANDBOX=1`) Upkeep touches nothing real: every
screen says "Sandbox: fake software"; scans, checks, updates and rollbacks use fake Homebrew,
Sparkle, Node.js, Bun, uv and npm software saved in `<data>/sandbox/world.json` (with updates,
a major upgrade, an app that updates itself and up-to-date items); custom recipes run only in
`<data>/sandbox/scratch`, confined by macOS `sandbox-exec` (no network, no writes elsewhere, only
programs from `/bin` and `/usr/bin`); every other command is refused and the network is off. Delete
`<data>/sandbox/` (or use **Reset data…**) to start the fakes over. Check every screen, the
lines in the menu bar popover, dialogs, keyboard shortcuts, themes, narrow layouts, zoom and lifecycle diagnostics. Never
exercise updates against installed software or the person's working repositories.

The test suite covers provider/version policy, engine safety and persistence, migration,
and execution of actual archives outside this checkout without ambient `node_modules`
(including protocol 3 results, agent instances and per-instance dialogs). `test/plugin.test.ts`
runs the plugin under the SDK's `fakeHost`, which rejects undeclared action and form ids, with a
fake provider whose updates write scratch files; `test/records.test.ts` covers per-record history
(records, reverts and refusals, snapshot exclusions); `test/sandbox.test.ts` covers sandbox mode.
For changes, add coverage where behavior is owned: providers in `providers/`, orchestration
in `lib/engine.ts`, UI definitions and action/form declarations in `ui.ts`, events in `plugin.ts`,
records and reverts in `records.ts`, and packaging in `scripts/`.

To update the SDK dependency, choose a public compatible SDK release asset, change the pinned
dependency with Bun and commit the regenerated lockfile. Keep required capabilities and runtime
requirements in `toolbelt.json` consistent with actual usage. Run the checks above and test the
resulting archive with a compatible released tester. Do not copy SDK source into this repo.

## Package and release

`bun run build` produces:

- `dist/upkeep/`: bundled `index.js`, `migrate.js`, manifest and provenance notice.
- `dist/toolbelt-upkeep-<version>-darwin-arm64.tar.gz`: the ready-to-run package for Apple silicon.
- `dist/toolbelt-release.json`: plugin/repository identity, source commit, target assets,
  byte sizes and SHA-256 hashes.
- `dist/*.sha256`: checksum sidecars.

Local builds create files only. Use the [release commands](docs/releases.md) to prepare a version PR. Merging the validated release PR authorizes CI publication after archive/native checks.

Writable state belongs in the host-provided data directory. Schema 1 initialization and
unchanged-schema migration are explicit no-ops; unknown schemas reject. When changing data
formats, implement retry-safe migration, declare supported schemas and test failure/recovery.
