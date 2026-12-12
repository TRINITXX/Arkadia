import { describe, expect, it } from "vitest";
import {
  dueReminders,
  dayHeading,
  groupByProject,
  hourLabel,
  inOneWeek,
  readHistory,
  readReminders,
  reminderProject,
  remindersHeader,
  reminderTitle,
  repeatLabel,
  rhythmAt,
  tomorrowAtNine,
  upcomingReminders,
  type HistoryEntry,
  type Reminder,
  type Repeat,
} from "@/lib/reminders";

/** Local time, whatever the machine's zone. */
const local = (month: number, day: number, h: number, min = 0) =>
  new Date(2026, month - 1, day, h, min);

const reminder = (id: string, at: Date, subject = id): Reminder => ({
  id,
  conversation: "Arkadia",
  subject,
  prompt: "…",
  at: at.toISOString(),
});

describe("dueReminders", () => {
  it("keeps those due, the oldest first", () => {
    const now = local(11, 16, 10).getTime();
    const list = [
      reminder("later", local(11, 17, 9)),
      reminder("today", local(11, 16, 9)),
      reminder("now", local(11, 16, 10)),
      reminder("yesterday", local(11, 15, 9)),
    ];
    expect(dueReminders(list, now).map((r) => r.id)).toEqual([
      "yesterday",
      "today",
      "now",
    ]);
  });
});

describe("upcomingReminders", () => {
  it("keeps those not due yet, the soonest first", () => {
    const now = local(11, 16, 10).getTime();
    const list = [
      reminder("later", local(11, 20, 9)),
      reminder("today", local(11, 16, 9)),
      reminder("soon", local(11, 16, 18)),
      reminder("tomorrow", local(11, 17, 9)),
    ];
    expect(upcomingReminders(list, now).map((r) => r.id)).toEqual([
      "soon",
      "tomorrow",
      "later",
    ]);
  });
});

describe("readReminders", () => {
  it("leaves out malformed entries", () => {
    const ok = reminder("ok", local(11, 16, 9));
    expect(readReminders([ok, { id: "x" }, null, "y"])).toEqual([ok]);
    expect(readReminders(null)).toEqual([]);
  });

  it("leaves out a reminder whose date is unreadable", () => {
    const ok = reminder("ok", local(11, 16, 9));
    expect(
      readReminders([
        ok,
        { ...ok, id: "bad", at: "bientôt" },
        { ...ok, id: "e", at: "" },
      ]),
    ).toEqual([ok]);
  });

  it("keeps a valid repeat, drops a null or invalid one", () => {
    const base = reminder("a", local(11, 16, 9));
    const repeat = { every: 2, unit: "week" };
    const read = readReminders([
      { ...base, id: "a", repeat },
      { ...base, id: "b", repeat: null },
      { ...base, id: "c", repeat: { every: 0, unit: "day" } },
      { ...base, id: "d", repeat: { every: 1, unit: "year" } },
    ]);
    expect(read.map((r) => r.repeat)).toEqual([
      repeat,
      undefined,
      undefined,
      undefined,
    ]);
    expect("repeat" in read[1]).toBe(false);
  });

  it("carries the times left of a series, and ignores one that is not a count", () => {
    const base = reminder("a", local(11, 16, 9));
    const week = { every: 1, unit: "week" };
    const read = readReminders([
      { ...base, id: "a", repeat: { ...week, times: 3 } },
      { ...base, id: "b", repeat: { ...week, times: null } },
      { ...base, id: "c", repeat: { ...week, times: 0 } },
      { ...base, id: "d", repeat: { ...week, times: 2.5 } },
      { ...base, id: "e", repeat: { ...week, times: "3" } },
    ]);
    expect(read.map((r) => r.repeat)).toEqual([
      { ...week, times: 3 },
      week,
      week,
      week,
      week,
    ]);
    expect("times" in read[1].repeat!).toBe(false);
  });
});

describe("anchorAt", () => {
  const week: Repeat = { every: 1, unit: "week" };
  // Monday the 7th at 9:00, put off to the Tuesday (local, whatever the zone).
  const putOff = {
    ...reminder("w", local(12, 8, 9)),
    repeat: week,
    anchorAt: "2026-12-07T09:00:00",
  };

  it("is kept on a series, dropped when null, unreadable or on a single reminder", () => {
    const base = reminder("a", local(12, 8, 9));
    const read = readReminders([
      putOff,
      { ...putOff, id: "b", anchorAt: null },
      { ...putOff, id: "c", anchorAt: "bientôt" },
      { ...base, id: "d", anchorAt: "2026-12-07T09:00:00" },
    ]);
    expect(read.map((r) => r.anchorAt)).toEqual([
      "2026-12-07T09:00:00",
      undefined,
      undefined,
      undefined,
    ]);
    expect("anchorAt" in read[1]).toBe(false);
  });

  it("gives the weekday of the series, not of the passage put off", () => {
    const [r] = readReminders([putOff]);
    expect(repeatLabel(week, rhythmAt(r))).toBe("chaque lundi");
    // Without it, `at` stands in.
    const { anchorAt: _anchor, ...plain } = putOff;
    expect(repeatLabel(week, rhythmAt(plain))).toBe("chaque mardi");
  });

  it("is read as local time, not UTC", () => {
    // 00:30 local on the Monday: in UTC it may still be Sunday.
    const early = {
      at: local(12, 8, 9).toISOString(),
      anchorAt: "2026-12-07T00:30:00",
    };
    expect(new Date(rhythmAt(early)).getDay()).toBe(1);
    expect(new Date(rhythmAt(early)).getHours()).toBe(0);
  });
});

describe("readHistory", () => {
  const base = reminder("done-1", local(11, 16, 9));

  it("reads what Rust sends, the nulls as absent", () => {
    const [entry] = readHistory([
      {
        ...base,
        repeat: null,
        seriesId: "s1",
        outcome: "dismissed",
        doneAt: "2026-11-16T09:23:00.000Z",
        paneId: null,
      },
    ]);
    expect(entry).toEqual({
      ...base,
      seriesId: "s1",
      outcome: "dismissed",
      doneAt: "2026-11-16T09:23:00.000Z",
    });
  });

  it("takes an old entry for a launch with no doneAt, leaves out malformed ones", () => {
    const read = readHistory([{ ...base, outcome: "?" }, { id: "x" }, 3]);
    expect(read).toEqual([{ ...base, outcome: "launched" }]);
    expect(readHistory(undefined)).toEqual([]);
  });
});

describe("tomorrowAtNine", () => {
  it("is tomorrow 9:00 local time, across a month's end", () => {
    const at = new Date(tomorrowAtNine(local(11, 30, 23, 45)));
    expect([
      at.getMonth() + 1,
      at.getDate(),
      at.getHours(),
      at.getMinutes(),
    ]).toEqual([12, 1, 9, 0]);
  });
});

describe("reminderTitle", () => {
  it("drops the leading « Rappel : », its first letter up", () => {
    expect(reminderTitle("Rappel : lire la sonde")).toBe("Lire la sonde");
    expect(reminderTitle("rappel: lire la sonde")).toBe("Lire la sonde");
    expect(reminderTitle("Lire la sonde")).toBe("Lire la sonde");
  });
});

describe("repeatLabel", () => {
  const monday = local(11, 16, 9).toISOString();

  it("says the rhythm", () => {
    expect(repeatLabel({ every: 1, unit: "day" }, monday)).toBe("chaque jour");
    expect(repeatLabel({ every: 2, unit: "day" }, monday)).toBe(
      "tous les 2 jours",
    );
    expect(repeatLabel({ every: 1, unit: "month" }, monday)).toBe(
      "chaque mois",
    );
    expect(repeatLabel({ every: 3, unit: "month" }, monday)).toBe(
      "tous les 3 mois",
    );
  });

  it("names the weekday of `at` for a week", () => {
    expect(repeatLabel({ every: 1, unit: "week" }, monday)).toBe(
      "chaque lundi",
    );
    expect(
      repeatLabel({ every: 1, unit: "week" }, local(11, 22, 9).toISOString()),
    ).toBe("chaque dimanche");
    expect(repeatLabel({ every: 2, unit: "week" }, monday)).toBe(
      "toutes les 2 semaines",
    );
  });
});

describe("repeatLabel with times", () => {
  const monday = local(11, 16, 9).toISOString();

  it("says how many passages are left", () => {
    expect(repeatLabel({ every: 1, unit: "day", times: 3 }, monday)).toBe(
      "chaque jour · encore 3 fois",
    );
    expect(repeatLabel({ every: 1, unit: "week", times: 2 }, monday)).toBe(
      "chaque lundi · encore 2 fois",
    );
  });

  it("says the last time", () => {
    expect(repeatLabel({ every: 2, unit: "day", times: 1 }, monday)).toBe(
      "tous les 2 jours · dernière fois",
    );
  });
});

describe("dayHeading", () => {
  const now = local(12, 11, 14); // a Friday

  it("names the days around today", () => {
    expect(dayHeading(local(12, 11, 23), now)).toBe("Aujourd'hui");
    expect(dayHeading(local(12, 12, 9), now)).toBe("Demain");
    expect(dayHeading(local(12, 10, 9), now)).toBe("Hier");
    expect(dayHeading(local(12, 9, 9), now)).toBe("Avant-hier");
  });

  it("gives the weekday and the date further, the year when it differs", () => {
    expect(dayHeading(local(12, 13, 9), now)).toBe("Dimanche 13 décembre");
    expect(dayHeading(local(12, 8, 9), now)).toBe("Mardi 8 décembre");
    expect(dayHeading(new Date(2027, 0, 4, 9), now)).toBe(
      "Lundi 4 janvier 2027",
    );
  });
});

describe("hourLabel", () => {
  it("drops the minutes on the hour", () => {
    expect(hourLabel(local(12, 11, 9).toISOString())).toBe("9 h");
    expect(hourLabel(local(12, 11, 9, 5).toISOString())).toBe("9 h 05");
  });
});

describe("inOneWeek", () => {
  it("is 9:00 local time 7 days on, across a month's end", () => {
    const at = new Date(inOneWeek(local(11, 28, 14, 23)));
    expect([
      at.getMonth() + 1,
      at.getDate(),
      at.getHours(),
      at.getMinutes(),
    ]).toEqual([12, 5, 9, 0]);
  });
});

describe("remindersHeader", () => {
  it("counts in French", () => {
    expect(remindersHeader(1)).toBe("1 rappel à lancer");
    expect(remindersHeader(3)).toBe("3 rappels à lancer");
  });
});

describe("reminderProject", () => {
  const projects = [
    { id: "1", name: "Énergie Plus", path: "C:\\work\\energie" },
    { id: "2", name: "VTC", path: "C:\\work\\VTC-Planner-Website" },
    { id: "3", name: "Claude Desktop", path: "C:\\Users\\me\\Claude Desktop" },
  ];

  it("matches a project's name, case and accents aside", () => {
    expect(reminderProject(projects, "energie plus")).toEqual({
      project: projects[0],
      fallback: false,
    });
  });

  it("else a project's folder name", () => {
    expect(reminderProject(projects, "vtc-planner-website")?.project).toBe(
      projects[1],
    );
  });

  it("else « Claude Desktop », else nothing", () => {
    expect(reminderProject(projects, "GTA 6")).toEqual({
      project: projects[2],
      fallback: true,
    });
    expect(reminderProject(projects.slice(0, 2), "GTA 6")).toBeNull();
  });
});

describe("groupByProject", () => {
  const projects = [
    { id: "1", name: "Arkadia", path: "C:\\work\\arkadia" },
    { id: "2", name: "VTC", path: "C:\\work\\VTC-Planner-Website" },
  ];
  const item = (id: string, conversation: string) => ({ id, conversation });

  it("groups by project, the projects in alphabetical order", () => {
    const groups = groupByProject(
      [
        item("c", "VTC"),
        item("a", "arkadia"),
        item("b", "GTA 6"),
        item("d", "Arkadia"),
        item("e", "gta 6"),
      ],
      projects,
    );
    expect(groups.map((g) => g.name)).toEqual(["Arkadia", "GTA 6", "VTC"]);
    expect(groups.map((g) => g.items.map((i) => i.id))).toEqual([
      ["a", "d"],
      ["b", "e"],
      ["c"],
    ]);
    expect(groups.map((g) => g.project)).toEqual([
      projects[0],
      null,
      projects[1],
    ]);
  });

  // Bug of 12/12: launching a project's first reminder moved its card down.
  it("keeps the other cards in place when a reminder leaves", () => {
    const list = [
      item("g1", "GTA 6"),
      item("a1", "Arkadia"),
      item("g2", "GTA 6"),
      item("v1", "VTC"),
    ];
    const names = (items: typeof list) =>
      groupByProject(items, projects).map((g) => g.name);
    expect(names(list)).toEqual(["Arkadia", "GTA 6", "VTC"]);
    expect(names(list.filter((i) => i.id !== "g1"))).toEqual(names(list));
  });
});
