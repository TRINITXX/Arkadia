import { useEffect, useMemo, useRef, useState } from "react";
import type { AccountMark } from "@/lib/accounts";
import type { AgentStateValue } from "@/lib/agentState";
import {
  markRemote,
  startPeerLink,
  unmarkRemote,
  usePeerState,
} from "@/lib/paneTransport";
import {
  localHost,
  NO_REMOTE_HOST,
  otherHost,
  remoteHostFromSnapshot,
  remotePaneIds,
  type RemoteHostData,
} from "@/lib/remoteTabs";
import type { Project, Tab } from "@/types";

export interface RemoteHost {
  /** The link to the other machine is up. Down: the data below is its last
   *  snapshot, and its tabs show greyed. */
  connected: boolean;
  /** Its projects this machine does not have. */
  projects: Project[];
  tabs: Tab[];
  paneAgentStates: Record<string, AgentStateValue>;
  accountMarks: Record<string, AccountMark>;
  claudePaneIds: ReadonlySet<string>;
}

const REMOTE_HOST = otherHost(localHost());

/**
 * The other machine's tabs, projects and pane states, from the peer link's
 * snapshot (kept while it is away). `localProjects`: this machine's projects,
 * so the ones both have are not repeated as remote-only.
 *
 * Keeps the remote-pane registry (`markRemote`) in step: a pane is marked
 * before its tab is returned (a child's first effect already routes through
 * the peer link), and unmarked once its tab has left what is returned.
 */
export function useRemoteHost(localProjects: readonly Project[]): RemoteHost {
  const { connected, state } = usePeerState();
  const idsKey = localProjects
    .map((p) => p.id)
    .sort()
    .join("\n");
  const built = useMemo(
    () =>
      remoteHostFromSnapshot(state, new Set(idsKey.split("\n")), REMOTE_HOST),
    [state, idsKey],
  );
  const [ready, setReady] = useState<RemoteHostData>(NO_REMOTE_HOST);
  const marked = useRef(new Set<string>());

  useEffect(() => {
    const wanted = remotePaneIds(built.tabs);
    for (const id of wanted) {
      markRemote(id);
      marked.current.add(id);
    }
    if (ready !== built) setReady(built);
    // Still drawn this render: what `ready` has, and what `built` brings.
    const shown = remotePaneIds(ready.tabs);
    for (const id of [...marked.current]) {
      if (wanted.has(id) || shown.has(id)) continue;
      unmarkRemote(id);
      marked.current.delete(id);
    }
  }, [built, ready]);

  useEffect(() => {
    // The link only starts on the first `markRemote`, which waits for a
    // snapshot, which waits for the link: start it with the page.
    void startPeerLink();
    const set = marked.current;
    return () => {
      for (const id of set) unmarkRemote(id);
      set.clear();
    };
  }, []);

  return useMemo(
    () => ({
      connected,
      projects: ready.projects,
      tabs: ready.tabs,
      paneAgentStates: ready.paneAgentStates,
      accountMarks: ready.accountMarks,
      claudePaneIds: ready.claudePaneIds,
    }),
    [connected, ready],
  );
}
