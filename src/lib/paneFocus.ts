/**
 * Hands keyboard focus back to a terminal pane's DOM element. Distinct from
 * App's `focusPane`, which makes a pane the active one inside its tab.
 *
 * Deferred by a frame: callers run this right after an action that is still
 * unmounting an overlay or settling the DOM, and focusing before that lands
 * would be undone by React's own focus handling.
 */
export function focusPaneElement(paneId: string) {
  requestAnimationFrame(() => {
    document.querySelector<HTMLElement>(`[data-pane-id="${paneId}"]`)?.focus();
  });
}

/**
 * Whether the keyboard may go back to a terminal `pane` once something slow
 * done for it ends (a file sent to the other machine can take minutes): the
 * pane is still on the page, and the focus went nowhere meanwhile (nothing
 * focused, or the pane itself). Anything else keeps it, the pane's own
 * search box included: the rest of the typing, Enter included, must not
 * land in the pane's prompt. A chat has its own rule (`chat/chatFocus`).
 */
export function terminalMayRefocus(
  pane: Pick<Node, "isConnected"> | null,
  focused: unknown,
  body: unknown,
): boolean {
  if (!pane?.isConnected) return false;
  return !focused || focused === body || focused === pane;
}

/**
 * `focusPaneElement` at the end of something slow: only while `stillActive()`
 * (still the active pane) and the focus is free (`terminalMayRefocus`).
 */
export function refocusPaneElement(paneId: string, stillActive: () => boolean) {
  requestAnimationFrame(() => {
    const pane = document.querySelector<HTMLElement>(
      `[data-pane-id="${paneId}"]`,
    );
    if (!stillActive()) return;
    if (!terminalMayRefocus(pane, document.activeElement, document.body))
      return;
    pane?.focus();
  });
}
