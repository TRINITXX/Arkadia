import { useCallback, useEffect, useRef, useState } from "react";
import {
  answeredError,
  answeredTabId,
  pendingTab,
  settlePending,
  type PendingTab,
} from "@/lib/hostTabs";
import { peerNewTab } from "@/lib/peerActions";
import type { Tab } from "@/types";

/**
 * Opens tabs on the other machine and says when each one arrives. The tab
 * appears through the other machine's snapshot (`remoteTabs`), not as the
 * answer to the request: `onArrived(projectId, tabId)` is called once it is
 * there (the answer's tab id when it names one, else the project's first tab
 * that was not there at the request), and the wait is dropped after
 * `PENDING_TAB_MS`.
 */
export function useRemoteNewTab(
  remoteTabs: readonly Tab[],
  onArrived: (projectId: string, tabId: string) => void,
): {
  /** Rejects with the link's error; resolves once the other machine took it. */
  request: (projectId: string, chat: boolean) => Promise<void>;
  /**
   * Any other ask that opens a tab of `projectId` there (a toolbar button, a
   * reminder's « Lancer »): `send` makes it. Resolves with its answer, whose
   * tab is awaited unless it is a refusal (`error`); rejects as `send` does.
   */
  ask: (projectId: string, send: () => Promise<unknown>) => Promise<unknown>;
} {
  const [pending, setPending] = useState<PendingTab[]>([]);
  const tabsRef = useRef(remoteTabs);
  const arrivedRef = useRef(onArrived);
  useEffect(() => {
    tabsRef.current = remoteTabs;
    arrivedRef.current = onArrived;
  }, [remoteTabs, onArrived]);

  useEffect(() => {
    if (pending.length === 0) return;
    const now = Date.now();
    // Two requests for one project must not take the same arrival.
    const taken = new Set<string>();
    const waiting: PendingTab[] = [];
    for (const p of pending) {
      const free = remoteTabs.filter((t) => !taken.has(t.id));
      const verdict = settlePending(p, free, now);
      if (verdict.status === "arrived") {
        taken.add(verdict.tabId);
        arrivedRef.current(p.projectId, verdict.tabId);
      } else if (verdict.status === "waiting") waiting.push(p);
    }
    if (waiting.length !== pending.length) setPending(waiting);
    if (waiting.length === 0) return;
    const wake = Math.min(...waiting.map((p) => p.until)) - now;
    const timer = setTimeout(
      () =>
        setPending((cur) => {
          const kept = cur.filter((p) => p.until > Date.now());
          return kept.length === cur.length ? cur : kept;
        }),
      Math.max(0, wake) + 1,
    );
    return () => clearTimeout(timer);
  }, [pending, remoteTabs]);

  const ask = useCallback(
    async (projectId: string, send: () => Promise<unknown>) => {
      const mine = pendingTab(projectId, tabsRef.current, Date.now());
      setPending((cur) => [...cur, mine]);
      const drop = () => setPending((cur) => cur.filter((p) => p !== mine));
      let answer: unknown;
      try {
        answer = await send();
      } catch (err) {
        drop();
        throw err;
      }
      const tabId = answeredTabId(answer);
      if (answeredError(answer)) drop();
      else if (tabId)
        setPending((cur) => cur.map((p) => (p === mine ? { ...p, tabId } : p)));
      return answer;
    },
    [],
  );

  const request = useCallback(
    async (projectId: string, chat: boolean) => {
      await ask(projectId, () => peerNewTab(projectId, chat));
    },
    [ask],
  );

  return { request, ask };
}
