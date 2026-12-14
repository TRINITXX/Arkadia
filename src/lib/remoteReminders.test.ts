import { describe, expect, it } from "vitest";
import {
  PHONE_EXCERPT_CHARS,
  phoneReminders,
  remindersSignal,
  type PhoneRemindersView,
} from "@/lib/remoteReminders";
import type { HistoryEntry, Reminder } from "@/lib/reminders";

/** Local time, whatever the machine's zone. */
const local = (month: number, day: number, h: number, min = 0) =>
  new Date(2026, month - 1, day, h, min);

const NOW = local(12, 14, 10).getTime();

const projects = [
  { name: "Arkadia", path: "C:\\Arkadia", color: "#f59e0b" },
  { name: "Claude Desktop", path: "C:\\Claude Desktop", color: "#38bdf8" },
  { name: "GTA 6", path: "C:\\GTA 6", color: "#ef4444" },
];

const reminder = (
  id: string,
  at: Date,
  extra: Partial<Reminder> = {},
): Reminder => ({
  id,
  conversation: "Arkadia",
  subject: `Rappel : ${id}`,
  prompt: "…",
  at: at.toISOString(),
  ...extra,
});

const entry = (
  id: string,
  at: Date,
  extra: Partial<HistoryEntry> = {},
): HistoryEntry => ({ ...reminder(id, at), outcome: "launched", ...extra });

const view = (extra: Partial<PhoneRemindersView> = {}): PhoneRemindersView => ({
  due: [],
  upcoming: [],
  history: [],
  now: NOW,
  launching: new Set(),
  ...extra,
});

const ask = (v: PhoneRemindersView, query = "", history = false) =>
  phoneReminders(v, projects, { history, query });

describe("phoneReminders: « À lancer »", () => {
  const due = [
    reminder("z", local(12, 14, 8), { conversation: "GTA 6" }),
    reminder("a", local(12, 14, 9)),
    reminder("b", local(12, 14, 9, 30), { conversation: "arkadia" }),
    reminder("lost", local(12, 14, 9, 40), { conversation: "Inconnu" }),
  ];

  it("cuts by project in alphabetical order, with the project's colour", () => {
    const { due: cards } = ask(view({ due }));
    expect(cards.map((c) => [c.name, c.color])).toEqual([
      ["Arkadia", "#f59e0b"],
      ["GTA 6", "#ef4444"],
      ["Inconnu", null],
    ]);
    expect(cards[0].lines.map((l) => l.id)).toEqual(["a", "b"]);
  });

  it("says which lines « Lancer » can take, and which are opening", () => {
    const { due: cards } = ask(view({ due, launching: new Set(["a"]) }));
    const lines = cards.flatMap((c) => c.lines);
    expect(lines.find((l) => l.id === "a")).toMatchObject({
      canLaunch: true,
      launching: true,
    });
    // « Inconnu » falls back to « Claude Desktop », which exists here.
    expect(lines.find((l) => l.id === "lost")?.canLaunch).toBe(true);
    expect(
      phoneReminders(view({ due }), [projects[0]], {
        history: false,
        query: "",
      })
        .due.flatMap((c) => c.lines)
        .find((l) => l.id === "lost")?.canLaunch,
    ).toBe(false);
  });

  it("lists « Tout lancer » in the cards' order, without the unlaunchable", () => {
    const only = [projects[0], projects[2]];
    const result = phoneReminders(view({ due }), only, {
      history: false,
      query: "",
    });
    expect(result.launchAll).toEqual(["a", "b", "z"]);
  });

  it("marks the last passage of a series, and no hour at the right", () => {
    const last = reminder("last", local(12, 14, 9), {
      repeat: { every: 1, unit: "day", times: 1 },
    });
    const [line] = ask(view({ due: [last] })).due[0].lines;
    expect(line.series).toBe(true);
    expect(line.notes).toContain(
      "Passer ce rappel : c'était la dernière fois, la série s'arrête",
    );
    expect(line.meta).toBeUndefined();
  });

  it("is not filtered by a search, and counts without it", () => {
    const result = ask(
      view({ due, upcoming: [reminder("n", local(12, 15, 9))] }),
      "zzzz",
    );
    expect(result.due).toHaveLength(3);
    expect(result.dueCount).toBe(4);
    expect(result.nextCount).toBe(1);
  });
});

describe("phoneReminders: « À venir »", () => {
  const upcoming = [
    reminder("tomorrow", local(12, 15, 9), { prompt: "Lis la sonde." }),
    reminder("week", local(12, 21, 14, 30), { conversation: "GTA 6" }),
    reminder("daily", local(12, 15, 18), {
      repeat: { every: 1, unit: "day", times: 3 },
    }),
  ];

  it("cuts by day, then by project, the series first in a card", () => {
    const { next } = ask(view({ upcoming }));
    expect(next.map((d) => d.heading)).toEqual(["Demain", "Lundi 21 décembre"]);
    expect(next[0].cards[0].lines.map((l) => l.id)).toEqual([
      "daily",
      "tomorrow",
    ]);
  });

  it("says the hour of a single one and the rhythm of a series, with its pills", () => {
    const lines = ask(view({ upcoming })).next.flatMap((d) =>
      d.cards.flatMap((c) => c.lines),
    );
    const byId = (id: string) => lines.find((l) => l.id === id);
    expect(byId("tomorrow")?.meta).toBe("9 h");
    expect(byId("week")?.meta).toBe("14 h 30");
    expect(byId("daily")?.meta).toBe("chaque jour · encore 3 fois");
    expect(byId("daily")?.pills?.find((p) => p.active)?.label).toBe(
      "Chaque jour",
    );
    expect(byId("tomorrow")?.pills).toBeUndefined();
  });

  it("filters by the search, the count aside", () => {
    const result = ask(view({ upcoming }), "sonde");
    expect(result.next.flatMap((d) => d.cards)).toHaveLength(1);
    expect(result.next[0].cards[0].lines.map((l) => l.id)).toEqual([
      "tomorrow",
    ]);
    expect(result.nextCount).toBe(3);
  });
});

describe("phoneReminders: « Faits »", () => {
  const history = [
    entry("launched", local(12, 13, 9), {
      doneAt: local(12, 13, 9, 5).toISOString(),
    }),
    entry("dismissed", local(12, 13, 8), { outcome: "dismissed" }),
    entry("stopped", local(12, 12, 8), { outcome: "stopped" }),
    entry("old", local(11, 20, 8), { prompt: "Lis la sonde." }),
  ];

  it("stays empty unless the history is asked for", () => {
    expect(ask(view({ history })).done).toEqual([]);
  });

  it("lists the last 7 days by day, the latest first, with the outcome words", () => {
    const { done } = ask(view({ history }), "", true);
    expect(done.map((d) => d.heading)).toEqual(["Hier", "Avant-hier"]);
    const lines = done[0].cards[0].lines;
    expect(lines.map((l) => [l.id, l.meta, l.launched])).toEqual([
      ["launched", "9 h 05", true],
      ["dismissed", "écarté", false],
    ]);
    expect(done[1].cards[0].lines[0].meta).toBe("série arrêtée");
  });

  it("searches the whole history", () => {
    const { done } = ask(view({ history }), "sonde", true);
    expect(
      done.flatMap((d) => d.cards.flatMap((c) => c.lines)).map((l) => l.id),
    ).toEqual(["old"]);
  });
});

describe("excerpts", () => {
  it("cuts a long prompt and says so, a short one whole", () => {
    const long = "x".repeat(PHONE_EXCERPT_CHARS + 50);
    const [short, cut] = ask(
      view({
        due: [
          reminder("s", local(12, 14, 8), { prompt: "Court." }),
          reminder("l", local(12, 14, 9), { prompt: long }),
        ],
      }),
    ).due[0].lines;
    expect(short).toMatchObject({ excerpt: "Court.", long: false });
    expect(cut.excerpt).toHaveLength(PHONE_EXCERPT_CHARS);
    expect(cut.long).toBe(true);
  });

  it("does not leave half an emoji at the cut", () => {
    const prompt = "x".repeat(PHONE_EXCERPT_CHARS - 1) + "😀 and more";
    const [line] = ask(
      view({ due: [reminder("e", local(12, 14, 8), { prompt })] }),
    ).due[0].lines;
    expect(line.excerpt).toBe("x".repeat(PHONE_EXCERPT_CHARS - 1));
    expect(line.long).toBe(true);
  });
});

describe("remindersSignal", () => {
  const base = {
    due: [reminder("a", local(12, 14, 9))],
    upcoming: [reminder("n", local(12, 15, 9))],
    history: [],
    launching: new Set<string>(),
    now: NOW,
  };
  const signal = (v: typeof base, p: typeof projects = projects) =>
    remindersSignal(v, p);

  it("counts what is due", () => {
    expect(signal(base).due).toBe(1);
  });

  it("does not change with the clock, but does with the day", () => {
    const later = { ...base, now: NOW + 60_000 };
    expect(signal(later)).toEqual(signal(base));
    const tomorrow = { ...base, now: NOW + 24 * 3600_000 };
    expect(signal(tomorrow).stamp).not.toBe(signal(base).stamp);
  });

  it("changes when a prompt is rewritten or a project comes", () => {
    const rewritten = {
      ...base,
      due: [{ ...base.due[0], prompt: "autre chose" }],
    };
    const more = [
      ...projects,
      { name: "Neuf", path: "C:/neuf", color: "#fff" },
    ];
    const stamps = [signal(rewritten), signal(base, more)].map((s) => s.stamp);
    expect(new Set([signal(base).stamp, ...stamps]).size).toBe(3);
  });

  it("changes when a reminder is put off, a launch starts, or the history is read", () => {
    const stamp = signal(base).stamp;
    const moved = {
      ...base,
      upcoming: [reminder("n", local(12, 16, 9))],
    };
    const opening = { ...base, launching: new Set(["a"]) };
    const read = { ...base, history: [entry("h", local(12, 13, 9))] };
    const stamps = [moved, opening, read].map((v) => signal(v).stamp);
    expect(new Set([stamp, ...stamps]).size).toBe(4);
  });

  it("is short", () => {
    expect(signal(base).stamp).toMatch(/^[0-9a-f]{1,8}$/);
  });
});
