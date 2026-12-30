# Changelog

## Unreleased

## 0.9.4 — 2026-12-30
- Rebuilt with updated development dependencies (Bun types 1.5, TypeScript 7.1). What Upkeep does is unchanged.

## 0.9.3 — 2026-12-30
- Tools installed more than once are found by looking at every command your terminal can run, not
  only by name: a Codex from npm and a standalone one, Rust from Homebrew and rustup, two Pythons.
  Rows say how many copies there are and which one runs; **Installed twice** in Discover lists
  them all, with apps that are in two places.
- "also: Homebrew" on a second copy of uv read as if Homebrew could update it. The row now says
  that it's a separate copy, and which copy can take over.
- **Remove this copy…** moves a separate copy of uv in `~/.local/bin` to the Trash when Homebrew's
  is at least as new. It shows the files first and checks that the other copy works. It never runs
  on its own or for an agent.
- uv tools keep updating when the uv they were found with is gone and another one is installed.

## 0.9.2 — 2026-12-30
- Homebrew updates are no longer reported as "Ran without errors, but it's at …" (and offered
  again) when they worked: the result was compared with versions remembered from before the
  update. Upkeep now reads what's installed after every update command.
- An update that changes nothing is never reported as "Updated 3.8 → 3.8". If only the check
  afterwards fails (offline, a rate limit), the update says so instead of counting as failed.
- Global npm packages update in the Node version nvm uses by default now. They could go to an
  older one after a Node update. Node and npm updates also take turns.
- Updating Node through nvm keeps your npm and Corepack when they're newer than the ones the new
  Node comes with, instead of going back to those.
- A standalone uv that can't update itself (uv's own installer didn't put it there) says so, and
  how to fix it, instead of offering an update that always fails.
- Versions with a letter, such as tmux 3.8a, count as later releases, not pre-releases.
- When every check of a run fails (offline), its summary says "Nothing could be checked" instead
  of "all up to date".
- Commands of an update you start get Upkeep's password dialog when they need one, as intended:
  it was left out of their environment.
- A damaged list of watched items, or damaged settings, is no longer replaced by an empty one:
  Upkeep keeps a copy, restores from it, sets the damaged file aside and says so.
- Cancelling an update (or its time limit) stops everything it started, not just the first
  command, and nothing else starts until it has stopped. Upkeep then looks at what's installed.
- If Upkeep is quit or crashes during an update, it finds out at the next start how the update
  ended, waiting for it when it's still running, and says so in Activity. It doesn't run it again.

## 0.9.1 — 2026-12-23
- Upkeep's Settings page moves out of its tabs into ToolBelt's Settings → Plugin settings, opened by the cog in Upkeep's header, with ToolBelt 0.46.0 or newer. Older ToolBelt versions keep it as a tab.

## 0.9.0 — 2026-12-13
- Built with ToolBelt SDK 0.22.0 (was 0.19.0). With ToolBelt 0.31.0 or newer, History names a change to automatic updates by "Upkeep settings" instead of "Row settings", including when it's reverted and in what agents read. Upkeep declares its revertible actions `revertible: true` (SDK 0.21.0), which every ToolBelt version reads.

## 0.8.1 — 2026-12-12
- Built with ToolBelt SDK 0.19.0 (was 0.17.0). An agent's change to one of its fields is refused, instead of overwriting it, when the field changed since the agent read it (with ToolBelt 0.27.0).

## 0.8.0 — 2026-12-08
- Activity opens again with a long history: it shows the newest 300 rows (search or filter to
  find older ones) instead of building a screen too big for ToolBelt to show.
- Scheduled checks that change nothing (or fail the same way again) no longer add an entry and a
  log file per item; their run's one-line summary records them.
- Upkeep now cleans up after itself, daily: routine check results are kept for 7 days,
  everything else in Activity, and job logs, for 90 days; old rotated audit files are deleted.
  The first cleanup after updating removes most of an existing install's check history and logs.
- Apple silicon only, like the Toolbelt app: there is no Intel (darwin-x64) package anymore.

## 0.7.0 — 2026-12-07
- ToolBelt's menu bar popover (ToolBelt 0.20.0 or newer, now required) lists what Upkeep has for
  you, in place of the quick view: each update that is blocked or needs your password, with
  **Review…** and **Skip this version**; software past or near its end of life, with
  **Review…**; and one line, "N safe updates are ready", with **Review…**. The same lines show
  under "For you" on a paired device. Review… opens the Updates screen with the review dialog;
  no update starts from the popover.
- Skipping a version, from the popover or a screen, now says "Skipped <name> <version>" with
  **Undo** (⌘Z), which offers the version again. The skip and its undo both stay in the history.

## 0.6.0 — 2026-12-01
- Sandbox mode: when ToolBelt tests Upkeep in a sandboxed plugin development profile or the
  browser preview (`TOOLBELT_SANDBOX=1`), every screen says "Sandbox: fake software", and scans,
  checks, updates and rollbacks use fake Homebrew, Sparkle, Node.js, Bun and npm software instead
  of this Mac's. Custom recipes run only in a scratch folder in Upkeep's data, without network
  access; no other command runs and nothing is downloaded.
- ToolBelt's History (ToolBelt 0.14.0 or newer) shows what each change to Upkeep's settings did,
  item by item: starting and stopping watching, skipped versions, pins, turning automatic updates
  on or off, recipe reviews, each item's settings and the Settings screen's options. **Revert**
  puts one back: an item you stopped watching comes back with its settings, a skip or pin goes
  back, and turning automatic updates on goes back to off (a revert never turns them on). Upkeep
  says why when it can't: the item or setting changed again since, or it's gone. Edits in an
  item's settings dialog are shown but can't be reverted. Checks, scans, updates, rollbacks and
  cancellations aren't recorded: reverting can't undo what they did to software.
- Restoring Upkeep's data from a ToolBelt snapshot brings back its settings, what it watches and
  its activity, never the software: apps, tools and packages stay at the versions installed now.
  The Settings screen says so. Snapshots leave out the last scan's results (now kept in `cache/`
  in Upkeep's data) and sandbox mode's fake software; a restore leaves them as they are.

## 0.5.0 — 2026-11-29
- Requires ToolBelt 0.11.0 or newer.
- When an AI agent asks to update, roll back or cancel, ToolBelt's approval now shows what Upkeep
  says it would do before you allow it: the item, from and to which version (as of the last
  check), and the exact commands it would run, or, for an app that updates itself or Go, that
  Upkeep only opens its updater or download page. Updating several lists which items update
  together and which are left out, and why; cancelling says what stops and what won't start.
  **View details** marks the installed version that changes. Upkeep runs nothing and changes
  nothing to describe it, and says when it can't (an item that's gone, no newer version known,
  a recipe nobody reviewed).

## 0.4.1 — 2026-11-29
- AI agents get a clearer description of what Review & update…, Review them first… and Release notes do (they only open a dialog), that updating selected rows leaves out the ones that need their own Update, and that an app's Open starts its own updater.

## 0.4.0 — 2026-11-28
- Requires ToolBelt 0.10.0 or newer (plugin protocol 3).
- AI agents can now act on Upkeep through ToolBelt, as you would: check, scan, watch, update,
  skip, pin, change settings and add recipes, each in screens and dialogs of their own that never
  change yours. ToolBelt asks you first on its own screens. Updates, rollbacks, cancelling work
  and Stop watching ask every time; other changes ask unless you let that agent make changes for
  a while. Agents can't use **Run in Terminal**. Activity shows what an agent started as
  "An agent".
- Turning on automatic updates asks first, for you as well as for agents.
- Stop watching in Discover asks first, as it does in Updates: Upkeep forgets the item's
  settings (nothing is uninstalled).
- A custom recipe an agent adds isn't trusted: it isn't checked or run until you review its
  commands with **Review its commands…** on its row or in Settings.
- A run started by an agent tells you when it finishes, even while the agent has the screen
  open. Dismissing a run's card only hides it on your screens.
- An update starts only if it's still the kind the row offers, so the confirmation you saw (an
  app quitting, a major version, a password) is the one that applies.

## 0.3.0 — 2026-11-26
- Requires ToolBelt 0.6.0 or newer (plugin protocol 2); uses SDK 0.4.0.
- Search and filters on Updates, Discover and Activity are the same on every screen (the window,
  the menu bar and paired devices) and ToolBelt remembers them.
- AI agents can read Upkeep (what's watched, updates and activity) through ToolBelt, each with
  its own search and filters that never change what you see. Dialogs stay on your screen only.

## 0.2.0 — 2026-11-15
- Redesigned flow: work you start shows its progress where you started it (a card with live
  progress and the outcome, a pulsing dot on the row, the details panel) and ends with one
  summary of what changed. A toast with **Show** opens the result when you've moved on.
- **Updates** (formerly Watching) groups items by what needs doing: In progress, Needs you,
  Ready to update, Review first, Not checked yet, Up to date and Held back, with a Kind filter.
- Update is one click by default, with **Review & update…** beside it. Apps, major versions,
  passwords, your own commands and vendor updaters ask for a short confirmation first.
  **Update N ready** runs as one batch, with **Review them first…** listing what's included,
  what's left out and why.
- The review dialog stays open after **Update now** and follows the update to its verified
  result; **Run in Terminal** sits beside it.
- **Discover** compares each scan with the previous one: new, gone and changed versions, and
  watched items the scan no longer finds (with Stop watching). **Watch N new** in one click.
- **Activity** replaces the separate Queue: what's running now on top, then history with one
  entry per run and its items nested inside, filterable by what and who started it. Updates
  no longer record a separate "started" entry; the command line is in the job log.
- Scheduled checks are one run each and stay quiet: the badge, the list and Activity show what they found.
- The menu-bar quick view shows live progress, the last outcome and **Update N ready**.
- Requires Toolbelt 0.3.6 or newer (split actions and plugin navigation); uses SDK 0.3.4.
- Release retries are pinned to the exact authorized source, publication is serialized per
  repository and runs the publisher from the trusted workflow commit.

## 0.1.0 — 2026-11-11
- Non-interactive release PR preparation and verified CI publication through the shared SDK release tooling.

- Independently packaged plugin with a pinned public SDK, bundled JavaScript dependencies,
  target release archives, checksums, compatibility metadata and schema-aware migration.
- Discover Homebrew and Sparkle apps, runtimes and tools (Node through nvm, Bun, Deno, uv,
  Rust, Go and Claude Code), global npm/uv/pipx/Cargo packages and git clones, with duplicate
  identities and reversible Watch/Stop watching actions.
- Watching provides scheduled checks, countdowns, channels, end-of-life warnings, pins, skipped
  versions and provider rollback. Reviews show commands and release notes, including Sparkle
  build-only updates; bulk updates exclude items requiring individual review.
- Queue with live logs and cancellation, Activity audit history, custom recipes, keyboard
  action shortcuts and a menu-bar quick view.
- Explicit opt-in and notify-only defaults. Passwords, app quitting and custom commands never
  run unattended. Package unload/upgrade defers queued or running work, and staged probes
  skip login-shell initialization, polling and external actions.
