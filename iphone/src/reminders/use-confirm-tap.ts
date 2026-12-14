import { useCallback, useEffect, useRef, useState } from "react";
import { CONFIRM_MS, confirmClick } from "@/lib/reminderMenu";

/**
 * A button that asks twice, as the desktop's « Tout lancer » (`useConfirmClick`,
 * same `confirmClick` rule): the first tap arms it (`armed`, for the label
 * to say « Confirmer »), a second within `CONFIRM_MS` runs `onConfirm`; left
 * alone it disarms itself. A second tap on the heels of the first changes
 * nothing. `disarm`: the button went away.
 */
export function useConfirmTap(onConfirm: () => void) {
  const [armed, setArmed] = useState(false);
  const armedAt = useRef<number | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const latest = useRef(onConfirm);
  useEffect(() => {
    latest.current = onConfirm;
  });
  useEffect(() => () => clearTimeout(timer.current), []);

  const disarm = useCallback(() => {
    clearTimeout(timer.current);
    armedAt.current = null;
    setArmed(false);
  }, []);

  const press = useCallback(() => {
    const next = confirmClick(armedAt.current, Date.now());
    if (!next.run && next.armedAt === armedAt.current) return;
    clearTimeout(timer.current);
    armedAt.current = next.armedAt;
    setArmed(next.armedAt !== null);
    if (next.armedAt !== null) timer.current = setTimeout(disarm, CONFIRM_MS);
    if (next.run) latest.current();
  }, [disarm]);

  return { armed, press, disarm };
}
