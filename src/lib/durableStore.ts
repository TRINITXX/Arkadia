/**
 * Crash-resilient persistence for the `@tauri-apps/plugin-store` settings file.
 *
 * The plugin writes store files with a non-atomic in-place `fs::write` and, on a
 * corrupt/truncated file, silently starts with an empty cache. PC crashes on
 * 2026-07-17 and 2026-12-01 tore `store.json` AND every backup at once: the
 * backups rotated on each save (~3 saves/s), so all of them were mid-flush
 * when the power went. This module layers on top of the plugin:
 *
 *   - backups written whole through `BackupFiles` (temp file + flush + rename,
 *     in Rust): a crash leaves the old copy or the new one, never a torn file;
 *   - backups spaced in time (`BackupTier`): one copy follows every save, and
 *     pairs of copies refreshed at most once an hour / once a day, so at any
 *     moment one copy is at least 1 h old and one at least 24 h old. A bad state
 *     (a reset after a crash, a bug that empties the projects) cannot reach
 *     every copy within seconds;
 *   - a write-gate, so only HEALTHY snapshots ever enter the backups;
 *   - a load-time guard that restores from the newest healthy backup when the
 *     primary is corrupt/empty, and heals the primary in place.
 *
 * It is deliberately free of any `@tauri-apps` import so the logic is unit-
 * testable with in-memory fakes. Callers inject the primary and the file I/O.
 */

export type Entries = Array<[string, unknown]>;

/** Structural subset of the plugin's `Store` that this module relies on. */
export interface KvStore {
  get<T = unknown>(key: string): Promise<T | undefined>;
  set(key: string, value: unknown): Promise<void>;
  entries(): Promise<Entries>;
  save(): Promise<void>;
}

/** Whole-file access to the backup files, by bare file name. */
export interface BackupFiles {
  /** The file's text, or null when it is missing or unreadable. */
  read(name: string): Promise<string | null>;
  /** Replaces the file whole: never leaves a torn file behind on a crash. */
  write(name: string, text: string): Promise<void>;
}

/**
 * A group of backup slots refreshed together. When the newest slot of the tier
 * is at least `spacingMs` old, the next healthy save overwrites its OLDEST
 * slot. With 2 slots, the copy left untouched is therefore always at least
 * `spacingMs` old. `spacingMs: 0` follows every save.
 */
export interface BackupTier {
  slots: number;
  spacingMs: number;
}

export interface DurableSpec {
  /** File base name, e.g. "store" → primary "store.json", backups "store.bakN.json". */
  base: string;
  /** Backup tiers, numbered in order: the first tier's slots are bak1, bak2… */
  tiers: BackupTier[];
  /** True when a snapshot of `entries` is worth keeping and trusting. */
  isHealthy: (entries: Entries) => boolean;
}

export interface DurableOptions {
  /** Main window: `true` (may write/heal). Popup: `false` (read-only). */
  heal: boolean;
  /** Injectable clock for deterministic tests. Defaults to `Date.now`. */
  now?: () => number;
}

export interface Snapshot {
  savedAt: number;
  data: Entries;
}

export type LoadStatus = "healthy" | "restored" | "empty";

export const HOUR_MS = 60 * 60 * 1000;
export const DAY_MS = 24 * HOUR_MS;

const SNAPSHOT_KEY = "snapshot";

/** Backup file name for a 1-based slot, e.g. `backupName("store", 2)` → "store.bak2.json". */
export function backupName(base: string, slot: number): string {
  return `${base}.bak${slot}.json`;
}

/** The 1-based slot numbers of each tier, e.g. [[1], [2, 3], [4, 5]]. */
export function tierSlots(spec: DurableSpec): number[][] {
  let next = 1;
  return spec.tiers.map((tier) =>
    Array.from({ length: tier.slots }, () => next++),
  );
}

function asSnapshot(raw: unknown): Snapshot | null {
  if (!raw || typeof raw !== "object") return null;
  const s = raw as { savedAt?: unknown; data?: unknown };
  if (typeof s.savedAt !== "number" || !Array.isArray(s.data)) return null;
  return { savedAt: s.savedAt, data: s.data as Entries };
}

/** Reads a slot's snapshot, or null if the file is missing/empty/torn. */
async function readSlot(
  files: BackupFiles,
  base: string,
  slot: number,
): Promise<Snapshot | null> {
  let text: string | null;
  try {
    text = await files.read(backupName(base, slot));
  } catch {
    return null;
  }
  if (!text) return null;
  try {
    const parsed = JSON.parse(text) as Record<string, unknown> | null;
    return asSnapshot(parsed?.[SNAPSHOT_KEY]);
  } catch {
    return null;
  }
}

/**
 * The most recent healthy backup, or null: the newest healthy copy of the
 * FIRST tier that has one. The first tier follows every save, so with a sane
 * clock it is the newest anyway; going by tier rather than by `savedAt` keeps
 * a restore right after the clock moved back. Ties on `savedAt` resolve to the
 * higher slot index.
 */
export async function readNewestHealthyBackup(
  files: BackupFiles,
  spec: DurableSpec,
): Promise<Snapshot | null> {
  for (const slots of tierSlots(spec)) {
    let best: Snapshot | null = null;
    for (const slot of slots) {
      const snap = await readSlot(files, spec.base, slot);
      if (!snap || !spec.isHealthy(snap.data)) continue;
      if (!best || snap.savedAt >= best.savedAt) best = snap;
    }
    if (best) return best;
  }
  return null;
}

/**
 * The slot of `slots` to overwrite now, or null when the tier is not due yet.
 * Due = no valid slot dated up to `now`, or the newest such slot is at least
 * `spacingMs` old. The target is a slot dated in the future if any (the clock
 * moved back: that copy is the recent one, never the old one this tier
 * protects), else the slot with the smallest `savedAt`, a missing or torn slot
 * counting as the oldest; ties go to the lowest slot index.
 */
async function pickDueSlot(
  files: BackupFiles,
  base: string,
  slots: number[],
  spacingMs: number,
  now: number,
): Promise<number | null> {
  if (slots.length === 0) return null;
  if (slots.length === 1 && spacingMs === 0) return slots[0]; // always due
  let newestPastAt = -Infinity;
  let futureSlot: number | null = null;
  let futureAt = -Infinity;
  let oldestSlot = slots[0];
  let oldestAt = Infinity;
  for (const slot of slots) {
    const snap = await readSlot(files, base, slot);
    const at = snap ? snap.savedAt : -Infinity;
    if (at > now) {
      if (at > futureAt) {
        futureAt = at;
        futureSlot = slot;
      }
      continue;
    }
    if (at > newestPastAt) newestPastAt = at;
    if (at < oldestAt) {
      oldestAt = at;
      oldestSlot = slot;
    }
  }
  if (now - newestPastAt < spacingMs) return null;
  return futureSlot ?? oldestSlot;
}

async function writeBackup(
  files: BackupFiles,
  spec: DurableSpec,
  data: Entries,
  now: () => number,
): Promise<void> {
  const at = now();
  const text = JSON.stringify(
    { [SNAPSHOT_KEY]: { savedAt: at, data } },
    null,
    2,
  );
  const slotsByTier = tierSlots(spec);
  for (let i = 0; i < spec.tiers.length; i++) {
    const slot = await pickDueSlot(
      files,
      spec.base,
      slotsByTier[i],
      spec.tiers[i].spacingMs,
      at,
    );
    if (slot !== null) await files.write(backupName(spec.base, slot), text);
  }
}

/**
 * Write-gate: push the current primary state into the backups, but ONLY when it
 * is healthy and healing is enabled. Call right after every successful primary save.
 */
export async function pushBackupIfHealthy(
  files: BackupFiles,
  spec: DurableSpec,
  primary: KvStore,
  opts: DurableOptions,
): Promise<void> {
  if (!opts.heal) return; // popup / read-only: never writes
  const cur = await primary.entries();
  if (!spec.isHealthy(cur)) return; // never let an empty/reset state into the backups
  await writeBackup(files, spec, cur, opts.now ?? Date.now);
}

/**
 * Load-time guard. Returns the entries the caller should use, plus a status:
 *  - "healthy": primary is fine (and the backups get seeded if none is healthy,
 *    when healing);
 *  - "restored": primary was corrupt/empty but a healthy backup was found — when
 *    healing, it is written back into the primary in place and a warning is logged;
 *  - "empty": nothing healthy anywhere → the primary's (empty) entries; the caller
 *    then falls back to its own defaults (true first run).
 */
export async function ensureDurableOnLoad(
  files: BackupFiles,
  spec: DurableSpec,
  primary: KvStore,
  opts: DurableOptions,
): Promise<{ status: LoadStatus; entries: Entries }> {
  const now = opts.now ?? Date.now;
  const cur = await primary.entries();

  if (spec.isHealthy(cur)) {
    if (opts.heal && (await readNewestHealthyBackup(files, spec)) === null) {
      await writeBackup(files, spec, cur, now); // seed-on-load
    }
    return { status: "healthy", entries: cur };
  }

  const newest = await readNewestHealthyBackup(files, spec);
  if (newest) {
    if (opts.heal) {
      for (const [k, v] of newest.data) await primary.set(k, v);
      await primary.save(); // heal the primary in place
      console.warn(
        `[durableStore] ${spec.base}: primary unhealthy on load → restored backup (savedAt=${newest.savedAt})`,
      );
    }
    return { status: "restored", entries: newest.data };
  }

  return { status: "empty", entries: cur };
}
