/**
 * Imported first by `main.tsx`: the shim must stand before any desktop module
 * runs, as they call `invoke` and `listen` from `@tauri-apps/api`.
 */

import { setBridge } from "@/lib/bridge";
import { clientBridge } from "@/client/clientBridge";
import { createClientLink } from "@/client/clientLink";
import { installTauriShim, type ShimTarget } from "@/client/tauriShim";

export const clientLink = createClientLink();

installTauriShim(window as unknown as ShimTarget, clientLink);
setBridge(clientBridge);
