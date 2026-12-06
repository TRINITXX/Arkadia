import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { backendInvoke } from "@/lib/bridge";
import { queryTerms } from "@/lib/searchTerms";
import {
  groupByRecency,
  projectBuckets,
  projectKeyOf,
  searchSections,
  type ClaudeSession,
  type ListedSession,
  type ProjectBucket,
  type SessionMatch,
} from "@/lib/sessionsIndex";
import type { Project } from "@/types";

/** Idle time after the last keystroke before the backend scan runs. */
export const SEARCH_DEBOUNCE_MS = 150;
/** Cards drawn at first, and how many more each time the list's end nears. */
export const PAGE = 60;

/** One titled run of cards: a date bucket, or a half of a search. */
export interface SessionSection {
  label: string;
  sessions: ListedSession[];
}

export interface SessionsView {
  sections: SessionSection[];
  /** The left column: sessions per project, over what is listed before the filter. */
  buckets: ProjectBucket[];
  /** The project filter in force; null when none, or when nothing is left in it. */
  projectKey: string | null;
  /** Conversations listed, all sections together. */
  total: number;
}

/**
 * What the list and the left column show. Without a (searchable) query: every
 * session in recency buckets. With one: the sessions whose title holds the
 * terms, then those only their messages found. The project counts follow the
 * results, so a project with none leaves the column, and a filter on a project
 * that has none left is dropped.
 */
export function buildSessionsView(args: {
  sessions: ClaudeSession[];
  projects: Project[];
  query: string;
  matches: SessionMatch[] | null;
  projectKey: string | null;
  now: number;
}): SessionsView {
  const { sessions, projects, query, matches, now } = args;
  const searching = queryTerms(query).length > 0;
  const found = searching
    ? searchSections(sessions, query, matches ?? [])
    : null;
  const pool: ClaudeSession[] = found
    ? [...found.titles, ...found.messages]
    : sessions;
  const buckets = projectBuckets(pool, projects);
  const projectKey =
    args.projectKey && buckets.some((b) => b.key === args.projectKey)
      ? args.projectKey
      : null;
  const keep = (s: ClaudeSession) =>
    projectKey === null || projectKeyOf(projects, s.cwd) === projectKey;
  const sections: SessionSection[] = found
    ? [
        { label: "Dans le titre", sessions: found.titles.filter(keep) },
        { label: "Dans les messages", sessions: found.messages.filter(keep) },
      ].filter((s) => s.sessions.length > 0)
    : groupByRecency(sessions.filter(keep), now);
  return {
    sections,
    buckets,
    projectKey,
    total: sections.reduce((n, s) => n + s.sessions.length, 0),
  };
}

/**
 * Whether a project filter must fall. Only on what is known for sure: with a
 * searchable query, once the answer to that very query is in and leaves nothing
 * in the project (before, the view holds titles alone, and the project may
 * simply not have been counted yet); without one, as soon as the project is empty.
 */
export function projectFilterFalls(args: {
  projectFilter: string | null;
  /** The filter as the view kept it: null when the project has nothing left. */
  viewProjectKey: string | null;
  /** The query is long enough to search. */
  searchable: boolean;
  /** The answer of the backend to the current query is in. */
  answered: boolean;
}): boolean {
  if (args.projectFilter === null || args.viewProjectKey !== null) return false;
  return !args.searchable || args.answered;
}

/** The first `limit` cards over the sections, the last one cut short. */
export function limitSections(
  sections: SessionSection[],
  limit: number,
): SessionSection[] {
  const out: SessionSection[] = [];
  let left = limit;
  for (const section of sections) {
    if (left <= 0) break;
    out.push(
      section.sessions.length <= left
        ? section
        : { ...section, sessions: section.sessions.slice(0, left) },
    );
    left -= section.sessions.length;
  }
  return out;
}

// Warming and releasing the index run one after the other: a quick close then
// reopen must not see the late release of the first open undo the second warm.
let indexLane: Promise<unknown> = Promise.resolve();
function inIndexLane<T>(call: () => Promise<T>): Promise<T> {
  const run = indexLane.then(call, call);
  indexLane = run.catch(() => undefined);
  return run;
}

/**
 * The sessions overlay's data: the list and the search index (both loaded at
 * open, the index let go at close), the debounced backend search, the project
 * filter, and how many cards are drawn.
 */
export function useSessionsSearch(open: boolean, projects: Project[]) {
  const [sessions, setSessions] = useState<ClaudeSession[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // The index is read from disk on the first open of the app's life: seconds.
  const [preparing, setPreparing] = useState(false);
  // "Now" is frozen at open: the dates must not drift while the layer is up.
  const [now, setNow] = useState(0);
  const [query, setQuery] = useState("");
  const [matches, setMatches] = useState<SessionMatch[] | null>(null);
  const [searching, setSearching] = useState(false);
  // The (trimmed) query `matches` answers: a stale answer is not the current one.
  const [answeredQuery, setAnsweredQuery] = useState<string | null>(null);
  const [projectFilter, setProjectFilter] = useState<string | null>(null);
  const [limit, setLimit] = useState(PAGE);
  const warmed = useRef<Promise<unknown>>(Promise.resolve());
  // Only the newest search may write results: a slower earlier one landing
  // late would overwrite the current query's.
  const searchSeq = useRef(0);

  const terms = useMemo(() => queryTerms(query), [query]);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setLoading(true);
    setError(null);
    setPreparing(true);
    setNow(Date.now());
    const warm = inIndexLane(() => backendInvoke("warm_session_index")).catch(
      () => undefined,
    );
    warmed.current = warm;
    void warm.then(() => {
      if (!cancelled) setPreparing(false);
    });
    backendInvoke<ClaudeSession[]>("list_claude_sessions")
      .then((list) => {
        if (!cancelled) setSessions(list);
      })
      .catch((e) => {
        if (!cancelled) setError(String(e));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
      searchSeq.current += 1;
      void inIndexLane(() => backendInvoke("release_session_index")).catch(
        () => undefined,
      );
      setSessions([]);
      setQuery("");
      setMatches(null);
      setAnsweredQuery(null);
      setSearching(false);
      setProjectFilter(null);
      setLimit(PAGE);
    };
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const seq = ++searchSeq.current;
    if (terms.length === 0) {
      setMatches(null);
      setAnsweredQuery(null);
      setSearching(false);
      return;
    }
    setSearching(true);
    const timer = window.setTimeout(() => {
      const q = query.trim();
      void warmed.current
        .then(() =>
          backendInvoke<SessionMatch[]>("search_claude_sessions", { query: q }),
        )
        .then((hits) => {
          if (seq !== searchSeq.current) return;
          setMatches(hits);
          setAnsweredQuery(q);
        })
        .catch(() => {
          if (seq !== searchSeq.current) return;
          setMatches([]);
          setAnsweredQuery(q);
        })
        .finally(() => {
          if (seq === searchSeq.current) setSearching(false);
        });
    }, SEARCH_DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
    // `query` and `terms` move together; `terms` alone says when to search.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, query]);

  const view = useMemo(
    () =>
      buildSessionsView({
        sessions,
        projects,
        query,
        matches,
        projectKey: projectFilter,
        now,
      }),
    [sessions, projects, query, matches, projectFilter, now],
  );

  // A filter on a project that has no result left falls, once the answer to
  // the current query is in (until then the project may not be counted yet).
  const answered = answeredQuery !== null && answeredQuery === query.trim();
  useEffect(() => {
    if (
      projectFilterFalls({
        projectFilter,
        viewProjectKey: view.projectKey,
        searchable: terms.length > 0,
        answered,
      })
    ) {
      setProjectFilter(null);
    }
  }, [projectFilter, view.projectKey, terms.length, answered]);

  const shown = useMemo(
    () => limitSections(view.sections, limit),
    [view.sections, limit],
  );

  // The headers state each section's whole size, whatever part is drawn.
  const sectionSizes = useMemo(
    () =>
      Object.fromEntries(
        view.sections.map((s) => [s.label, s.sessions.length]),
      ),
    [view.sections],
  );

  const changeQuery = useCallback((next: string) => {
    setQuery(next);
    setLimit(PAGE);
  }, []);
  const selectProject = useCallback((key: string | null) => {
    setProjectFilter(key);
    setLimit(PAGE);
  }, []);
  const showMore = useCallback(() => setLimit((n) => n + PAGE), []);

  return {
    loading,
    error,
    preparing,
    now,
    query,
    setQuery: changeQuery,
    terms,
    searching,
    matches,
    buckets: view.buckets,
    projectKey: view.projectKey,
    selectProject,
    total: view.total,
    sections: shown,
    sectionSizes,
    hasMore: shown.reduce((n, s) => n + s.sessions.length, 0) < view.total,
    showMore,
    sessions,
  };
}
