import { useEffect } from "react";
import { dropLiveChat } from "@/lib/chat/chatLive";
import type { ClientLink } from "@/client/clientLink";

/**
 * For the owner of a `ChatPane` on the client page: once the pane unmounts,
 * its chat is forgotten page-side (`dropLiveChat`) and no longer sent again
 * after a reconnect (`ClientLink.releaseChat`). Back on screen, the pane
 * starts it afresh: a replay from pc1, never a column that missed what a
 * drop lost meanwhile.
 * Apart from `clientLink.ts`, which `install.ts` loads before the shim stands.
 */
export function useClientChat(link: ClientLink, chatId: string | null): void {
  useEffect(() => {
    if (!chatId) return;
    return () => {
      dropLiveChat(chatId);
      link.releaseChat(chatId);
    };
  }, [link, chatId]);
}
