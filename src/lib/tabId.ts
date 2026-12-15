import { isMacOS } from "@/lib/platform";

let tabCounter = 0;

/**
 * A new tab's id. Tabs made on the Mac carry `mac-`: pc1's peer link drops a
 * Mac tab whose id pc1 also has (`docs/protocole-pc1-mac.md`, « Ids »), and
 * both machines count from 1. pc1's ids stay `tab-<n>-<random>`.
 */
export function newTabId(mac: boolean = isMacOS): string {
  tabCounter += 1;
  return `${mac ? "mac-" : ""}tab-${tabCounter}-${Math.random().toString(36).slice(2, 8)}`;
}
