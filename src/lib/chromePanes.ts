import { useSyncExternalStore } from "react";

/**
 * Which panes have a Chrome Claude drives, for the « Chrome » chip under a
 * chat's input, and how the chip shows or hides pc1's window in the panel.
 * App keeps both up to date; the chips only read.
 *
 * "pc1": a window of `chrome_view.rs`, shown in the panel or parked.
 * "mac": the chat's server says its session browses in the Mac's Chrome
 * (Alexis at the Mac, 15/12/2026): pc1 has no window to show for it.
 */
export type ChromePaneState = "off" | ChromeTarget;

/** Where Arkadia's answer to a Chrome request sends Claude (`chrome_view_prepare`); an older Arkadia leaves it out. */
export type ChromeTarget = "pc1" | "mac";

const states = new Map<string, ChromeTarget>();
const listeners = new Set<() => void>();
let toggler: ((paneId: string) => void) | null = null;

function notify(): void {
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/**
 * What a fact about pc1's window makes of a pane's state. A « mac » pane
 * stays one whatever pc1's window does (its tab seen, its closing, an
 * unsteered answer): only its chat's server moves it (`setChromePaneWhere`).
 * A ready window left from before the switch brought the chip back to pc1
 * at the Mac's first call (review of 15/12/2026).
 */
function afterPc1Window(state: ChromePaneState, on: boolean): ChromePaneState {
  if (state === "mac") return "mac";
  return on ? "pc1" : "off";
}

export function chromePaneState(paneId: string): ChromePaneState {
  return states.get(paneId) ?? "off";
}

export function setChromePaneState(
  paneId: string,
  state: ChromePaneState,
): void {
  if (chromePaneState(paneId) === state) return;
  if (state === "off") states.delete(paneId);
  else states.set(paneId, state);
  notify();
}

/**
 * Where a chat's session really browses, from its server (`chrome_browser`):
 * « tu sais toujours où Claude navigue » (Alexis, 15/12/2026), never from
 * Arkadia's answer, which a chat busy in Chrome may not follow yet. Back on
 * pc1, the chip follows pc1's window again: on once it held Claude's tabs
 * (`pc1Ready`, its `chrome-ready`), else off until then.
 */
export function setChromePaneWhere(
  paneId: string,
  where: ChromeTarget,
  pc1Ready: boolean,
): void {
  if (where === "mac") setChromePaneState(paneId, "mac");
  else if (chromePaneState(paneId) === "mac") {
    setChromePaneState(paneId, pc1Ready ? "pc1" : "off");
  }
}

/** pc1's window of pane `paneId` holds Claude's tabs (`on`), or closed. */
export function setChromePane(paneId: string, on: boolean): void {
  setChromePaneState(paneId, afterPc1Window(chromePaneState(paneId), on));
}

/** Where pane `paneId`'s Chrome runs, for the chip's label. */
export function useChromePaneState(paneId: string): ChromePaneState {
  return useSyncExternalStore(subscribe, () => chromePaneState(paneId));
}

export function setChromeToggler(fn: ((paneId: string) => void) | null): void {
  toggler = fn;
}

/** The chip's click: pane `paneId`'s Chrome in the panel, or out of it. */
export function toggleChromeOf(paneId: string): void {
  toggler?.(paneId);
}
