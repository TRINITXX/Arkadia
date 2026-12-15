import { useEffect, useRef, useState } from "react";
import { SIMULATOR_URL } from "@/lib/artifactTabs";

export type SimulatorState = "waiting" | "ready" | "unreachable";

const POLL_MS = 2000;
const PROBE_TIMEOUT_MS = 2000;
/** serve-sim takes about 20 s to start on the Mac: wait a good while more. */
const GIVE_UP_MS = 90_000;

/**
 * Whether serve-sim answers on `url` (`SIMULATOR_URL` by default). Its
 * window only opens once it does: the hook that opens the tab starts
 * serve-sim and the SSH tunnel
 * detached (`~/.claude/hooks/simulator-panel.mjs`), so the page may not be
 * there yet, and a page that failed to connect never retries by itself.
 * `attempt` restarts the wait (the reload button); coming back to the tab
 * after serve-sim answered shows its window as it was left, no new wait. A
 * `no-cors` fetch is opaque but settles only when something answered: a
 * refused or reset connection rejects.
 */
export function useSimulatorReady(
  active: boolean,
  attempt: number,
  url: string = SIMULATOR_URL,
): SimulatorState {
  // The attempts serve-sim answered, and the one that gave up waiting: a
  // new attempt is "waiting" from its first render.
  const [answered, setAnswered] = useState<number | null>(null);
  const [gaveUp, setGaveUp] = useState<number | null>(null);
  const answeredRef = useRef<number | null>(null);

  useEffect(() => {
    if (!active || answeredRef.current === attempt) return;
    setGaveUp(null);
    let alive = true;
    const startedAt = Date.now();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const probe = () => {
      window
        .fetch(url, {
          mode: "no-cors",
          cache: "no-store",
          signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
        })
        .then(() => {
          if (!alive) return;
          answeredRef.current = attempt;
          setAnswered(attempt);
        })
        .catch(() => {
          if (!alive) return;
          if (Date.now() - startedAt > GIVE_UP_MS) {
            setGaveUp(attempt);
            return;
          }
          timer = setTimeout(probe, POLL_MS);
        });
    };
    probe();
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [active, attempt, url]);

  if (answered === attempt) return "ready";
  return gaveUp === attempt ? "unreachable" : "waiting";
}
