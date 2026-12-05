import type { ChatCommand } from "@/lib/chat/chatProtocol";
import type { ChatItem, ChatState } from "@/lib/chat/chatState";
import { pseudoAccountKind } from "@/lib/pseudoAccounts";

/**
 * What a local chat's `chat_command` holds while its model starts (30 s to
 * 5 min, `NEEDS_MODEL` in `src-tauri/src/local_model.rs`): it answers once
 * the model is up, or with a refusal (Esc, the chat closed, a failed
 * start). Meanwhile the column shows the message pending, never nothing
 * (`chatLive.runHeld`). Page-side only: no server event says it, and a
 * replay after a reload knows nothing of it. Pure: the iPhone app reduces
 * with `chatState`, which reads `takeHeld` here.
 */

/** The user's own commands Rust holds; an artifact's reply is never theirs. */
const HELD_TYPES: ReadonlySet<ChatCommand["type"]> = new Set([
  "send",
  "answer",
  "elicit_answer",
]);

/** The command waits for the local model before its chat server gets it. */
export function heldForModel(
  accountId: string | null | undefined,
  command: ChatCommand,
): boolean {
  return (
    pseudoAccountKind(accountId) === "local" && HELD_TYPES.has(command.type)
  );
}

type SendCommand = Extract<ChatCommand, { type: "send" }>;
type UserItem = Extract<ChatItem, { kind: "user" }>;

const HELD_PREFIX = "held:";
/** A held message Rust refused, kept « non envoyé » (`releaseHeld`). */
const REFUSED_PREFIX = "refused:";

/** The page's own entry for a message its `user_sent` has not replaced yet. */
export function isHeldEntry(item: ChatItem): item is UserItem {
  return item.kind === "user" && item.id.startsWith(HELD_PREFIX);
}

/**
 * A message sent to a local chat: pending in the column until it goes. An
 * ended chat stays ended (`closed`): only its `user_sent` says the chat took
 * it, and the phone may send to a chat whose server is gone.
 */
export function holdMessage(
  state: ChatState,
  key: string,
  command: SendCommand,
  now: number,
): ChatState {
  const images = command.images ?? [];
  const item: UserItem = {
    kind: "user",
    id: `${HELD_PREFIX}${key}`,
    text: command.text,
    images: images.length,
    ...(images.length > 0
      ? {
          pasted: images.map(
            (img) => `data:${img.mediaType};base64,${img.data}`,
          ),
        }
      : {}),
    ...(command.pastes?.length ? { pastes: command.pastes } : {}),
    held: true,
    at: now,
  };
  return { ...state, items: [...state.items, item] };
}

/**
 * Its `user_sent` came: the pending entry gives way to the message itself,
 * the oldest one of the same words first (Rust sends a chat's commands in
 * order). An entry shown « non envoyé » by the chat's end (its server
 * restarted) goes too: Rust held it all along. One Rust refused
 * (`releaseHeld`) never goes: the same words sent again take their own.
 */
export function takeHeld(
  state: ChatState,
  text: string,
  images: number,
): ChatState {
  const at = state.items.findIndex(
    (x) => isHeldEntry(x) && x.text === text && x.images === images,
  );
  if (at < 0) return state;
  return { ...state, items: state.items.filter((_, i) => i !== at) };
}

/**
 * `chat_command` refused it, or its chat server did once Rust delivered it
 * (`chatLive.releaseDelivered`): gone from the column (its words go back to
 * the input that sent them), or kept « non envoyé » when no input of this
 * page can take them (`keep`: the phone's). Kept, it is no held entry any
 * more: a `user_sent` of the same words is another message's.
 */
export function releaseHeld(
  state: ChatState,
  key: string,
  keep: boolean,
): ChatState {
  if (!stillHeld(state, key)) return state;
  const id = `${HELD_PREFIX}${key}`;
  return {
    ...state,
    items: keep
      ? state.items.map((x) =>
          x.id === id && x.kind === "user"
            ? {
                ...x,
                id: `${REFUSED_PREFIX}${key}`,
                held: false,
                dropped: true,
              }
            : x,
        )
      : state.items.filter((x) => x.id !== id),
  };
}

/** The column still shows held message `key`: no `user_sent` took it yet. */
export function stillHeld(
  state: Pick<ChatState, "items">,
  key: string,
): boolean {
  const id = `${HELD_PREFIX}${key}`;
  return state.items.some((x) => x.id === id);
}

/** An answer (permission, question, MCP request) held or let go (`delta`). */
export function holdAnswer(state: ChatState, delta: 1 | -1): ChatState {
  const n = Math.max(0, (state.heldAnswers ?? 0) + delta);
  return n === (state.heldAnswers ?? 0) ? state : { ...state, heldAnswers: n };
}

/**
 * Something of this chat waits for the local model: the start line shows
 * in it (`ChatLocalLine`), Esc and the stop button drop it (`interrupt`).
 */
export function chatHolds(
  state: Pick<ChatState, "items" | "heldAnswers">,
): boolean {
  return (
    (state.heldAnswers ?? 0) > 0 ||
    state.items.some((x) => x.kind === "user" && x.held === true)
  );
}
