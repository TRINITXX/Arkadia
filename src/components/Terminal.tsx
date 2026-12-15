import { useEffect, useRef, useState } from "react";
import { measureCellSize } from "@/lib/cellSize";
import { readText as readClipboard } from "@tauri-apps/plugin-clipboard-manager";
import { clipboardChord, keyEventToBytes } from "@/lib/keymap";
import { isMacOS } from "@/lib/platform";
import { railTakesKey } from "@/lib/railEnter";
import { getFrame, rememberDesktopSize, usePaneFrame } from "@/lib/frameStore";
import {
  getPeerState,
  isRemote,
  paneInvoke,
  quietWhenRemote,
  subscribePeerState,
} from "@/lib/paneTransport";
import { useElementVisible } from "@/lib/useElementVisible";
import { TerminalRow } from "@/components/TerminalRow";
import type { PaneState, TerminalFont, TerminalPalette } from "@/types";

interface TerminalProps {
  pane: PaneState;
  isActive: boolean;
  font: TerminalFont;
  palette: TerminalPalette;
  onActivate: () => void;
  /** Fired when the user produces real input (keystroke) in this pane. */
  onUserInput?: () => void;
  onContextMenu: (x: number, y: number) => void;
}

export function Terminal({
  pane,
  isActive,
  font,
  palette,
  onActivate,
  onUserInput,
  onContextMenu,
}: TerminalProps) {
  const ref = useRef<HTMLDivElement>(null);
  const [focused, setFocused] = useState(false);
  // Frames come from the external store: only THIS component re-renders per
  // frame, and only while the pane is actually visible (hidden tab = no sub).
  const visible = useElementVisible(ref);
  const screen = usePaneFrame(pane.id, visible);

  useEffect(() => {
    if (isActive) {
      ref.current?.focus();
    }
  }, [isActive]);

  // Belt-and-suspenders: ask the backend to (re)emit the current screen so a
  // fresh-mounted pane that missed the very first `terminal-render` event
  // still ends up rendering its initial prompt.
  useEffect(() => {
    if (getFrame(pane.id)) return;
    const ask = () =>
      void paneInvoke(pane.id, "request_render", { sessionId: pane.id }).catch(
        () => {
          /* session may not exist yet (race during spawn) — backend kick covers it */
        },
      );
    // A remote pane is reported shown first (`shownPanes`, one microtask
    // after the mount), as the peer link does on reconnection.
    if (isRemote(pane.id)) void Promise.resolve().then(ask);
    else ask();
  }, [pane.id]);

  // Auto-resize PTY to match the visual size of the pane.
  // ResizeObserver.contentRect excludes padding/border (content-box).
  // Re-runs when font changes: cell size differs → recompute cols/rows.
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const cell = measureCellSize(font.family, font.size);
    const PADDING_TOTAL = 24; // Tailwind p-3 = 12px each side
    let lastCols = -1;
    let lastRows = -1;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const apply = (contentWidth: number, contentHeight: number) => {
      if (contentWidth <= 0 || contentHeight <= 0) return;
      const cols = Math.max(20, Math.floor(contentWidth / cell.width));
      const rows = Math.max(5, Math.floor(contentHeight / cell.height));
      rememberDesktopSize(pane.id, cols, rows);
      if (cols === lastCols && rows === lastRows) return;
      lastCols = cols;
      lastRows = rows;
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        void paneInvoke(pane.id, "resize_terminal", {
          sessionId: pane.id,
          cols,
          rows,
        }).catch((err) => {
          // Lost (the other machine is away or busy): sent again next time.
          if (isRemote(pane.id)) {
            lastCols = -1;
            lastRows = -1;
          }
          quietWhenRemote(pane.id)(err);
        });
      }, 50);
    };

    const observer = new ResizeObserver((entries) => {
      const entry = entries[0];
      if (!entry) return;
      apply(entry.contentRect.width, entry.contentRect.height);
    });
    observer.observe(el);

    // ResizeObserver doesn't fire when only the font changed (geometry unchanged) →
    // do a one-shot synchronous resize. getBoundingClientRect returns border-box, so subtract padding.
    const rect = el.getBoundingClientRect();
    apply(rect.width - PADDING_TOTAL, rect.height - PADDING_TOTAL);

    // The other machine is back: its PTY may have lost the size meanwhile.
    let linked = getPeerState().connected;
    const offLink = subscribePeerState(() => {
      const now = getPeerState().connected;
      if (now && !linked && isRemote(pane.id)) {
        lastCols = -1;
        lastRows = -1;
        const r = el.getBoundingClientRect();
        apply(r.width - PADDING_TOTAL, r.height - PADDING_TOTAL);
      }
      linked = now;
    });

    return () => {
      offLink();
      observer.disconnect();
      if (timer) clearTimeout(timer);
    };
  }, [pane.id, font.family, font.size]);

  // Wheel scroll into history.
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    let pendingDelta = 0;
    let rafScheduled = false;
    const flush = () => {
      rafScheduled = false;
      if (pendingDelta === 0) return;
      const delta = pendingDelta;
      pendingDelta = 0;
      void paneInvoke(pane.id, "scroll_terminal", {
        sessionId: pane.id,
        delta,
      }).catch(quietWhenRemote(pane.id));
    };
    const onWheel = (e: WheelEvent) => {
      if (e.deltaY === 0) return;
      e.preventDefault();
      pendingDelta += -Math.sign(e.deltaY) * 3;
      if (!rafScheduled) {
        rafScheduled = true;
        requestAnimationFrame(flush);
      }
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => {
      el.removeEventListener("wheel", onWheel);
    };
  }, [pane.id]);

  const onKeyDown = async (e: React.KeyboardEvent<HTMLDivElement>) => {
    // Cmd+V on macOS pastes the clipboard (bracketed when the app asked for it).
    // Windows keeps sending ^V for Ctrl+V here; Cmd+C is left to the browser,
    // which copies the selected text.
    if (isMacOS && clipboardChord(e) === "paste") {
      e.preventDefault();
      try {
        const text = await readClipboard();
        if (text && text.length > 0) {
          const normalized = text.replace(/\r\n/g, "\r").replace(/\n/g, "\r");
          const payload = screen?.bracketed_paste
            ? `\x1b[200~${normalized}\x1b[201~`
            : normalized;
          onUserInput?.();
          await paneInvoke(pane.id, "send_input", {
            sessionId: pane.id,
            bytes: Array.from(new TextEncoder().encode(payload)),
          });
        }
      } catch (err) {
        console.error("[arkadia] paste failed:", err);
      }
      return;
    }
    const bytes = keyEventToBytes(e);
    // Enter while the input rail dictates is the rail's: it sends once the
    // transcript is in.
    if (bytes && railTakesKey(pane.id, bytes)) {
      e.preventDefault();
      onUserInput?.();
      return;
    }
    if (bytes) {
      e.preventDefault();
      onUserInput?.();
      await paneInvoke(pane.id, "send_input", {
        sessionId: pane.id,
        bytes: Array.from(bytes),
      }).catch(quietWhenRemote(pane.id));
    }
  };

  return (
    <div
      ref={ref}
      tabIndex={0}
      data-pane-id={pane.id}
      onFocus={() => {
        setFocused(true);
        if (!isActive) onActivate();
      }}
      onBlur={() => setFocused(false)}
      onKeyDown={onKeyDown}
      onClick={() => {
        if (!isActive) onActivate();
        ref.current?.focus();
      }}
      onContextMenu={(e) => {
        e.preventDefault();
        if (!isActive) onActivate();
        onContextMenu(e.clientX, e.clientY);
      }}
      style={{
        fontFamily: font.family,
        fontSize: `${font.size}px`,
        backgroundColor: palette.bg,
        color: palette.fg,
      }}
      className={`flex h-full w-full flex-col overflow-auto p-5 leading-tight outline-none ${
        isActive && focused
          ? "ring-1 ring-zinc-700 ring-inset"
          : isActive
            ? "ring-1 ring-zinc-800 ring-inset"
            : ""
      }`}
    >
      <div className="whitespace-pre">
        {screen ? (
          screen.lines.map((runs, idx) => (
            <TerminalRow
              key={idx}
              runs={runs}
              cursorCol={
                idx === screen.cursor_row && screen.cursor_visible
                  ? screen.cursor_col
                  : null
              }
              focused={focused && isActive}
              palette={palette}
            />
          ))
        ) : (
          <span style={{ opacity: 0.5 }}>starting pwsh...</span>
        )}
      </div>
    </div>
  );
}
