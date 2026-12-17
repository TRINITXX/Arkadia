import { invoke } from "@tauri-apps/api/core";

let debug: Promise<boolean> | null = null;

/**
 * True in a debug build (Rust's `debug_build`). Not `import.meta.env.DEV`:
 * the Mac's debug app (`scripts/mac-check.sh`) runs a release `vite build`
 * page, links to the real pc1 and shares the installed app's `store.json`.
 * Asked once; an unanswered question reads as debug, the safe side (nothing
 * of the common project list then reaches a release build).
 */
export function isDebugBuild(): Promise<boolean> {
  debug ??= invoke<boolean>("debug_build")
    .then((d) => d === true)
    .catch(() => true);
  return debug;
}
