// Every provider Upkeep knows, in the order Discover lists them.
import type { Provider } from "../lib/types";
import { brewProvider } from "./brew";
import { customProvider } from "./custom";
import { gitProvider } from "./git";
import { cargoProvider, npmProvider, pipxProvider, uvToolProvider } from "./packages";
import { bunProvider, claudeProvider, denoProvider, goProvider, nodeProvider, rustProvider, uvProvider } from "./runtimes";
import { sparkleProvider } from "./sparkle";
import { sandboxed } from "../lib/sandbox";
import { SANDBOX_PROVIDERS } from "./sandbox";

export const PROVIDERS: Provider[] = [brewProvider, sparkleProvider, nodeProvider, bunProvider, denoProvider, uvProvider, rustProvider, goProvider, claudeProvider, npmProvider, uvToolProvider, pipxProvider, cargoProvider, gitProvider, customProvider];

/** The providers in use: fakes in sandbox mode (lib/sandbox.ts), else `PROVIDERS`. */
export const providers = (): Provider[] => (sandboxed() ? SANDBOX_PROVIDERS : PROVIDERS);

export const provider = (id: string) => providers().find((p) => p.id === id);
