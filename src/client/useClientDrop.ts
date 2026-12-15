import { useEffect, useRef } from "react";
import { invoke } from "@tauri-apps/api/core";
import {
  carriesFiles,
  CLIENT_SHELL,
  failuresNotice,
  filesOf,
  landsInField,
  messageOf,
  paneAt,
  uploadFiles,
} from "@/client/clientFiles";
import { dropPathsInChat } from "@/lib/chat/chatDrop";
import { quotePathsForShell, refusedPathsNotice } from "@/lib/shellQuote";

/**
 * Files dropped from the Finder on a pane of the page, as `App`'s drag & drop
 * does on the desktop: sent to pc1 first (`uploadFiles`), then a chat pane
 * gets their pc1 paths as cards (`dropPathsInChat`) and a terminal gets them
 * quoted for its shell (`quotePathsForShell`). A drop elsewhere opens
 * nothing (the browser would show the file in place of the page). A dragged
 * link or text is refused too, except in a field (`landsInField`): the Mac
 * shell (drag handler off) and Safari would navigate away from pc1's page.
 */
export function useClientDrop(
  activePaneId: string | null,
  say: (message: string) => void,
): void {
  const activeRef = useRef(activePaneId);
  const sayRef = useRef(say);
  useEffect(() => {
    activeRef.current = activePaneId;
    sayRef.current = say;
  });

  useEffect(() => {
    const onDragOver = (e: DragEvent) => {
      if (!carriesFiles(e.dataTransfer)) {
        // A link or text dropped outside a field would replace the page.
        if (!landsInField(e.target)) {
          e.preventDefault();
          if (e.dataTransfer) e.dataTransfer.dropEffect = "none";
        }
        return;
      }
      e.preventDefault();
      if (e.dataTransfer)
        e.dataTransfer.dropEffect = paneAt(e.clientX, e.clientY)
          ? "copy"
          : "none";
    };
    const onDrop = (e: DragEvent) => {
      if (!carriesFiles(e.dataTransfer)) {
        if (!landsInField(e.target)) e.preventDefault();
        return;
      }
      e.preventDefault();
      const files = filesOf(e.dataTransfer);
      const target = paneAt(e.clientX, e.clientY);
      if (!target || files.length === 0) return;
      const { paneId, el } = target;
      void uploadFiles(files)
        .then(({ paths, failures }) => {
          const notice = failuresNotice(failures);
          if (notice) sayRef.current(notice);
          if (paths.length === 0) return;
          // A chat pane has no terminal: the paths go into its draft.
          if (el.querySelector(".chat-root")) {
            dropPathsInChat(
              paneId,
              paths,
              el.querySelector<HTMLTextAreaElement>(".chat-box textarea"),
              paneId === activeRef.current,
            );
            return;
          }
          const { text, refused } = quotePathsForShell(paths, CLIENT_SHELL);
          const left = refusedPathsNotice(refused);
          if (left) sayRef.current(left);
          if (!text) return;
          const bytes = Array.from(new TextEncoder().encode(text));
          return invoke("send_input", { sessionId: paneId, bytes });
        })
        .catch((err: unknown) => sayRef.current(messageOf(err)));
    };
    window.addEventListener("dragover", onDragOver);
    window.addEventListener("drop", onDrop);
    return () => {
      window.removeEventListener("dragover", onDragOver);
      window.removeEventListener("drop", onDrop);
    };
  }, []);
}
