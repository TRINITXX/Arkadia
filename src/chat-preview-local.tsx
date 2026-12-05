import { useCallback, useRef } from "react";
import type { LocalAccount } from "@/lib/accounts";
import { mergeDrafts, messageDraft } from "@/lib/chat/chatAttachments";
import type { ChatDraft } from "@/lib/chat/chatDrafts";
import { holdMessage, releaseHeld } from "@/lib/chat/chatHeld";
import { pastesIn } from "@/lib/chat/chatPastes";
import type { ChatCommand } from "@/lib/chat/chatProtocol";
import { reduceChat, type ChatState } from "@/lib/chat/chatState";
import type { ChatImage } from "@/lib/chat/useChatSession";
import { publishLocalModel, type LocalModelPhase } from "@/lib/localModel";
import {
  LOCAL_ACCOUNT_ID,
  LOCAL_COLOR,
  LOCAL_MODEL,
} from "@/lib/pseudoAccounts";

/**
 * Dev-only: the local model in the preview (`&local=<state>`), with the real
 * components. The chat runs on it: its tag in the status bar, the model
 * alone in the session's menu, its line above the input (`starting`, `slow`,
 * `error`). With `&accounts=1`, new tabs open on it: its card in
 * « Comptes » (opened by a click) and the toolbar's chip. With `starting`, a
 * message sent waits for the model, and Esc gives it back
 * (`useLocalHoldPreview`).
 */
export const LOCAL_VARIANT = new URLSearchParams(window.location.search).get(
  "local",
) as LocalModelPhase | null;

/** As Rust offers it (`accounts_state`). */
export const PREVIEW_LOCAL: LocalAccount = {
  id: LOCAL_ACCOUNT_ID,
  label: `Local (${LOCAL_MODEL.name})`,
  color: LOCAL_COLOR,
};

/** A chat on the local model: its id as the session reports it, no quota. */
export const onLocal = (state: ChatState): ChatState =>
  LOCAL_VARIANT ? { ...state, model: LOCAL_MODEL.id, limits: {} } : state;

/** The case's model state, as Rust's event would publish it. */
export function setupLocalPreview(): void {
  if (!LOCAL_VARIANT) return;
  publishLocalModel({
    state: LOCAL_VARIANT,
    startedAt: Date.now() - 15_000,
    message:
      LOCAL_VARIANT === "error"
        ? "Le serveur du modèle local s'est arrêté."
        : null,
  });
}

/** Rust's refusal after an Esc (`CANCELLED` in `local_model.rs`). */
const DROPPED = "Message non envoyé : le modèle local n'était pas encore prêt.";

type SendCommand = Extract<ChatCommand, { type: "send" }>;

/**
 * `&local=starting`: a message sent waits for the model in the column
 * (`holdMessage`), and Esc or its × drops it as Rust would: gone from the
 * column, the column saying why, its words back in the input before what it
 * holds (`runHeld`). Null in any other case.
 */
export function useLocalHoldPreview(
  setChat: (update: (s: ChatState) => ChatState) => void,
  setDraft: (update: (d: ChatDraft) => ChatDraft) => void,
): {
  onSend: (text: string, images: ChatImage[]) => void;
  onInterrupt: () => void;
} | null {
  const held = useRef<{ key: string; command: SendCommand }[]>([]);
  const count = useRef(0);
  const onSend = useCallback(
    (text: string, images: ChatImage[]) => {
      const pastes = pastesIn(text);
      const command: SendCommand = {
        type: "send",
        chatId: "preview",
        text,
        images,
        ...(pastes.length > 0 ? { pastes } : {}),
      };
      const key = String(++count.current);
      held.current.push({ key, command });
      setChat((s) => holdMessage(s, key, command, Date.now()));
    },
    [setChat],
  );
  const onInterrupt = useCallback(() => {
    const dropped = held.current;
    held.current = [];
    for (const { key } of dropped)
      setChat((s) =>
        reduceChat(
          releaseHeld(s, key, false),
          { type: "error", chatId: "preview", message: DROPPED },
          Date.now(),
        ),
      );
    // Back in the order they were sent, before what the input holds.
    const back = dropped
      .map(({ command }) =>
        messageDraft(
          command.text,
          (command.images ?? []).map(
            (img) => `data:${img.mediaType};base64,${img.data}`,
          ),
          command.pastes,
        ),
      )
      .reduce<ChatDraft | null>(
        (all, d) => (all ? mergeDrafts(all, d) : d),
        null,
      );
    if (back) setDraft((d) => mergeDrafts(back, d));
  }, [setChat, setDraft]);
  return LOCAL_VARIANT === "starting" ? { onSend, onInterrupt } : null;
}
