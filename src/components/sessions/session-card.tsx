import { SessionMarked } from "@/components/sessions/session-marked";
import { SessionPassageView } from "@/components/sessions/session-passage";
import { SessionSpark } from "@/components/sessions/session-spark";
import type { PassageLookup } from "@/lib/sessions/useSessionPassage";
import { formatWhenWithTime, type ListedSession } from "@/lib/sessionsIndex";

export interface CardProject {
  name: string;
  /** Null for a folder that is no sidepanel project. */
  color: string | null;
}

/** The dot of a folder that has no sidepanel project. */
export const NO_PROJECT_COLOR = "#52525b";

/**
 * One conversation of the list, as a rounded card: its project, when, its
 * title; with a search, also the first message found and the ruler of all of
 * them. A click opens it in the preview (resuming is the preview's button).
 */
export function SessionCard({
  session,
  project,
  terms,
  query,
  now,
  live,
  selected,
  lookup,
  onSelect,
  onPick,
}: {
  session: ListedSession;
  project: CardProject;
  terms: string[];
  query: string;
  now: number;
  /** A pane runs this session right now. */
  live: boolean;
  selected: boolean;
  lookup: PassageLookup;
  onSelect: (session: ListedSession) => void;
  /** A ruler dot: open the session on the message at this position. */
  onPick: (session: ListedSession, at: number) => void;
}) {
  const hit = session.hit;
  const first = hit?.passages?.[0];
  const found = hit?.messages ?? 0;
  const showRuler =
    terms.length > 0 && hit?.at !== undefined && hit.at.length > 0;
  return (
    <div
      className={`sx-card${selected ? " on" : ""}`}
      onClick={() => onSelect(session)}
    >
      <span className="top">
        <span className="chip">
          <span
            className="sx-dot"
            style={{ background: project.color ?? NO_PROJECT_COLOR }}
          />
          <span>{project.name}</span>
        </span>
        {live && <span className="live">ouverte</span>}
        <span className="when">{formatWhenWithTime(session.mtime, now)}</span>
      </span>
      <span className={`ttl${session.from_prompt ? " prompt" : ""}`}>
        <SessionMarked text={session.title} terms={terms} />
      </span>
      {terms.length > 0 && first && (
        <SessionPassageView passage={first} terms={terms} />
      )}
      {showRuler && (
        <span className="foot">
          <SessionSpark
            session={session}
            terms={terms}
            query={query}
            lookup={lookup}
            onPick={(at) => onPick(session, at)}
          />
          <span>
            {found} passage{found > 1 ? "s" : ""}
          </span>
        </span>
      )}
    </div>
  );
}
