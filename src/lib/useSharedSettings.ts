import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { RemoteSnapshot } from "@/lib/remoteSnapshot";
import {
  mergeSharedSettings,
  pickSharedSettings,
  stampSetting,
  type SettingDates,
  type SharedSettingKey,
  type SharedSettingsPayload,
} from "@/lib/sharedSettings";
import { validateSharedSetting } from "@/store";

interface Options {
  /** The store is read: nothing is taken from the other machine before. */
  loaded: boolean;
  /** The shared settings as the page holds them now (memoized). */
  current: Partial<Record<SharedSettingKey, unknown>>;
  /**
   * Sets a setting from a received, validated value: the page's own setters,
   * so their effects run (notifications in Rust, the palette...). These must
   * not stamp a date.
   */
  apply: Record<SharedSettingKey, (value: unknown) => void>;
  /** The other machine's last snapshot (`usePeerState`), null with no link. */
  peer: RemoteSnapshot | null;
}

/**
 * Keeps Alexis's tastes the same on both machines (`sharedSettings.ts`).
 * `stamp(key)` notes a change made by the user here; `payload` goes into the
 * snapshot published to the other machine; what that machine's snapshot has
 * newer is applied here, with its date (no new one, so it is not sent back).
 * With no link `peer` stays null and nothing happens.
 */
export function useSharedSettings({ loaded, current, apply, peer }: Options): {
  dates: SettingDates;
  /** Replaces the dates with those saved in the store, at load. */
  loadDates: (dates: SettingDates) => void;
  /** The user changed `key` here, now. */
  stamp: (key: SharedSettingKey) => void;
  payload: SharedSettingsPayload;
} {
  const [dates, setDates] = useState<SettingDates>({});
  const datesRef = useRef(dates);
  const currentRef = useRef(current);
  const applyRef = useRef(apply);
  // Declared before the receive effect below, which reads these refs: the order matters.
  useEffect(() => {
    currentRef.current = current;
    applyRef.current = apply;
  }, [current, apply]);

  const loadDates = useCallback((saved: SettingDates) => {
    datesRef.current = saved;
    setDates(saved);
  }, []);

  const stamp = useCallback((key: SharedSettingKey) => {
    datesRef.current = stampSetting(datesRef.current, key, Date.now());
    setDates(datesRef.current);
  }, []);

  const received = peer?.sharedSettings;
  useEffect(() => {
    if (!loaded || !received) return;
    const merge = mergeSharedSettings(
      received,
      currentRef.current,
      datesRef.current,
      validateSharedSetting,
    );
    if (merge.dates === datesRef.current) return;
    datesRef.current = merge.dates;
    setDates(merge.dates);
    for (const key of Object.keys(merge.changes) as SharedSettingKey[])
      applyRef.current[key](merge.changes[key]);
  }, [loaded, received]);

  const payload = useMemo(
    () => ({ values: pickSharedSettings(current), at: dates }),
    [current, dates],
  );
  return { dates, loadDates, stamp, payload };
}
