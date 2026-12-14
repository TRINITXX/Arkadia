import { useEffect, useRef } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Terminal } from "@/components/Terminal";
import { paneStateOf } from "@/client/clientSidebar";
import {
  CLIENT_FONT,
  isMacShortcut,
  pasteBytes,
} from "@/client/clientTerminals";
import { getFrame } from "@/lib/frameStore";
import type { RemotePane } from "@/lib/remoteSnapshot";
import type { TerminalPalette } from "@/types";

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
 * is written to the PTY as the desktop's Ctrl+V is.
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
}: {
  pane: RemotePane;
  palette: TerminalPalette;
  isActive: boolean;
  onActivate: () => void;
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

  const paste = (e: React.ClipboardEvent<HTMLDivElement>) => {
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
      className="h-full w-full [&>[data-pane-id]::-webkit-scrollbar]:hidden [&>[data-pane-id]]:[scrollbar-width:none]"
      onPaste={paste}
      // Capture: before the terminal turns the letter into bytes. Not
      // prevented, so the browser still copies a selection or pastes.
      onKeyDownCapture={(e) => {
        if (isMacShortcut(e)) e.stopPropagation();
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
    </div>
  );
}
