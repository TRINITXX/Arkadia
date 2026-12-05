/**
 * What is open in a chat pane, in the order it opened: the shells list, the
 * model and effort menus, the MCP list, the tasks, the agents' drawer and
 * sheet, the search box, the file picker, a confirmation. Esc closes the
 * latest; only an Esc with nothing open goes on to Claude, as an interrupt.
 * Closing a list with Esc stopped Claude's turn (31/10/2026). Pure: the
 * pane holds one (`useChatLayers`).
 */
export interface ChatLayers {
  /** A layer just opened; the function returned forgets it. */
  open(close: () => void): () => void;
  /** Closes the latest layer still open; false when none is. */
  closeTop(): boolean;
}

export function createChatLayers(): ChatLayers {
  const stack: { close: () => void }[] = [];
  return {
    open(close) {
      const entry = { close };
      stack.push(entry);
      return () => {
        const i = stack.indexOf(entry);
        if (i >= 0) stack.splice(i, 1);
      };
    },
    closeTop() {
      const top = stack.pop();
      top?.close();
      return top !== undefined;
    },
  };
}

/** What an Esc stops once no layer took it, in this order. */
export type EscapeStop = "interrupt" | "bash";

/**
 * The input's Esc with nothing open (`closeTop` false): the user's own `!`
 * command first, as the terminal's bash mode, else Claude's turn. A local
 * chat's message or answer held for its model (`holding`) before all: its
 * interrupt drops it, and a `!` command's stop would wait behind it in
 * Rust's queue.
 */
export function escapeStops({
  holding,
  bash,
  working,
}: {
  holding: boolean;
  bash: boolean;
  working: boolean;
}): EscapeStop[] {
  if (holding) return bash ? ["interrupt", "bash"] : ["interrupt"];
  if (bash) return ["bash"];
  return working ? ["interrupt"] : [];
}
