import { describe, expect, it } from "vitest";
import {
  SHARED_SETTINGS,
  mergeSharedSettings,
  pickSharedSettings,
  readSettingDates,
  seedFirstSync,
  stampSetting,
  type SettingDates,
  type SharedSettingKey,
  type ValidateSetting,
} from "@/lib/sharedSettings";
import { validateSharedSetting } from "@/store";
import { reindexOrder } from "@/lib/toolbarTree";
import type { ToolbarButton } from "@/types";

// Accepts anything but `null`, like a validator with no opinion.
const lenient: ValidateSetting = (_key, raw) =>
  raw === null ? undefined : raw;

const mine = { paletteId: "wez", notifWidth: 300 };

describe("mergeSharedSettings", () => {
  it("takes a setting whose date is newer, with the received date", () => {
    const merge = mergeSharedSettings(
      { values: { paletteId: "dracula" }, at: { paletteId: 200 } },
      mine,
      { paletteId: 100 },
      lenient,
    );
    expect(merge.changes).toEqual({ paletteId: "dracula" });
    expect(merge.dates).toEqual({ paletteId: 200 });
  });

  it("treats a missing date as 0", () => {
    const merge = mergeSharedSettings(
      { values: { paletteId: "dracula" }, at: { paletteId: 1 } },
      mine,
      {},
      lenient,
    );
    expect(merge.changes).toEqual({ paletteId: "dracula" });
  });

  it("keeps ours when ours is newer", () => {
    const dates = { paletteId: 300 };
    const merge = mergeSharedSettings(
      { values: { paletteId: "dracula" }, at: { paletteId: 200 } },
      mine,
      dates,
      lenient,
    );
    expect(merge.changes).toEqual({});
    expect(merge.dates).toBe(dates);
  });

  it("does nothing on an equal date", () => {
    const dates = { paletteId: 200 };
    const merge = mergeSharedSettings(
      { values: { paletteId: "dracula" }, at: { paletteId: 200 } },
      mine,
      dates,
      lenient,
    );
    expect(merge.changes).toEqual({});
    expect(merge.dates).toBe(dates);
  });

  it("ignores a value the validator refuses, and does not take its date", () => {
    const refuse: ValidateSetting = () => undefined;
    const merge = mergeSharedSettings(
      { values: { paletteId: "nope" }, at: { paletteId: 200 } },
      mine,
      {},
      refuse,
    );
    expect(merge.changes).toEqual({});
    expect(merge.dates).toEqual({});
  });

  it("ignores a key outside the list", () => {
    const merge = mergeSharedSettings(
      {
        values: { font: { size: 30 }, projects: [] },
        at: { font: 500, projects: 500 },
      },
      mine,
      {},
      lenient,
    );
    expect(merge.changes).toEqual({});
    expect(merge.dates).toEqual({});
  });

  it("ignores a payload that is not one, and dates that are not numbers", () => {
    for (const bad of [null, "x", 3, [], {}, { values: 1 }])
      expect(mergeSharedSettings(bad, mine, {}, lenient).changes).toEqual({});
    const merge = mergeSharedSettings(
      {
        values: { paletteId: "dracula", notifWidth: 400 },
        at: { paletteId: "200", notifWidth: -5 },
      },
      mine,
      {},
      lenient,
    );
    expect(merge.changes).toEqual({});
  });

  it("only takes the date when the value is already ours", () => {
    const merge = mergeSharedSettings(
      { values: { paletteId: "wez" }, at: { paletteId: 200 } },
      mine,
      {},
      lenient,
    );
    expect(merge.changes).toEqual({});
    expect(merge.dates).toEqual({ paletteId: 200 });
  });

  it("does not echo: once applied, the same payload changes nothing", () => {
    const incoming = {
      values: { paletteId: "dracula", notifWidth: 420 },
      at: { paletteId: 200, notifWidth: 250 },
    };
    const first = mergeSharedSettings(incoming, mine, {}, lenient);
    // The dates are the sender's own: nothing newer for the sender to take back.
    expect(first.dates).toEqual(incoming.at);
    const applied = { ...mine, ...first.changes };
    const again = mergeSharedSettings(incoming, applied, first.dates, lenient);
    expect(again.changes).toEqual({});
    expect(again.dates).toBe(first.dates);
    // What we would publish now carries those dates, so the sender adopts nothing.
    const back = mergeSharedSettings(
      { values: pickSharedSettings(applied), at: first.dates },
      incoming.values,
      incoming.at,
      lenient,
    );
    expect(back.changes).toEqual({});
  });

  it("takes each setting on its own date", () => {
    const merge = mergeSharedSettings(
      {
        values: { paletteId: "dracula", notifWidth: 420 },
        at: { paletteId: 100, notifWidth: 300 },
      },
      mine,
      { paletteId: 200, notifWidth: 200 },
      lenient,
    );
    expect(merge.changes).toEqual({ notifWidth: 420 });
    expect(merge.dates).toEqual({ paletteId: 200, notifWidth: 300 });
  });
});

describe("dates", () => {
  it("stamps one key without touching the others", () => {
    const before: SettingDates = { paletteId: 1 };
    const after = stampSetting(before, "notifWidth", 9);
    expect(after).toEqual({ paletteId: 1, notifWidth: 9 });
    expect(before).toEqual({ paletteId: 1 });
  });

  it("stamps after a date taken from a machine whose clock runs ahead", () => {
    const after = stampSetting({ paletteId: 1100 }, "paletteId", 1000);
    expect(after.paletteId).toBeGreaterThan(1100);
  });

  it("reads an unreadable save as empty", () => {
    for (const bad of [undefined, null, "x", 7, [1, 2]])
      expect(readSettingDates(bad)).toEqual({});
    expect(
      readSettingDates({
        paletteId: 5,
        notifWidth: "7",
        font: 3,
        toolDensity: NaN,
      }),
    ).toEqual({ paletteId: 5 });
  });

  it("picks the shared settings only", () => {
    const picked = pickSharedSettings({ paletteId: "wez", notifWidth: 1 });
    expect(picked).toEqual({ paletteId: "wez", notifWidth: 1 });
  });
});

describe("validateSharedSetting (the store's own rules)", () => {
  const ok = (key: SharedSettingKey, raw: unknown) =>
    validateSharedSetting(key, raw);

  it("accepts what the store would hold", () => {
    expect(ok("promptBarEnabled", false)).toBe(false);
    expect(ok("paletteId", "dracula")).toBe("dracula");
    expect(ok("notifStyle", "compact")).toBe("compact");
    expect(ok("toolDensity", "full")).toBe("full");
    expect(ok("editorProtocol", "cursor")).toBe("cursor");
    expect(ok("backgroundId", "noir")).toBe("noir");
  });

  it("refuses what it does not know", () => {
    expect(ok("promptBarEnabled", "yes")).toBeUndefined();
    expect(ok("paletteId", "neon")).toBeUndefined();
    expect(ok("notifStyle", 3)).toBeUndefined();
    expect(ok("toolDensity", null)).toBeUndefined();
    expect(ok("editorProtocol", {})).toBeUndefined();
    expect(ok("backgroundId", "no-such-background")).toBeUndefined();
    expect(ok("backgroundId", "constructor")).toBeUndefined();
    expect(ok("notifWidth", "400")).toBeUndefined();
    expect(ok("scrollbackLines", Number.NaN)).toBeUndefined();
  });

  it("clamps a number to the store's bounds", () => {
    expect(ok("notifWidth", 1_000_000)).toBeLessThan(1_000_000);
    expect(ok("scrollbackLines", -5)).toBeGreaterThan(0);
  });

  it("checks a custom palette's colours", () => {
    const good = {
      bg: "#000000",
      fg: "#ffffff",
      ansi: Array.from({ length: 16 }, () => "#123456"),
    };
    expect(ok("customPalette", good)).toEqual(good);
    expect(ok("customPalette", { ...good, bg: "red" })).toBeUndefined();
    expect(ok("customPalette", { ...good, ansi: ["#123456"] })).toBeUndefined();
    expect(ok("customPalette", "#000000")).toBeUndefined();
    expect(ok("customPalette", null)).toBeUndefined();
  });

  it("checks the buttons like the store would, whole or not at all", () => {
    const tree = [
      {
        id: "a",
        kind: "action",
        label: "A",
        icon: "",
        command: "ls",
        order: 0,
      },
      {
        id: "f",
        kind: "folder",
        label: "F",
        icon: "folder",
        order: 1,
        children: [
          {
            id: "b",
            kind: "action",
            label: "B",
            icon: "",
            command: "",
            order: 0,
          },
        ],
      },
    ];
    for (const key of ["toolbarButtons", "promptButtons"] as const) {
      expect(ok(key, tree)).toEqual(tree);
      expect(ok(key, [])).toEqual([]);
      expect(
        ok(key, [tree[0], { ...tree[0], id: "z", command: 3 }]),
      ).toBeUndefined();
      expect(ok(key, "ls")).toBeUndefined();
      expect(ok(key, null)).toBeUndefined();
    }
  });

  it("takes the chats' sleep delay among the choices, « never » (null) included", () => {
    expect(ok("sleepAfterMs", 15 * 60_000)).toBe(15 * 60_000);
    expect(ok("sleepAfterMs", 60 * 60_000)).toBe(60 * 60_000);
    expect(ok("sleepAfterMs", null)).toBeNull();
    expect(ok("sleepAfterMs", 12_345)).toBeUndefined();
    expect(ok("sleepAfterMs", "15")).toBeUndefined();
    expect(ok("sleepAfterMs", undefined)).toBeUndefined();
    expect(ok("sleepAfterMs", Number.NaN)).toBeUndefined();
  });

  it("has a rule for every shared key", () => {
    for (const key of SHARED_SETTINGS)
      expect(() => validateSharedSetting(key, undefined)).not.toThrow();
  });
});

describe("the buttons as a shared setting", () => {
  const button = (id: string, order = 0): ToolbarButton => ({
    id,
    kind: "action",
    label: id,
    icon: "play",
    command: `run ${id}`,
    order,
  });
  const tree = (): ToolbarButton[] =>
    reindexOrder([
      button("a"),
      {
        id: "f",
        kind: "folder",
        label: "F",
        icon: "folder",
        order: 0,
        children: [button("b"), button("c")],
      },
    ]);

  /** What the other machine reads: the payload, through the wire's JSON. */
  const overTheWire = (values: Record<string, unknown>, at: SettingDates) =>
    JSON.parse(JSON.stringify({ values, at })) as unknown;

  it("round-trips through the wire, folders, order and keys intact", () => {
    const pc1 = tree();
    pc1.push({
      ...button("k", 2),
      mode: "keys",
      keys: [27, 91, 90],
      keysLabel: "Shift+Tab",
    });
    const incoming = overTheWire(
      { toolbarButtons: pc1, promptButtons: [] },
      { toolbarButtons: 400, promptButtons: 400 },
    );
    const merge = mergeSharedSettings(
      incoming,
      { toolbarButtons: [button("old")], promptButtons: [] },
      {},
      validateSharedSetting,
    );
    expect(merge.changes).toEqual({ toolbarButtons: pc1 });
    expect(merge.dates).toEqual({ toolbarButtons: 400, promptButtons: 400 });
  });

  it("takes the newest edit, button by button list", () => {
    const mac = [button("m")];
    const merge = mergeSharedSettings(
      overTheWire(
        { toolbarButtons: tree(), promptButtons: [button("p")] },
        { toolbarButtons: 100, promptButtons: 300 },
      ),
      { toolbarButtons: mac, promptButtons: [] },
      { toolbarButtons: 200, promptButtons: 200 },
      validateSharedSetting,
    );
    // The Mac edited its toolbar since (200 > 100); pc1 edited its prompt bar since.
    expect(merge.changes).toEqual({ promptButtons: [button("p")] });
    expect(merge.dates).toEqual({ toolbarButtons: 200, promptButtons: 300 });
  });

  it("refuses a malformed list whole and leaves the date alone", () => {
    const broken = [button("a"), { ...button("b"), command: 42 }];
    const merge = mergeSharedSettings(
      overTheWire({ toolbarButtons: broken }, { toolbarButtons: 900 }),
      { toolbarButtons: [button("m")] },
      { toolbarButtons: 5 },
      validateSharedSetting,
    );
    expect(merge.changes).toEqual({});
    expect(merge.dates).toEqual({ toolbarButtons: 5 });
  });

  it("does not echo a list it just took", () => {
    const incoming = overTheWire(
      { toolbarButtons: tree() },
      { toolbarButtons: 400 },
    );
    const first = mergeSharedSettings(incoming, {}, {}, validateSharedSetting);
    const back = mergeSharedSettings(
      {
        values: { toolbarButtons: first.changes.toolbarButtons },
        at: first.dates,
      },
      { toolbarButtons: tree() },
      { toolbarButtons: 400 },
      validateSharedSetting,
    );
    expect(back.changes).toEqual({});
  });
});

describe("the first sync of the buttons and of the sleep delay", () => {
  it("gives pc1 a date of 1 where it has none, and the Mac none", () => {
    const keys = ["promptButtons", "sleepAfterMs", "toolbarButtons"] as const;
    const pc1 = seedFirstSync({ paletteId: 40 }, false);
    expect(pc1).toEqual({
      paletteId: 40,
      promptButtons: 1,
      sleepAfterMs: 1,
      toolbarButtons: 1,
    });
    for (const key of keys) expect(pc1[key]).toBe(1);
    const saved = { paletteId: 40 };
    expect(seedFirstSync(saved, true)).toBe(saved);
  });

  it("keeps a date already there, and returns the same object when all are", () => {
    const dated = { promptButtons: 7, sleepAfterMs: 8, toolbarButtons: 9 };
    expect(seedFirstSync(dated, false)).toBe(dated);
    expect(seedFirstSync({ toolbarButtons: 9 }, false).toolbarButtons).toBe(9);
  });

  it("pc1's list reaches an undated Mac, never the other way round", () => {
    const pc1Buttons = [
      {
        id: "a",
        kind: "action",
        label: "A",
        icon: "",
        command: "ls",
        order: 0,
      },
    ];
    const macButtons = [
      {
        id: "m",
        kind: "action",
        label: "M",
        icon: "",
        command: "pwd",
        order: 0,
      },
    ];
    const pc1Dates = seedFirstSync({}, false);
    const macDates = seedFirstSync({}, true);
    const toMac = mergeSharedSettings(
      { values: { toolbarButtons: pc1Buttons }, at: pc1Dates },
      { toolbarButtons: macButtons },
      macDates,
      validateSharedSetting,
    );
    expect(toMac.changes).toEqual({ toolbarButtons: pc1Buttons });
    const toPc1 = mergeSharedSettings(
      { values: { toolbarButtons: macButtons }, at: macDates },
      { toolbarButtons: pc1Buttons },
      pc1Dates,
      validateSharedSetting,
    );
    expect(toPc1.changes).toEqual({});
  });

  it("a real edit beats pc1's seed, on the Mac or later on pc1", () => {
    const pc1Buttons = [
      {
        id: "a",
        kind: "action",
        label: "A",
        icon: "",
        command: "ls",
        order: 0,
      },
    ];
    const macButtons = [
      {
        id: "m",
        kind: "action",
        label: "M",
        icon: "",
        command: "pwd",
        order: 0,
      },
    ];
    const edited = stampSetting({}, "toolbarButtons", 1_800_000_000_000);
    const toPc1 = mergeSharedSettings(
      { values: { toolbarButtons: macButtons }, at: edited },
      { toolbarButtons: pc1Buttons },
      seedFirstSync({}, false),
      validateSharedSetting,
    );
    expect(toPc1.changes).toEqual({ toolbarButtons: macButtons });
  });
});
