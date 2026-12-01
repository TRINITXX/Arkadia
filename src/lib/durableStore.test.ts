import { describe, it, expect, vi } from "vitest";
import {
  DAY_MS,
  HOUR_MS,
  ensureDurableOnLoad,
  pushBackupIfHealthy,
  readNewestHealthyBackup,
  tierSlots,
  type BackupFiles,
  type DurableSpec,
  type Entries,
  type KvStore,
  type Snapshot,
} from "@/lib/durableStore";

// ── In-memory fake seams (no Tauri runtime) ────────────────────────────
// A "corrupt / missing / genuinely empty" primary is modelled identically as
// entries() === [] — from JS the plugin cannot tell them apart (the crate
// swallows a deserialize error and starts with an empty cache).

type FakeStore = KvStore & { map: Map<string, unknown>; saves: number };

function makeFakeStore(init: Entries = []): FakeStore {
  const s: FakeStore = {
    map: new Map<string, unknown>(init),
    saves: 0,
    async get<T = unknown>(key: string): Promise<T | undefined> {
      return s.map.get(key) as T | undefined;
    },
    async set(key: string, value: unknown): Promise<void> {
      s.map.set(key, value);
    },
    async entries(): Promise<Entries> {
      return [...s.map.entries()];
    },
    async save(): Promise<void> {
      s.saves += 1;
    },
  };
  return s;
}

type FakeFiles = BackupFiles & { texts: Map<string, string>; writes: string[] };

/** Seeds slot files with snapshots (or raw text, to model a torn file). */
function makeFiles(seed: Record<string, Snapshot | string> = {}): FakeFiles {
  const texts = new Map<string, string>();
  for (const [name, v] of Object.entries(seed)) {
    texts.set(
      name,
      typeof v === "string" ? v : JSON.stringify({ snapshot: v }),
    );
  }
  const f: FakeFiles = {
    texts,
    writes: [],
    async read(name) {
      return texts.get(name) ?? null;
    },
    async write(name, text) {
      f.writes.push(name);
      texts.set(name, text);
    },
  };
  return f;
}

function slotAt(files: FakeFiles, slot: number): number | undefined {
  const text = files.texts.get(`store.bak${slot}.json`);
  return text ? (JSON.parse(text).snapshot as Snapshot).savedAt : undefined;
}

// ── Test fixtures ──────────────────────────────────────────────────────
const proj = (id: string) => ({ id, name: id });
const healthy = (): Entries => [
  ["projects", [proj("p1")]],
  ["font", { family: "X", size: 14 }],
];

// Same layout as store.json: bak1 every save, bak2/3 hourly, bak4/5 daily.
const spec: DurableSpec = {
  base: "store",
  tiers: [
    { slots: 1, spacingMs: 0 },
    { slots: 2, spacingMs: HOUR_MS },
    { slots: 2, spacingMs: DAY_MS },
  ],
  isHealthy: (e) => {
    const p = e.find(([k]) => k === "projects")?.[1];
    return Array.isArray(p) && p.length > 0;
  },
};

const MIN = 60 * 1000;

describe("tierSlots", () => {
  it("numbers the slots tier after tier", () => {
    expect(tierSlots(spec)).toEqual([[1], [2, 3], [4, 5]]);
  });
});

describe("ensureDurableOnLoad", () => {
  it("healthy primary with an existing backup → healthy, no writes", async () => {
    const primary = makeFakeStore(healthy());
    const files = makeFiles({
      "store.bak1.json": { savedAt: 5, data: healthy() },
    });

    const res = await ensureDurableOnLoad(files, spec, primary, {
      heal: true,
      now: () => 999,
    });

    expect(res.status).toBe("healthy");
    expect(res.entries).toEqual(healthy());
    expect(primary.saves).toBe(0); // not healed
    expect(files.writes).toEqual([]); // not re-seeded
  });

  it("healthy primary with no backup → seeds one slot of each tier", async () => {
    const primary = makeFakeStore(healthy());
    const files = makeFiles();

    const res = await ensureDurableOnLoad(files, spec, primary, {
      heal: true,
      now: () => 1000,
    });

    expect(res.status).toBe("healthy");
    expect(files.writes).toEqual([
      "store.bak1.json",
      "store.bak2.json",
      "store.bak4.json",
    ]);
    const bak1 = JSON.parse(files.texts.get("store.bak1.json")!).snapshot;
    expect(bak1).toEqual({ savedAt: 1000, data: healthy() });
  });

  it("popup (heal:false) never seeds a healthy primary", async () => {
    const primary = makeFakeStore(healthy());
    const files = makeFiles();

    const res = await ensureDurableOnLoad(files, spec, primary, {
      heal: false,
      now: () => 1,
    });

    expect(res.status).toBe("healthy");
    expect(files.writes).toEqual([]);
  });

  it("corrupt/empty primary + healthy backup → restore + heal + one warn", async () => {
    const primary = makeFakeStore([]); // corrupt/empty
    const data = healthy();
    const files = makeFiles({ "store.bak4.json": { savedAt: 50, data } });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    const res = await ensureDurableOnLoad(files, spec, primary, {
      heal: true,
      now: () => 1,
    });

    expect(res.status).toBe("restored");
    expect(res.entries).toEqual(data);
    expect([...primary.map.entries()]).toEqual(data); // healed in place
    expect(primary.saves).toBeGreaterThanOrEqual(1);
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });

  it("corrupt/empty primary + healthy backup, popup → restored but no write, no warn", async () => {
    const primary = makeFakeStore([]);
    const data = healthy();
    const files = makeFiles({ "store.bak1.json": { savedAt: 10, data } });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    const res = await ensureDurableOnLoad(files, spec, primary, {
      heal: false,
      now: () => 1,
    });

    expect(res.status).toBe("restored");
    expect(res.entries).toEqual(data);
    expect(primary.map.size).toBe(0); // untouched
    expect(primary.saves).toBe(0);
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it("empty primary + no backup → empty, no writes", async () => {
    const primary = makeFakeStore([]);
    const files = makeFiles();

    const res = await ensureDurableOnLoad(files, spec, primary, {
      heal: true,
      now: () => 1,
    });

    expect(res.status).toBe("empty");
    expect(res.entries).toEqual([]);
    expect(primary.saves).toBe(0);
    expect(files.writes).toEqual([]);
  });

  it("a backup the I/O fails to read counts as missing", async () => {
    const primary = makeFakeStore([]);
    const data = healthy();
    const files = makeFiles({ "store.bak2.json": { savedAt: 20, data } });
    const read = files.read.bind(files);
    files.read = async (name) => {
      if (name === "store.bak1.json") throw new Error("denied");
      return read(name);
    };
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    const res = await ensureDurableOnLoad(files, spec, primary, {
      heal: true,
      now: () => 1,
    });

    expect(res.status).toBe("restored");
    expect(res.entries).toEqual(data);
    warn.mockRestore();
  });
});

describe("pushBackupIfHealthy — time-spaced tiers & write-gate", () => {
  it("bak1 follows every save; the hourly and daily tiers do not", async () => {
    const primary = makeFakeStore(healthy());
    const files = makeFiles();
    const t0 = 10 * DAY_MS;

    for (const t of [t0, t0 + 1000, t0 + 2000]) {
      await pushBackupIfHealthy(files, spec, primary, {
        heal: true,
        now: () => t,
      });
    }

    expect(slotAt(files, 1)).toBe(t0 + 2000);
    expect(slotAt(files, 2)).toBe(t0); // hourly: not due again yet
    expect(slotAt(files, 3)).toBeUndefined();
    expect(slotAt(files, 4)).toBe(t0); // daily: not due again yet
    expect(slotAt(files, 5)).toBeUndefined();
  });

  it("a save every minute always leaves one copy ≥ 1 h old and one ≥ 24 h old", async () => {
    const primary = makeFakeStore(healthy());
    const files = makeFiles();
    const t0 = 10 * DAY_MS;
    const end = t0 + 3 * DAY_MS;

    for (let t = t0; t <= end; t += MIN) {
      await pushBackupIfHealthy(files, spec, primary, {
        heal: true,
        now: () => t,
      });
      if (t - t0 < 2 * DAY_MS) continue; // let both pairs fill up first
      const hourly = Math.min(slotAt(files, 2)!, slotAt(files, 3)!);
      const daily = Math.min(slotAt(files, 4)!, slotAt(files, 5)!);
      expect(t - hourly).toBeGreaterThanOrEqual(HOUR_MS);
      expect(t - daily).toBeGreaterThanOrEqual(DAY_MS);
    }
  });

  it("a reset state saved in a burst cannot reach the hourly and daily copies", async () => {
    // 2026-12-01: after a crash the app started on defaults and its saves
    // overwrote all 3 backups within 35 s.
    const good = healthy();
    const files = makeFiles({
      "store.bak1.json": { savedAt: 1000, data: good },
      "store.bak2.json": { savedAt: 1000 - 30 * MIN, data: good },
      "store.bak3.json": { savedAt: 1000 - 90 * MIN, data: good },
      "store.bak4.json": { savedAt: 1000 - 2 * HOUR_MS, data: good },
      "store.bak5.json": { savedAt: 1000 - 26 * HOUR_MS, data: good },
    });
    const reset = makeFakeStore([
      ["projects", [proj("fresh")]],
      ["font", { family: "Default", size: 12 }],
    ]);

    for (let i = 1; i <= 100; i++) {
      await pushBackupIfHealthy(files, spec, reset, {
        heal: true,
        now: () => 1000 + i * 350,
      });
    }

    expect(files.writes.every((n) => n === "store.bak1.json")).toBe(true);
    for (const slot of [2, 3, 4, 5]) {
      const snap = JSON.parse(
        files.texts.get(`store.bak${slot}.json`)!,
      ).snapshot;
      expect(snap.data).toEqual(good);
    }
  });

  it("a due tier overwrites its oldest slot, a torn slot counting as oldest", async () => {
    const data = healthy();
    const files = makeFiles({
      "store.bak2.json": { savedAt: 100, data },
      "store.bak3.json": "\u0000\u0000\u0000", // torn by a crash
      "store.bak4.json": { savedAt: 300, data },
      "store.bak5.json": { savedAt: 200, data },
    });
    const now = 300 + DAY_MS;

    await pushBackupIfHealthy(files, spec, makeFakeStore(healthy()), {
      heal: true,
      now: () => now,
    });

    expect(slotAt(files, 2)).toBe(100);
    expect(slotAt(files, 3)).toBe(now);
    expect(slotAt(files, 4)).toBe(300);
    expect(slotAt(files, 5)).toBe(now);
  });

  it("the clock moving back never overwrites the old copy a tier protects", async () => {
    const good = healthy();
    const files = makeFiles({
      "store.bak2.json": { savedAt: 10 * HOUR_MS, data: good }, // refreshed just before
      "store.bak3.json": { savedAt: 8 * HOUR_MS, data: good }, // the ≥ 1 h copy
    });
    const bad = makeFakeStore([["projects", [proj("fresh")]]]);

    // The clock moves back 60 s, then saves keep coming for a while.
    for (
      let t = 10 * HOUR_MS - 60_000;
      t < 10 * HOUR_MS + 30 * MIN;
      t += 10_000
    ) {
      await pushBackupIfHealthy(files, spec, bad, { heal: true, now: () => t });
    }

    expect(slotAt(files, 3)).toBe(8 * HOUR_MS);
    expect(
      JSON.parse(files.texts.get("store.bak3.json")!).snapshot.data,
    ).toEqual(good);
  });

  it("a tier whose copies are all dated in the future rewrites the latest one only", async () => {
    const files = makeFiles({
      "store.bak4.json": { savedAt: 5 * DAY_MS, data: healthy() },
      "store.bak5.json": { savedAt: 4 * DAY_MS, data: healthy() },
    });

    await pushBackupIfHealthy(files, spec, makeFakeStore(healthy()), {
      heal: true,
      now: () => DAY_MS,
    });

    expect(slotAt(files, 4)).toBe(DAY_MS);
    expect(slotAt(files, 5)).toBe(4 * DAY_MS);
  });

  it("write-gate: an unhealthy primary is never pushed", async () => {
    const primary = makeFakeStore(healthy());
    const files = makeFiles();
    await pushBackupIfHealthy(files, spec, primary, {
      heal: true,
      now: () => 100,
    });
    const writesBefore = files.writes.length;

    primary.map.clear(); // primary now empty/reset
    await pushBackupIfHealthy(files, spec, primary, {
      heal: true,
      now: () => 100 + 2 * DAY_MS,
    });

    expect(files.writes.length).toBe(writesBefore);
    expect(slotAt(files, 1)).toBe(100); // healthy snapshot kept
  });

  it("popup (heal:false) never pushes", async () => {
    const files = makeFiles();
    await pushBackupIfHealthy(files, spec, makeFakeStore(healthy()), {
      heal: false,
      now: () => 1,
    });
    expect(files.writes).toEqual([]);
  });
});

describe("readNewestHealthyBackup", () => {
  it("ignores torn and unhealthy backups, returns the newest healthy one", async () => {
    const good = healthy();
    const files = makeFiles({
      "store.bak1.json": '{"snapshot":{"savedAt":99,"da', // torn mid-write
      "store.bak2.json": { savedAt: 50, data: good },
      "store.bak3.json": JSON.stringify({ junk: 1 }), // no snapshot key
      "store.bak5.json": { savedAt: 90, data: [["projects", []]] }, // unhealthy
    });

    const snap = await readNewestHealthyBackup(files, spec);

    expect(snap).not.toBeNull();
    expect(snap!.savedAt).toBe(50);
    expect(snap!.data).toEqual(good);
  });

  it("prefers the every-save copy over a tier copy dated later", async () => {
    // After the clock moved back, an hourly copy written before can carry a
    // later savedAt than bak1, which still holds the latest state.
    const latest: Entries = [["projects", [proj("latest")]]];
    const files = makeFiles({
      "store.bak1.json": { savedAt: 100, data: latest },
      "store.bak2.json": { savedAt: 500, data: healthy() },
    });

    const snap = await readNewestHealthyBackup(files, spec);

    expect(snap!.data).toEqual(latest);
  });

  it("returns null when no healthy backup exists", async () => {
    const files = makeFiles({
      "store.bak1.json": { savedAt: 1, data: [["projects", []]] },
    });
    expect(await readNewestHealthyBackup(files, spec)).toBeNull();
  });
});

describe("store isHealthy predicate", () => {
  it("is false for empty projects, true for non-empty", () => {
    expect(spec.isHealthy([["projects", []]])).toBe(false);
    expect(spec.isHealthy([["projects", [proj("x")]]])).toBe(true);
    expect(spec.isHealthy([])).toBe(false);
  });
});
