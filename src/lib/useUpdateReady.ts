import { useCallback, useEffect, useMemo, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import type { AgentStateValue } from "@/lib/agentState";
import { subscribeStable } from "@/lib/tauriEvents";
import { busySessions, NO_UPDATE, type UpdateStatus } from "@/lib/updateReady";
import { useMounted } from "@/lib/useMounted";
import type { Tab } from "@/types";

/**
 * The « Mettre à jour » button's engine (docs/portage-mac.md): whether this
 * machine has built a newer Arkadia (`self_update.rs`), the sessions a
 * restart would cut off, and the two answers: `apply()` restarts now,
 * `defer()` keeps Arkadia open and leaves the version to its next opening
 * (the button hides until another version is ready). Pass the badges' pane
 * states (`effectivePaneStates` in App): only this machine's tabs count.
 */
export function useUpdateReady(
  tabs: Tab[],
  paneStates: Record<string, AgentStateValue>,
) {
  const [status, setStatus] = useState<UpdateStatus>(NO_UPDATE);
  const [restarting, setRestarting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const mounted = useMounted();

  useEffect(() => {
    // An event newer than the first read wins over it.
    let heard = false;
    let alive = true;
    // A version gone (a new build started) ends a restart asked for it: the
    // next one is offered anew, never restarted on an old click.
    const receive = (next: UpdateStatus) => {
      setStatus(next);
      if (!next.ready) setRestarting(false);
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

  const apply = useCallback(() => {
    setError(null);
    setRestarting(true);
    // Success quits Arkadia: only a refusal comes back.
    invoke("update_apply").catch((e: unknown) => {
      if (!mounted.current) return;
      setRestarting(false);
      setError(String(e));
    });
  }, [mounted]);

  const defer = useCallback(() => {
    setError(null);
    // Rust answers with an `update-status` saying `deferred`.
    invoke("update_defer").catch((e: unknown) => {
      if (mounted.current) setError(String(e));
    });
  }, [mounted]);

  return {
    ready: status.ready && !status.deferred,
    status,
    busySessions: busy,
    restarting,
    error,
    apply,
    defer,
  };
}
