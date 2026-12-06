import { NO_PROJECT_COLOR } from "@/components/sessions/session-card";
import type { ProjectBucket } from "@/lib/sessionsIndex";

/** The accent dot of "Tous les projets". */
const ALL_COLOR = "#e2865f";

/**
 * The left column: "Tous les projets", then each project with its number of
 * conversations (the results' number during a search). A click filters.
 */
export function SessionsProjects({
  buckets,
  total,
  selected,
  onSelect,
}: {
  buckets: ProjectBucket[];
  /** Conversations over every project (before the filter). */
  total: number;
  selected: string | null;
  onSelect: (key: string | null) => void;
}) {
  return (
    <div className="sx-projects">
      <h6>Projets</h6>
      <button
        type="button"
        className={`sx-proj${selected === null ? " on" : ""}`}
        onClick={() => onSelect(null)}
      >
        <span className="sx-dot" style={{ background: ALL_COLOR }} />
        <span className="name">Tous les projets</span>
        <span className="n">{total}</span>
      </button>
      {buckets.map((b) => (
        <button
          key={b.key}
          type="button"
          className={`sx-proj${selected === b.key ? " on" : ""}`}
          title={b.path}
          onClick={() => onSelect(b.key)}
        >
          <span
            className="sx-dot"
            style={{ background: b.color ?? NO_PROJECT_COLOR }}
          />
          <span className="name">{b.name}</span>
          <span className="n">{b.count}</span>
        </button>
      ))}
    </div>
  );
}
