/**
 * The next message Claude Code suggests after a turn (`prompt_suggestion`),
 * as grey text in the empty input: Tab takes it. Typing hides it, and an
 * input emptied again brings it back (the user's ask of 06/12/2026): only a
 * message sent drops it (`chatState`). `away`: no Claude to take it (asleep,
 * or the chat ended), nothing shows.
 */
export function ghostSuggestion(
  suggestion: string | null,
  text: string,
  working: boolean,
  away: boolean,
): string | null {
  if (away || !suggestion || working || text !== "") return null;
  return suggestion;
}

export function useChatSuggestion(
  suggestion: string | null,
  text: string,
  working: boolean,
  /** Claude asleep, or the chat ended: no suggestion shows. */
  away: boolean,
): string | null {
  return ghostSuggestion(suggestion, text, working, away);
}
