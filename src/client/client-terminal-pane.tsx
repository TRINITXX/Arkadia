import { useEffect, useRef } from "react";
import { createPortal } from "react-dom";
import { invoke } from "@tauri-apps/api/core";
import { Terminal } from "@/components/Terminal";
import { Lightbox } from "@/components/modern/Lightbox";
import {
  CLIENT_SHELL,
  failuresNotice,
  filesOf,
  messageOf,
  uploadFiles,
} from "@/client/clientFiles";
import { paneStateOf } from "@/client/clientSidebar";
import {
  CLIENT_FONT,
  isMacShortcut,
  pasteBytes,
} from "@/client/clientTerminals";
import { getFrame } from "@/lib/frameStore";
import { quotePathsForShell, refusedPathsNotice } from "@/lib/shellQuote";
import type { RemotePane } from "@/lib/remoteSnapshot";
import type { TerminalPalette } from "@/types";
import { useClientTerminalMedia } from "@/client/useClientTerminalMedia";
import { useMacTerminalDictation } from "@/client/useMacTerminalDictation";

/** The lightbox's gallery: pc1's conversation is not read for arrows. */
const NO_GALLERY: never[] = [];

// The pane menu is pc1's: the terminal's right click calls this and nothing opens.
function noop() {}

/**
 * The desktop's `Terminal` on a terminal pane of pc1's: its frames come from
 * the frame store (`useClientTerminals`), its keys, wheel and size go to pc1
 * as on the desktop. The pane menu (split, close) is the brain's: the right
 * click does nothing here.
 *
 * What a browser needs on top: Cmd+letter is the Mac's shortcut, never typed
 * into the shell, and the paste event (the browser's clipboard, no plugin)
 * is written to the PTY as the desktop's Ctrl+V is. A pasted file (a
 * screenshot) is sent to pc1 and its path typed in quotes, as a dropped one
 * (`useClientDrop`): Claude on pc1 would read pc1's clipboard, not the Mac's.
 * A click on an image or video path opens it as on the desktop
 * (`useClientTerminalMedia`). In the Mac shell, Space held on Claude Code's
 * prompt dictates with the Mac's microphone (`useMacTerminalDictation`).
 *
 * The terminal's own scrollbar takes no room: it would shrink the content area
 * when pc1 resizes the PTY past this pane, and the terminal's size observer
 * would answer with this window's size, undoing pc1's. The wheel scrolls the
 * history through `scroll_terminal` (the terminal cancels the native scroll).
 */
export function ClientTerminalPane({
  pane,
  palette,
  isActive,
  onActivate,
  say,
}: {
  pane: RemotePane;
  palette: TerminalPalette;
  isActive: boolean;
  onActivate: () => void;
  /** The page's notice: why a pasted file did not reach pc1. */
  say: (message: string) => void;
}) {
  // WebKit (Safari, WKWebView) fires `paste` on a focusable non-editable
  // element only when `beforepaste` is cancelled.
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const allow = (e: Event) => e.preventDefault();
    el.addEventListener("beforepaste", allow);
    return () => el.removeEventListener("beforepaste", allow);
  }, []);

  const media = useClientTerminalMedia(pane.id, pane.shellCwd ?? null);
  const dictation = useMacTerminalDictation(pane.id, say);

  const paste = (e: React.ClipboardEvent<HTMLDivElement>) => {
    // Text copied from Excel, Word or a web page may come with an image of
    // itself: its HTML marks it as text, typed as such.
    const files = [...e.clipboardData.types].includes("text/html")
      ? []
      : filesOf(e.clipboardData);
    if (files.length > 0) {
      e.preventDefault();
      void uploadFiles(files)
        .then(({ paths, failures }) => {
          const notice = failuresNotice(failures);
          if (notice) say(notice);
          const { text, refused } = quotePathsForShell(paths, CLIENT_SHELL);
          const left = refusedPathsNotice(refused);
          if (left) say(left);
          if (!text) return;
          return invoke("send_input", {
            sessionId: pane.id,
            bytes: Array.from(new TextEncoder().encode(text)),
          });
        })
        .catch((err: unknown) => say(messageOf(err)));
      return;
    }
    const text = e.clipboardData.getData("text/plain");
    if (!text) return;
    e.preventDefault();
    const bracketed = getFrame(pane.id)?.bracketed_paste ?? false;
    void invoke("send_input", {
      sessionId: pane.id,
      bytes: pasteBytes(text, bracketed),
    }).catch((err: unknown) => console.warn("[arkadia] paste", err));
  };

  return (
    <div
      ref={ref}
      className="relative h-full w-full [&>[data-pane-id]::-webkit-scrollbar]:hidden [&>[data-pane-id]]:[scrollbar-width:none]"
      onPaste={paste}
      onClick={media.onClick}
      // Capture: before the terminal turns the letter into bytes. Not
      // prevented, so the browser still copies a selection or pastes.
      onKeyDownCapture={(e) => {
        if (isMacShortcut(e)) e.stopPropagation();
        else dictation.onKeyDownCapture(e);
      }}
    >
      <Terminal
        pane={paneStateOf(pane)}
        isActive={isActive}
        font={CLIENT_FONT}
        palette={palette}
        onActivate={onActivate}
        onContextMenu={noop}
      />
      {dictation.label && (
        <div className="pointer-events-none absolute bottom-3 left-1/2 max-w-[80%] -translate-x-1/2 truncate rounded-full bg-black/80 px-3 py-1 text-xs text-white">
          {dictation.label}
        </div>
      )}
      {/* Portaled to the body, as the desktop terminal's, to sit above
          every pane. React still bubbles its clicks to this pane's
          `onClick`: `rowHitAt` finds no row of the terminal under them
          (`host.contains`), so they open nothing. */}
      {media.lightbox &&
        createPortal(
          <Lightbox
            content={media.lightbox}
            gallery={NO_GALLERY}
            onClose={() => {
              media.close();
              ref.current
                ?.querySelector<HTMLElement>("[data-pane-id]")
                ?.focus();
            }}
          />,
          document.body,
        )}
    </div>
  );
}
