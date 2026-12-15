import { useCallback, useEffect, useMemo, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import type { AgentStateValue } from "@/lib/agentState";
import { subscribeStable } from "@/lib/tauriEvents";
import {
  applyDelay,
  busySessions,
  NO_UPDATE,
  type ApplyMode,
  type UpdateStatus,
} from "@/lib/updateReady";
import { useMounted } from "@/lib/useMounted";
import type { Tab } from "@/types";

/**
 * The « Mettre à jour » button's engine (docs/portage-mac.md): whether this
 * machine has built a newer Arkadia (`self_update.rs`), the sessions a
 * restart would cut off, and the restart itself. `apply(true)` restarts at
 * once; `apply(false)` waits until no session works, then restarts.
 * `cancel()` drops a waiting restart. Pass the badges' pane states
 * (`effectivePaneStates` in App): only this machine's tabs count.
 */
export function useUpdateReady(
  tabs: Tab[],
  paneStates: Record<string, AgentStateValue>,
) {
  const [status, setStatus] = useState<UpdateStatus>(NO_UPDATE);
  const [mode, setMode] = useState<ApplyMode | null>(null);
  const [error, setError] = useState<string | null>(null);
  const mounted = useMounted();

  useEffect(() => {
    // An event newer than the first read wins over it.
    let heard = false;
    let alive = true;
    // A version gone (a new build started) drops a waiting restart: the
    // next one is offered anew, never applied on an old click.
    const receive = (next: UpdateStatus) => {
      setStatus(next);
      if (!next.ready) setMode(null);
    };
    const dispose = subscribeStable<UpdateStatus>(
      listen,
      "update-status",
      (next) => {
        heard = true;
        receive(next);
      },
    );
    invoke<UpdateStatus>("update_status")
      .then((first) => {
        if (alive && !heard) receive(first);
      })
      .catch(() => {});
    return () => {
      alive = false;
      dispose();
    };
  }, []);

  const busy = useMemo(
    () => busySessions(tabs, paneStates),
    [tabs, paneStates],
  );
  const pending = status.ready ? mode : null;
  const delay = applyDelay(pending, busy.length);

  useEffect(() => {
    if (delay === null) return;
    const timer = window.setTimeout(() => {
      // Success quits Arkadia: only a refusal comes back.
      invoke("update_apply").catch((e: unknown) => {
        if (!mounted.current) return;
        setMode(null);
        setError(String(e));
      });
    }, delay);
    return () => window.clearTimeout(timer);
  }, [delay, mounted]);

  const apply = useCallback((now: boolean) => {
    setError(null);
    setMode(now ? "now" : "whenIdle");
  }, []);
  const cancel = useCallback(() => setMode(null), []);

  return {
    ready: status.ready,
    status,
    busySessions: busy,
    /** A restart asked for and not done yet. */
    pending,
    error,
    apply,
    cancel,
  };
}
