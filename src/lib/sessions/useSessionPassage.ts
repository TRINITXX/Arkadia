import { useMemo } from "react";
import { backendInvoke } from "@/lib/bridge";
import type { ListedSession, SessionPassage } from "@/lib/sessionsIndex";

/** Passages kept before the cache starts over: a ruler's worth, many times over. */
const MAX_CACHED = 400;

export type PassageLookup = (
  session: ListedSession,
  at: number,
  query: string,
) => Promise<SessionPassage | null>;

/**
 * The message a ruler dot stands for. The first passages arrived with the
 * search and cost no call; the others are asked of the backend once per
 * session, position and query. A failed ask is not kept: the next hover retries.
 */
export function createPassageLookup(
  fetchPassage: (
    path: string,
    at: number,
    query: string,
  ) => Promise<SessionPassage | null>,
): PassageLookup {
  const cache = new Map<string, Promise<SessionPassage | null>>();
  return (session, at, query) => {
    const known = session.hit?.passages?.find((p) => p.at === at);
    if (known) return Promise.resolve(known);
    const key = `${session.path}\n${at}\n${query}`;
    const cached = cache.get(key);
    if (cached) return cached;
    if (cache.size >= MAX_CACHED) cache.clear();
    const pending = fetchPassage(session.path, at, query).catch(() => {
      cache.delete(key);
      return null;
    });
    cache.set(key, pending);
    return pending;
  };
}

export function usePassageLookup(): PassageLookup {
  return useMemo(
    () =>
      createPassageLookup((path, at, query) =>
        backendInvoke<SessionPassage | null>("session_passage", {
          path,
          at,
          query,
        }),
      ),
    [],
  );
}
