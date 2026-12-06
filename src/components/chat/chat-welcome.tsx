import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { History, Search } from "lucide-react";
import type { ToastFn } from "@/components/modern/MarkdownContent";
import type { SessionChoice } from "@/lib/chat/chatProtocol";
import type { PickerRow } from "@/lib/chat/chatSlash";
import { welcomeRows } from "@/lib/chat/chatStartup";
import { usePromptPeek } from "@/lib/chat/usePromptPeek";
import type { SlashActions } from "@/lib/chat/useSlashActions";

/**
 * The folder's latest sessions, as /resume lists them (and with its guards:
 * one open in another pane can't be taken), an automation's left out. A
 * click resumes it in this chat. Its search, top right, finds an older one
 * at each letter typed (the user's ask of 01/11/2026). The list scrolls, a
 * row hovered shows its first prompt whole (asked on 06/12/2026).
 */
export function ChatWelcome({
  actions,
  onToast,
}: {
  actions: SlashActions;
  onToast?: ToastFn;
}) {
  // The list, and when it came: « hier 14:32 » reads from then.
  const [loaded, setLoaded] = useState<{
    sessions: SessionChoice[];
    at: number;
  } | null>(null);
  const [query, setQuery] = useState("");
  const [resuming, setResuming] = useState<string | null>(null);
  const { peek, popRef, enter, leave, stay } = usePromptPeek(
    actions.firstPrompt,
  );

  useEffect(() => {
    let alive = true;
    actions.sessions().then(
      (sessions) => alive && setLoaded({ sessions, at: Date.now() }),
      // No list (a folder never used): the welcome stays empty.
      () => alive && setLoaded({ sessions: [], at: Date.now() }),
    );
    return () => {
      alive = false;
    };
  }, [actions]);

  // None of the user's own (a folder never used, or its automations'
  // alone): the welcome stays empty.
  if (!loaded || loaded.sessions.every((s) => s.auto)) return null;
  const rows = welcomeRows(loaded.sessions, query, loaded.at, Infinity);
  const resume = (row: PickerRow) => {
    if (row.disabled || resuming) return;
    setResuming(row.id);
    actions
      .resume(row.id)
      .then(
        (why) => {
          if (why) onToast?.("info", why);
        },
        (e: unknown) => onToast?.("error", String(e)),
      )
      .finally(() => setResuming(null));
  };
  return (
    <div className="chat-welcome">
      <div className="hd">
        <History /> Reprendre une conversation de ce dossier
        <label className="search">
          <Search />
          <input
            value={query}
            placeholder="Rechercher"
            aria-label="Rechercher une conversation"
            spellCheck={false}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              // Esc empties the search first, never Claude's turn.
              if (e.key === "Escape" && query) {
                e.preventDefault();
                e.stopPropagation();
                setQuery("");
              }
            }}
          />
        </label>
      </div>
      {rows.length === 0 && (
        <div className="none">Aucune conversation ne correspond</div>
      )}
      <div className="list">
        {rows.map((row) => (
          <button
            key={row.id}
            type="button"
            className="row"
            disabled={!!row.disabled || resuming !== null}
            onClick={() => resume(row)}
            onMouseEnter={(e) => enter(row.id, e.currentTarget)}
            onMouseLeave={leave}
          >
            <span className="t">{row.title}</span>
            <span className="m">
              {resuming === row.id ? "Reprise…" : (row.disabled ?? row.meta)}
            </span>
          </button>
        ))}
      </div>
      {peek &&
        createPortal(
          <div
            ref={popRef}
            className="chat-paste-pop chat-prompt-pop"
            style={peek.at}
            onMouseEnter={stay}
            onMouseLeave={leave}
          >
            {peek.text}
          </div>,
          document.body,
        )}
    </div>
  );
}
