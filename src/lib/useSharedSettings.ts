import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { isDebugBuild } from "@/lib/buildKind";
import type { RemoteSnapshot } from "@/lib/remoteSnapshot";
import {
  SHARED_SETTINGS,
  mergeSharedSettings,
  pickSharedSettings,
  stampSetting,
  type SettingDates,
  type SharedSettingKey,
  type SharedSettingsPayload,
} from "@/lib/sharedSettings";
import { fromSameBuild } from "@/lib/sharedProjects";
import { validateSharedSetting } from "@/store";

/**
 * One shared setting as the page holds it: its current value and its setter.
 * The setter is the page's own, so its effects run (notifications in Rust, the
 * palette, the chats' sleep...); it must not date the change.
 */
export interface SettingBinding<T> {
  value: T;
  set: (value: T) => void;
}

/** The one declaration a shared setting needs in the page (plus its validator). */
export type SettingBindings<V> = { [K in keyof V]: SettingBinding<V[K]> };

interface Options<V extends Record<SharedSettingKey, unknown>> {
  /** The store is read: nothing is taken from the other machine before. */
  loaded: boolean;
  settings: SettingBindings<V>;
  /** The other machine's last snapshot (`usePeerState`), null with no link. */
  peer: RemoteSnapshot | null;
}

function sameValues(
  a: Partial<Record<SharedSettingKey, unknown>>,
  b: Partial<Record<SharedSettingKey, unknown>>,
): boolean {
  return SHARED_SETTINGS.every((key) => Object.is(a[key], b[key]));
}

/**
 * Keeps Alexis's tastes the same on both machines (`sharedSettings.ts`).
 * `change[key](value)` is what the user's own change calls: the setter, then
 * the date. `stamp(key)` dates the value already applied (a button edit applied
 * as it is typed, dated when the edit ends). `payload` goes into the snapshot
 * published to the other machine; what that machine's snapshot has newer is
 * applied here, with its date (no new one, so it is not sent back). With no
 * link `peer` stays null and nothing happens. A debug build and a release one
 * never exchange their settings (`fromSameBuild`): the Mac's debug app links
 * to the real pc1 and shares the installed app's store.
 */
export function useSharedSettings<V extends Record<SharedSettingKey, unknown>>({
  loaded,
  settings,
  peer,
}: Options<V>): {
  dates: SettingDates;
  /** Replaces the dates with those saved in the store, at load. */
  loadDates: (dates: SettingDates) => void;
  /** The user changed `key` here, now. */
  stamp: (key: SharedSettingKey) => void;
  change: { [K in keyof V]: (value: V[K]) => void };
  /**
   * An edit still being typed: applied here, but the other machine keeps being
   * sent the value from before it until `stamp(key)` ends the typing.
   */
  draft: { [K in keyof V]: (value: V[K]) => void };
  /** What goes into the snapshot; undefined until the kind of build is known. */
  payload: SharedSettingsPayload | undefined;
} {
  const [dates, setDates] = useState<SettingDates>({});
  // Whether this is a debug build (`fromSameBuild`): nothing is sent or
  // taken until it is known.
  const [debug, setDebug] = useState<boolean | null>(null);
  useEffect(() => {
    let live = true;
    void isDebugBuild().then((d) => {
      if (live) setDebug(d);
    });
    return () => {
      live = false;
    };
  }, []);
  const datesRef = useRef(dates);
  const settingsRef = useRef(settings);
  // Declared before the receive effect below, which reads this ref: the order matters.
  useEffect(() => {
    settingsRef.current = settings;
  }, [settings]);

  // The values, as one object that only changes when one of them does (the
  // snapshot is rebuilt from it). Kept in step during the render, never a
  // render late: a new date must not go out beside the old value.
  const latest: Partial<Record<SharedSettingKey, unknown>> = {};
  for (const key of SHARED_SETTINGS) latest[key] = settings[key].value;
  const [current, setCurrent] = useState(latest);
  if (!sameValues(current, latest)) setCurrent(latest);
  const currentRef = useRef(current);
  useEffect(() => {
    currentRef.current = current;
  }, [current]);

  const loadDates = useCallback((saved: SettingDates) => {
    datesRef.current = saved;
    setDates(saved);
  }, []);

  // The last dated value of a setting being typed, which is what goes out
  // meanwhile (a half-typed command must not travel under the old date).
  const [held, setHeld] = useState<Partial<Record<SharedSettingKey, unknown>>>(
    {},
  );
  const heldRef = useRef(held);
  const release = useCallback((key: SharedSettingKey) => {
    if (!(key in heldRef.current)) return;
    const { [key]: _gone, ...rest } = heldRef.current;
    heldRef.current = rest;
    setHeld(rest);
  }, []);
  // A value the other machine would refuse is not dated: a colour being typed
  // (`#12`) goes out once it is whole, not before.
  const date = useCallback(
    (key: SharedSettingKey, value: unknown) => {
      release(key);
      if (validateSharedSetting(key, value) === undefined) return;
      datesRef.current = stampSetting(datesRef.current, key, Date.now());
      setDates(datesRef.current);
    },
    [release],
  );
  const stamp = useCallback(
    (key: SharedSettingKey) => date(key, currentRef.current[key]),
    [date],
  );

  // A binding's setter takes its own type; what reaches it is a validated value
  // (received) or the page's own (changed), so the casts only restate that.
  const setOf = (key: SharedSettingKey) =>
    (settingsRef.current[key] as SettingBinding<unknown>).set;
  const { change, draft } = useMemo(() => {
    type Fns = Partial<Record<SharedSettingKey, (value: unknown) => void>>;
    const changes: Fns = {};
    const drafts: Fns = {};
    for (const key of SHARED_SETTINGS) {
      changes[key] = (value) => {
        setOf(key)(value);
        date(key, value);
      };
      drafts[key] = (value) => {
        if (!(key in heldRef.current)) {
          heldRef.current = {
            ...heldRef.current,
            [key]: currentRef.current[key],
          };
          setHeld(heldRef.current);
        }
        setOf(key)(value);
      };
    }
    type Of = { [K in keyof V]: (value: V[K]) => void };
    return { change: changes as Of, draft: drafts as Of };
  }, [date]);

  const received = peer?.sharedSettings;
  useEffect(() => {
    if (!loaded || !received) return;
    if (debug === null || !fromSameBuild(received, debug)) return;
    const merge = mergeSharedSettings(
      received,
      currentRef.current,
      datesRef.current,
      validateSharedSetting,
    );
    if (merge.dates === datesRef.current) return;
    datesRef.current = merge.dates;
    setDates(merge.dates);
    for (const key of Object.keys(merge.changes) as SharedSettingKey[]) {
      // The other machine's newer value replaces what was being typed.
      release(key);
      setOf(key)(merge.changes[key]);
    }
  }, [loaded, received, debug, release]);

  const payload = useMemo<SharedSettingsPayload | undefined>(
    () =>
      debug === null
        ? undefined
        : {
            values: { ...pickSharedSettings(current), ...held },
            at: dates,
            ...(debug ? { debug: true as const } : {}),
          },
    [current, dates, held, debug],
  );
  return { dates, loadDates, stamp, change, draft, payload };
}
