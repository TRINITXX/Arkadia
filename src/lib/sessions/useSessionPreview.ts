import { useEffect, useState } from "react";
import { backendInvoke } from "@/lib/bridge";
import type { JsonObject } from "@/lib/chat/chatProtocol";
import { EMPTY_CHAT, reduceChat, type ChatState } from "@/lib/chat/chatState";

/** Messages with prose in them (the header's "N messages"): tool-only turns don't count. */
export function countProseMessages(messages: JsonObject[]): number {
  let n = 0;
  for (const m of messages) {
    const content = (m.message as JsonObject | undefined)?.content;
    if (typeof content === "string") {
      if (content.trim()) n += 1;
    } else if (
      Array.isArray(content) &&
      content.some((b) => (b as JsonObject | null)?.type === "text")
    ) {
      n += 1;
    }
  }
  return n;
}

type Loaded =
  | { path: string; state: ChatState; messages: number }
  | { path: string; error: string };

/**
 * A session's whole conversation, as the chat column draws it: the backend's
 * `session_preview` fed to the chat's reducer, as a history. Only the last
 * path asked for is ever shown, whichever read ends first.
 */
export function useSessionPreview(path: string | null) {
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  useEffect(() => {
    if (!path) return;
    let cancelled = false;
    backendInvoke<JsonObject[]>("session_preview", { path })
      .then((messages) => {
        if (cancelled) return;
        const state = reduceChat(
          EMPTY_CHAT,
          { type: "history", chatId: "", messages, truncated: false },
          0,
        );
        setLoaded({ path, state, messages: countProseMessages(messages) });
      })
      .catch((e) => {
        if (!cancelled) setLoaded({ path, error: String(e) });
      });
    return () => {
      cancelled = true;
    };
  }, [path]);
  const mine = path && loaded?.path === path ? loaded : null;
  return {
    state: mine && "state" in mine ? mine.state : null,
    messages: mine && "state" in mine ? mine.messages : null,
    error: mine && "error" in mine ? mine.error : null,
    loading: path !== null && mine === null,
  };
}
