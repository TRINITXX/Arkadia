import { useCallback, useMemo, useRef, useState } from "react";
import { ArrowUpRight, ChevronDown, ChevronUp, Play, X } from "lucide-react";
import { ChatTimeline } from "@/components/chat/chat-timeline";
import { Lightbox } from "@/components/modern/Lightbox";
import type { LightboxContent } from "@/components/modern/ImageThumb";
import {
  NO_PROJECT_COLOR,
  type CardProject,
} from "@/components/sessions/session-card";
import { chatGallery } from "@/lib/chat/chatImages";
import {
  usePreviewOccurrences,
  type PreviewJump,
} from "@/lib/sessions/usePreviewOccurrences";
import { useOpenAtEnd } from "@/lib/sessions/useOpenAtEnd";
import { useSessionPreview } from "@/lib/sessions/useSessionPreview";
import type { ClaudeSession } from "@/lib/sessionsIndex";

const NO_AGENTS: never[] = [];
const NO_TOOLS = new Set<string>();
const noop = () => {};

const WHEN_FORMAT: Intl.DateTimeFormatOptions = {
  weekday: "short",
  day: "numeric",
  month: "short",
  hour: "2-digit",
  minute: "2-digit",
};

/**
 * The right column: the chosen conversation drawn by the chat's own timeline,
 * read-only, under a header (title, project, date, the passages' "3 sur 24",
 * resume, close) and beside a ruler of ticks, one per passage.
 *
 * Without a search it opens on the last messages; with one, on the first
 * passage (or the one a ruler dot of the list asked for), the words painted.
 * A passage is a message holding every term. Only the column scrolls, never
 * the layer. The timeline mounts whole in one render (no `tailFirst`): its
 * deferred second step would land after the one-shot placement of the first
 * passage, which is made on what is in the DOM when the column falls quiet.
 */
export function SessionPreviewPane({
  session,
  project,
  terms,
  live,
  jump,
  onOpen,
  onClose,
}: {
  session: ClaudeSession | null;
  project: CardProject | null;
  terms: string[];
  /** The session already runs in a pane: the button goes there. */
  live: boolean;
  jump: PreviewJump | null;
  /** « Reprendre » / « Aller à l'onglet ». */
  onOpen: () => void;
  onClose: () => void;
}) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const [lightbox, setLightbox] = useState<LightboxContent | null>(null);
  const { state, messages, error } = useSessionPreview(session?.path ?? null);
  const sessionKey = session?.id ?? null;
  const searching = terms.length > 0;
  const occ = usePreviewOccurrences(scrollRef, {
    terms,
    sessionKey,
    ready: state !== null,
    jump,
  });
  useOpenAtEnd(scrollRef, {
    sessionKey,
    ready: state !== null,
    enabled: !searching,
  });
  const openImage = useCallback(
    (content: LightboxContent) => setLightbox(content),
    [],
  );
  const cwd = session?.cwd ?? null;
  const gallery = useMemo(
    () =>
      !lightbox || !state
        ? []
        : lightbox.kind === "image" && lightbox.gallery
          ? lightbox.gallery
          : chatGallery(state.items, cwd).all,
    [lightbox, state, cwd],
  );

  if (!session) {
    return (
      <div className="sx-main">
        <div className="sx-note">
          Choisis une conversation pour la lire ici.
        </div>
        <button
          type="button"
          className="sx-close"
          aria-label="Fermer"
          onClick={onClose}
        >
          <X size={16} />
        </button>
      </div>
    );
  }

  return (
    <div className="sx-main">
      <div className="sx-ph">
        <div className="ti">
          <h2 title={session.title}>{session.title}</h2>
          <div className="meta">
            <span
              className="sx-dot"
              style={{ background: project?.color ?? NO_PROJECT_COLOR }}
            />
            <span className="where">{project?.name ?? session.cwd}</span>
            <span>·</span>
            <span>
              {new Date(session.mtime).toLocaleString("fr-FR", WHEN_FORMAT)}
            </span>
            {messages !== null && (
              <>
                <span>·</span>
                <span>
                  {messages} message{messages > 1 ? "s" : ""}
                </span>
              </>
            )}
          </div>
        </div>
        {searching && (
          <div className="sx-occ">
            <span className="of">
              {occ.total > 0
                ? `${occ.index + 1} sur ${occ.total}`
                : occ.settled
                  ? "aucun passage"
                  : "…"}
            </span>
            <button
              type="button"
              aria-label="Passage précédent"
              disabled={occ.total === 0}
              onClick={() => occ.step(-1)}
            >
              <ChevronUp />
            </button>
            <button
              type="button"
              aria-label="Passage suivant"
              disabled={occ.total === 0}
              onClick={() => occ.step(1)}
            >
              <ChevronDown />
            </button>
          </div>
        )}
        <button type="button" className="sx-go" onClick={onOpen}>
          {live ? <ArrowUpRight /> : <Play />}
          {live ? "Aller à l'onglet" : "Reprendre"}
        </button>
        <button
          type="button"
          className="sx-close"
          aria-label="Fermer"
          onClick={onClose}
        >
          <X size={16} />
        </button>
      </div>
      {/* `.chat-root` is absolute and fills its parent: this one. */}
      <div className="sx-conv">
        {state && (
          <div className="chat-root">
            <div className="chat-scroll" ref={scrollRef}>
              <div className="chat-col chat-scroll-inner">
                <ChatTimeline
                  items={state.items}
                  cwd={cwd}
                  subagents={NO_AGENTS}
                  pendingToolIds={NO_TOOLS}
                  onOpenAgents={noop}
                  onOpen={openImage}
                />
              </div>
            </div>
          </div>
        )}
        {!state && (
          <div className="sx-note">
            {error
              ? "Impossible de lire cette conversation."
              : "Chargement de la conversation…"}
          </div>
        )}
        {searching && occ.total > 0 && (
          <div className="sx-strip">
            {occ.marks.map((m, i) => (
              <button
                key={i}
                type="button"
                className={i === occ.index ? "cur" : ""}
                style={{ top: `${m * 100}%` }}
                aria-label={`Passage ${i + 1}`}
                onClick={() => occ.goTo(i)}
              />
            ))}
          </div>
        )}
      </div>
      {lightbox && (
        <Lightbox
          content={lightbox}
          gallery={gallery}
          onClose={() => setLightbox(null)}
        />
      )}
    </div>
  );
}
