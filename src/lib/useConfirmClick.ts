import { useCallback, useEffect, useRef, useState } from "react";
import { CONFIRM_MS, confirmClick } from "@/lib/reminderMenu";

/**
 * A button that asks twice: the first click arms it (`armed`, for the label
 * to say « Confirmer »), a second within `CONFIRM_MS` runs `onConfirm` (not a
 * double-click's, see `confirmClick`); left alone, it disarms itself.
 */
export function useConfirmClick(onConfirm: () => void) {
  const [armed, setArmed] = useState(false);
  const armedAt = useRef<number | null>(null);
  const timer = useRef<number | undefined>(undefined);
  const latest = useRef(onConfirm);
  useEffect(() => {
    latest.current = onConfirm;
  });
  useEffect(() => () => window.clearTimeout(timer.current), []);

  const click = useCallback(() => {
    const next = confirmClick(armedAt.current, Date.now());
    // A double-click: still armed, its disarming timer left running.
    if (!next.run && next.armedAt === armedAt.current) return;
    window.clearTimeout(timer.current);
    armedAt.current = next.armedAt;
    setArmed(next.armedAt !== null);
    if (next.armedAt !== null) {
      timer.current = window.setTimeout(() => {
        armedAt.current = null;
        setArmed(false);
      }, CONFIRM_MS);
    }
    if (next.run) latest.current();
  }, []);

  return { armed, click };
}
