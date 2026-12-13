import { convertFileSrc, invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import type { Bridge } from "@/lib/bridge";

/**
 * What the shared views (`@/lib/bridge`) talk through on the client page:
 * commands and events take the shim's way, so they go over the socket like
 * every other call. A link opens in the page, not through the Mac's plugins.
 */
export const clientBridge: Bridge = {
  invoke: (cmd, args) => invoke(cmd, args),
  listen: (event, handler) => listen(event, handler),
  openUrl(url) {
    if (/^https?:\/\//i.test(url)) window.open(url, "_blank", "noopener");
    return Promise.resolve();
  },
  // pc1's `/video` route (the shim's `arkmedia`), same origin as the page.
  mediaUrl: (path) => convertFileSrc(path, "arkmedia"),
};
