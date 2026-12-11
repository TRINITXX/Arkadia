import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Search, X } from "lucide-react";
import { CONVERSATION_CSS } from "@/components/ConversationView";
import { CHAT_CSS } from "@/components/chat/chat-css";
import { HLJS_CSS } from "@/components/modern/css";
import {
  SessionCard,
  type CardProject,
} from "@/components/sessions/session-card";
import { SessionPreviewPane } from "@/components/sessions/session-preview-pane";
import { SessionsProjects } from "@/components/sessions/sessions-projects";
import { SESSIONS_CSS } from "@/components/sessions/sessions-css";
import { useOverlay } from "@/lib/overlays";
import { usePassageLookup } from "@/lib/sessions/useSessionPassage";
import { useSessionsSearch } from "@/lib/sessions/useSessionsSearch";
import type { PreviewJump } from "@/lib/sessions/usePreviewOccurrences";
import {
  baseName,
  projectKeyOf,
  type ClaudeSession,
  type ListedSession,
} from "@/lib/sessionsIndex";
import type { Project } from "@/types";

interface SessionsOverlayProps {
  open: boolean;
  onClose: () => void;
  /** Chosen on opening, shown even when the list does not hold it (a page
   *  further down, another project). Null: nothing chosen. */
  initialSession?: ClaudeSession | null;
  /** Reopen this session: resolve its project, spawn a tab on `ccd --resume`. */
  onResume: (session: ClaudeSession) => void;
  /** Focus the pane already running this session (id → pane), when there is one. */
  livePaneBySession: Record<string, string>;
  onFocusPane: (paneId: string) => void;
  /** Sidepanel projects: what the left column groups the sessions under. */
  projects: Project[];
}

/**
 * "Sessions récentes": every past conversation in three columns, the projects,
 * the list (cards, with the content search) and the chosen conversation drawn
 * as the chat draws it. The search index is warmed while it is open.
 */
export function SessionsOverlay({
  open,
  onClose,
  initialSession = null,
  onResume,
  livePaneBySession,
  onFocusPane,
  projects,
}: SessionsOverlayProps) {
  useOverlay(open);
  const data = useSessionsSearch(open, projects);
  const lookup = usePassageLookup();
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [jump, setJump] = useState<PreviewJump | null>(null);
  const jumpSeq = useRef(0);
  const listRef = useRef<HTMLDivElement>(null);
  const sentinelRef = useRef<HTMLDivElement>(null);
  const { showMore, hasMore, sections, query, terms } = data;
  const trimmed = query.trim();

  // Esc is the only key. In the bubble phase: the image viewer listens in the
  // capture phase and stops it, so Esc then closes the viewer, not the layer.
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onClose]);

  // Closed: the choice does not survive (the data hook resets itself).
  useEffect(() => {
    if (open) return;
    setSelectedId(null);
    setJump(null);
    jumpSeq.current += 1;
  }, [open]);

  // Opened on a given conversation: chosen as a click on its card would.
  useEffect(() => {
    if (!open || !initialSession) return;
    jumpSeq.current += 1;
    setSelectedId(initialSession.id);
    setJump(null);
  }, [open, initialSession]);

  const shown = sections.reduce((n, s) => n + s.sessions.length, 0);
  // More cards when the end of the list nears. The sentinel is mounted anew
  // after each page (`key`), so a page that leaves it in view asks again.
  useEffect(() => {
    const el = sentinelRef.current;
    if (!open || !hasMore || !el) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) showMore();
      },
      { root: listRef.current, rootMargin: "240px" },
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, [open, hasMore, shown, showMore]);

  const byKey = useMemo(
    () => new Map(data.buckets.map((b) => [b.key, b])),
    [data.buckets],
  );
  const projectOf = useCallback(
    (s: ClaudeSession): CardProject => {
      const b = byKey.get(projectKeyOf(projects, s.cwd));
      return b
        ? { name: b.name, color: b.color }
        : { name: baseName(s.cwd), color: null };
    },
    [byKey, projects],
  );

  const select = useCallback((s: ListedSession) => {
    jumpSeq.current += 1;
    setSelectedId(s.id);
    setJump(null);
  }, []);
  const pick = useCallback(
    (s: ListedSession, at: number) => {
      const seq = ++jumpSeq.current;
      setSelectedId(s.id);
      setJump(null);
      void lookup(s, at, trimmed).then((passage) => {
        // Another click or card came meanwhile: that one wins.
        if (seq !== jumpSeq.current) return;
        setJump({ key: passage?.key ?? "", nonce: seq });
      });
    },
    [lookup, trimmed],
  );

  // The list's own entry first (it carries the search hit); the given
  // conversation when the list does not hold it.
  const selected: ClaudeSession | null = selectedId
    ? (data.sessions.find((s) => s.id === selectedId) ??
      (initialSession?.id === selectedId ? initialSession : null))
    : null;
  const livePaneId = selected ? livePaneBySession[selected.id] : undefined;
  const activate = useCallback(() => {
    if (!selected) return;
    if (livePaneId) onFocusPane(livePaneId);
    else onResume(selected);
    onClose();
  }, [selected, livePaneId, onFocusPane, onResume, onClose]);

  if (!open) return null;

  const allCount = data.buckets.reduce((n, b) => n + b.count, 0);
  const status =
    data.preparing && terms.length > 0
      ? "Préparation de la recherche…"
      : data.loading
        ? "Chargement…"
        : `${data.total} conversation${data.total > 1 ? "s" : ""}`;

  return (
    <div
      className="sessions-root"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <style>
        {CONVERSATION_CSS}
        {HLJS_CSS}
        {CHAT_CSS}
        {SESSIONS_CSS}
      </style>
      <div className="sx-modal">
        <SessionsProjects
          buckets={data.buckets}
          total={allCount}
          selected={data.projectKey}
          onSelect={data.selectProject}
        />
        <div className="sx-side">
          <label className="sx-search">
            <Search />
            <input
              autoFocus
              value={query}
              placeholder="Rechercher dans les titres et les messages"
              spellCheck={false}
              onChange={(e) => data.setQuery(e.target.value)}
            />
            {query && (
              <button
                type="button"
                className="clear"
                aria-label="Effacer"
                onClick={() => data.setQuery("")}
              >
                <X size={14} />
              </button>
            )}
          </label>
          <div className="sx-status">{status}</div>
          <div className="sx-list" ref={listRef}>
            {data.error && (
              <div className="sx-empty">
                Impossible de lire les conversations.
              </div>
            )}
            {!data.error && !data.loading && data.total === 0 && (
              <div className="sx-empty">
                {data.searching
                  ? "Recherche…"
                  : terms.length > 0
                    ? "Aucune conversation trouvée."
                    : "Aucune conversation."}
              </div>
            )}
            {sections.map((section) => (
              <div key={section.label}>
                <div className="sx-head">
                  {section.label}{" "}
                  <span className="n">
                    {data.sectionSizes[section.label] ??
                      section.sessions.length}
                  </span>
                </div>
                {section.sessions.map((s) => (
                  <SessionCard
                    key={s.id}
                    session={s}
                    project={projectOf(s)}
                    terms={terms}
                    query={trimmed}
                    now={data.now}
                    live={Boolean(livePaneBySession[s.id])}
                    selected={s.id === selectedId}
                    lookup={lookup}
                    onSelect={select}
                    onPick={pick}
                  />
                ))}
              </div>
            ))}
            {hasMore && (
              <div key={shown} className="sx-sentinel" ref={sentinelRef} />
            )}
          </div>
        </div>
        <SessionPreviewPane
          session={selected}
          project={selected ? projectOf(selected) : null}
          terms={terms}
          live={Boolean(livePaneId)}
          jump={jump}
          onOpen={activate}
          onClose={onClose}
        />
      </div>
    </div>
  );
}
