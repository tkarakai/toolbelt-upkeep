// Upkeep: keeps what you choose up to date. See docs/architecture.md.
//
// Nothing is checked or changed until you choose: a fresh install watches nothing, scanning
// only reads, and updates are "notify only" until you turn automatic updates on (globally and
// per item). Everything is recorded in the audit log (Activity).
//
// In sandbox mode (TOOLBELT_SANDBOX=1, lib/sandbox.ts) nothing real is checked or changed: fake
// providers, confined recipes, and no network at all.
import { dataDir, definePlugin } from "@toolbelt/sdk";
import { noNetwork, sandboxed } from "./lib/sandbox";
import { createUpkeep } from "./plugin";

if (sandboxed()) globalThis.fetch = Object.assign(async (input: string | URL | Request) => noNetwork(input instanceof Request ? input.url : String(input)), { preconnect: () => {} }) as typeof fetch;
definePlugin(createUpkeep(dataDir()).definition);
