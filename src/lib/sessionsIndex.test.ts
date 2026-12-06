import { describe, it, expect } from "vitest";
import {
  baseName,
  filterByMeta,
  formatWhen,
  formatWhenWithTime,
  groupByRecency,
  mergeSearchResults,
  nextSidebarSessionCount,
  projectBuckets,
  projectKeyOf,
  searchSections,
  toggleSidebarSessionProject,
  recentSessionsByProject,
  resolveProjectTarget,
  type ClaudeSession,
} from "./sessionsIndex";
import type { Project } from "../types";

const s = (
  id: string,
  title: string,
  cwd: string,
  mtime: number,
  extra: Partial<ClaudeSession> = {},
): ClaudeSession => ({
  id,
  path: `C:\\Users\\T\\.claude\\projects\\enc\\${id}.jsonl`,
  cwd,
  title,
  from_prompt: false,
  mtime,
  ...extra,
});

const p = (id: string, name: string, path: string): Project => ({
  id,
  name,
  path,
  color: "#fff",
  order: 0,
});

// 2026-07-28 14:30 local — every relative date below is anchored on it.
const NOW = new Date(2026, 6, 28, 14, 30).getTime();
const DAY = 24 * 60 * 60 * 1000;

describe("filterByMeta", () => {
  const sessions = [
    s("a", "fix sidebar worktree flow", "C:\\Users\\T\\Desktop\\Arkadia", NOW),
    s("b", "Audit complet par Codex", "C:\\Users\\T\\Desktop\\FidelyPass", NOW),
  ];

  it("returns everything for an empty query", () => {
    expect(filterByMeta(sessions, "  ")).toHaveLength(2);
  });

  it("matches the title, ignoring case", () => {
    expect(filterByMeta(sessions, "WORKTREE").map((x) => x.id)).toEqual(["a"]);
  });

  it("matches the folder path", () => {
    expect(filterByMeta(sessions, "fidelypass").map((x) => x.id)).toEqual([
      "b",
    ]);
  });

  it("requires every term, across title and path", () => {
    expect(filterByMeta(sessions, "arkadia worktree").map((x) => x.id)).toEqual(
      ["a"],
    );
    expect(filterByMeta(sessions, "arkadia codex")).toHaveLength(0);
  });
});

describe("mergeSearchResults", () => {
  const all = [
    s("a", "fix sidebar worktree flow", "C:\\p\\Arkadia", NOW),
    s("b", "Audit Codex", "C:\\p\\FidelyPass", NOW - DAY),
    s("c", "Migration Supabase", "C:\\p\\Kalor", NOW - 2 * DAY),
  ];

  it("keeps metadata matches first, then content-only ones with their excerpt", () => {
    const merged = mergeSearchResults(
      all,
      [all[0]],
      [
        { id: "a", excerpt: "…worktree…", count: 3 },
        { id: "c", excerpt: "…le worktree est nettoyé…", count: 7 },
      ],
    );
    expect(merged.map((x) => x.id)).toEqual(["a", "c"]);
    // The title match keeps no excerpt (it is already visible in the title).
    expect(merged[0].excerpt).toBeUndefined();
    expect(merged[1].excerpt).toBe("…le worktree est nettoyé…");
  });

  it("gives a title match its badge when the content scan found occurrences too", () => {
    const merged = mergeSearchResults(
      all,
      [all[0]],
      [{ id: "a", excerpt: "…worktree…", count: 12 }],
    );
    expect(merged[0].count).toBe(12);
  });

  it("leaves the badge off a title match the content scan never saw", () => {
    const merged = mergeSearchResults(all, [all[1]], []);
    expect(merged[0].count).toBeUndefined();
  });

  it("preserves recency order among content matches", () => {
    const merged = mergeSearchResults(
      all,
      [],
      [
        { id: "c", excerpt: "x", count: 1 },
        { id: "b", excerpt: "y", count: 1 },
      ],
    );
    expect(merged.map((x) => x.id)).toEqual(["b", "c"]);
  });

  it("ignores hits for sessions absent from the listing", () => {
    const merged = mergeSearchResults(
      all,
      [],
      [{ id: "ghost", excerpt: "x", count: 4 }],
    );
    expect(merged).toHaveLength(0);
  });
});

describe("groupByRecency", () => {
  it("buckets by day boundary, not by elapsed hours", () => {
    // 00:30 today is 14 h ago, but it is still "Aujourd'hui".
    const early = new Date(2026, 6, 28, 0, 30).getTime();
    const groups = groupByRecency([{ ...s("a", "t", "C:\\p", early) }], NOW);
    expect(groups.map((g) => g.label)).toEqual(["Aujourd'hui"]);
  });

  it("splits into the expected buckets and drops empty ones", () => {
    const sessions = [
      s("today", "t", "C:\\p", NOW - 60_000),
      s("yesterday", "t", "C:\\p", NOW - DAY),
      s("week", "t", "C:\\p", NOW - 4 * DAY),
      s("old", "t", "C:\\p", NOW - 200 * DAY),
    ];
    const groups = groupByRecency(sessions, NOW);
    expect(groups.map((g) => g.label)).toEqual([
      "Aujourd'hui",
      "Hier",
      "7 derniers jours",
      "Plus ancien",
    ]);
    expect(groups[2].sessions.map((x) => x.id)).toEqual(["week"]);
  });

  it("returns nothing for an empty list", () => {
    expect(groupByRecency([], NOW)).toEqual([]);
  });
});

describe("formatWhen", () => {
  it("shows the time for today", () => {
    expect(formatWhen(new Date(2026, 6, 28, 9, 5).getTime(), NOW)).toBe(
      "09:05",
    );
  });

  it("shows day and month for an earlier date this year", () => {
    expect(formatWhen(new Date(2026, 6, 24, 9, 5).getTime(), NOW)).toBe(
      "24 juil.",
    );
  });

  it("adds the year for another year", () => {
    expect(formatWhen(new Date(2025, 11, 3, 9, 5).getTime(), NOW)).toBe(
      "3 déc. 2025",
    );
  });
});

describe("formatWhenWithTime", () => {
  it("shows the time alone for today", () => {
    expect(formatWhenWithTime(new Date(2026, 6, 28, 9, 5).getTime(), NOW)).toBe(
      "09:05",
    );
  });

  it("says 'hier' for yesterday, even a few minutes before midnight", () => {
    expect(
      formatWhenWithTime(new Date(2026, 6, 27, 23, 58).getTime(), NOW),
    ).toBe("hier 23:58");
  });

  it("adds day and month for an earlier date this year", () => {
    expect(
      formatWhenWithTime(new Date(2026, 6, 5, 14, 32).getTime(), NOW),
    ).toBe("5 juil. 14:32");
  });

  it("adds the year for another year", () => {
    expect(
      formatWhenWithTime(new Date(2025, 11, 5, 14, 32).getTime(), NOW),
    ).toBe("5 déc. 2025 14:32");
  });
});

describe("searchSections", () => {
  const all = [
    s("new-msg", "Autre sujet", "C:\\p\\Kalor", NOW),
    s("title", "Réglage de l'écran", "C:\\p\\Arkadia", NOW - DAY),
    s("old-msg", "Migration", "C:\\p\\Kalor", NOW - 3 * DAY),
    s("nothing", "Rien", "C:\\p\\Kalor", NOW - 4 * DAY),
    s("old-title", "Ecran de veille", "C:\\p\\Arkadia", NOW - 5 * DAY),
  ];
  const hit = (id: string) => ({ id, excerpt: "x", count: 2, messages: 1 });

  it("puts title matches first, accents ignored, and message-only ones after", () => {
    const { titles, messages } = searchSections(all, "ECRAN", [
      hit("old-msg"),
      hit("new-msg"),
    ]);
    expect(titles.map((x) => x.id)).toEqual(["title", "old-title"]);
    expect(messages.map((x) => x.id)).toEqual(["new-msg", "old-msg"]);
  });

  it("orders each section newest first whatever the input order", () => {
    const { titles } = searchSections([...all].reverse(), "ecran", []);
    expect(titles.map((x) => x.id)).toEqual(["title", "old-title"]);
  });

  it("carries the hit in both sections, and leaves it off when there is none", () => {
    const { titles, messages } = searchSections(all, "ecran", [
      hit("title"),
      hit("old-msg"),
    ]);
    expect(titles[0].hit?.id).toBe("title");
    expect(titles[1].hit).toBeUndefined();
    expect(messages[0].hit?.id).toBe("old-msg");
  });

  it("drops a session that matched neither the title nor the messages", () => {
    const { titles, messages } = searchSections(all, "ecran", []);
    expect([...titles, ...messages].map((x) => x.id)).not.toContain("nothing");
    expect(messages).toEqual([]);
  });
});

describe("resolveProjectTarget", () => {
  const projects = [
    p("ark", "Arkadia", "C:\\Users\\T\\Desktop\\Claude Desktop\\Arkadia"),
    p(
      "old",
      "Arkadia-old",
      "C:\\Users\\T\\Desktop\\Claude Desktop\\Arkadia-old",
    ),
    p("desk", "Desktop", "C:\\Users\\T\\Desktop"),
  ];

  it("matches an identical path regardless of case and separators", () => {
    expect(
      resolveProjectTarget(
        projects,
        "c:/users/t/desktop/claude desktop/arkadia",
      ),
    ).toEqual({ kind: "existing", projectId: "ark" });
  });

  it("adopts a subfolder into the longest matching parent", () => {
    expect(
      resolveProjectTarget(
        projects,
        "C:\\Users\\T\\Desktop\\Claude Desktop\\Arkadia\\src-tauri",
      ),
    ).toEqual({ kind: "existing", projectId: "ark" });
  });

  it("never treats a same-prefix sibling as a parent", () => {
    // …\Arkadia must not adopt …\Arkadia-old (which has its own project).
    expect(
      resolveProjectTarget(
        projects,
        "C:\\Users\\T\\Desktop\\Claude Desktop\\Arkadia-old",
      ),
    ).toEqual({ kind: "existing", projectId: "old" });
  });

  it("creates a project named after the folder when nothing matches", () => {
    expect(resolveProjectTarget([], "C:\\Users\\T\\Desktop\\Qwitt")).toEqual({
      kind: "create",
      name: "Qwitt",
      path: "C:\\Users\\T\\Desktop\\Qwitt",
    });
  });

  it("ignores projects with an empty path", () => {
    expect(resolveProjectTarget([p("x", "Vide", "")], "C:\\a\\b")).toEqual({
      kind: "create",
      name: "b",
      path: "C:\\a\\b",
    });
  });
});

describe("projectBuckets", () => {
  const ark: Project = {
    ...p("ark", "Arkadia", "C:\\Users\\T\\Desktop\\Claude Desktop\\Arkadia"),
    color: "#38bdf8",
  };
  const vtc = p("vtc", "VTC-Planner", "C:\\Users\\T\\Desktop\\VTC-Planner");

  it("counts a subfolder under its parent project and orders by freshest session", () => {
    const buckets = projectBuckets(
      [
        s("a", "t", vtc.path, NOW - DAY),
        s("b", "t", `${ark.path}\\src-tauri`, NOW - 5 * DAY),
        s("c", "t", ark.path, NOW - 6 * DAY),
        s("d", "t", ark.path, NOW),
      ],
      [ark, vtc],
    );
    expect(buckets).toEqual([
      {
        key: "ark",
        name: "Arkadia",
        color: "#38bdf8",
        path: ark.path,
        count: 3,
        mtime: NOW,
      },
      {
        key: "vtc",
        name: "VTC-Planner",
        color: "#fff",
        path: vtc.path,
        count: 1,
        mtime: NOW - DAY,
      },
    ]);
  });

  it("gives a folder with no project a colourless bucket, whatever its casing", () => {
    const buckets = projectBuckets(
      [
        s("a", "t", "C:\\Users\\T\\Desktop\\Qwitt", NOW),
        s("b", "t", "c:\\users\\t\\desktop\\qwitt", NOW - 1000),
      ],
      [ark],
    );
    expect(buckets).toHaveLength(1);
    expect(buckets[0]).toMatchObject({
      name: "Qwitt",
      color: null,
      path: "C:\\Users\\T\\Desktop\\Qwitt",
      count: 2,
    });
  });

  it("gives projectKeyOf the key of the bucket a session is counted in", () => {
    const sessions = [
      s("a", "t", `${ark.path}\\src-tauri`, NOW),
      s("b", "t", "C:\\Users\\T\\Desktop\\Qwitt", NOW),
    ];
    const keys = projectBuckets(sessions, [ark]).map((b) => b.key);
    expect(sessions.map((x) => projectKeyOf([ark], x.cwd))).toEqual(
      expect.arrayContaining(keys),
    );
    expect(projectKeyOf([ark], sessions[0].cwd)).toBe("ark");
  });
});

describe("recentSessionsByProject", () => {
  const ark = p(
    "ark",
    "Arkadia",
    "C:\\Users\\T\\Desktop\\Claude Desktop\\Arkadia",
  );
  const vtc = p("vtc", "VTC-Planner", "C:\\Users\\T\\Desktop\\VTC-Planner");

  it("attaches subfolder sessions to their project and orders them newest first", () => {
    const byProject = recentSessionsByProject(
      [
        s("ark-old", "old", ark.path, NOW - DAY),
        s("vtc", "vtc", vtc.path, NOW - 2000),
        s("ark-new", "new", `${ark.path}\\src-tauri`, NOW),
      ],
      [ark, vtc],
    );

    expect(byProject.ark.map((session) => session.id)).toEqual([
      "ark-new",
      "ark-old",
    ]);
    expect(byProject.vtc.map((session) => session.id)).toEqual(["vtc"]);
  });

  it("does not expose sessions that belong to no sidebar project", () => {
    const byProject = recentSessionsByProject(
      [s("other", "other", "C:\\Users\\T\\Desktop\\Other", NOW)],
      [ark],
    );

    expect(byProject).toEqual({});
  });
});

describe("nextSidebarSessionCount", () => {
  it("starts at two and reveals two more discussions per request", () => {
    expect(nextSidebarSessionCount(undefined, 7)).toBe(2);
    expect(nextSidebarSessionCount(2, 7)).toBe(4);
    expect(nextSidebarSessionCount(4, 7)).toBe(6);
  });

  it("never exceeds the number of available discussions", () => {
    expect(nextSidebarSessionCount(6, 7)).toBe(7);
    expect(nextSidebarSessionCount(undefined, 1)).toBe(1);
    expect(nextSidebarSessionCount(undefined, 0)).toBe(0);
  });
});

describe("toggleSidebarSessionProject", () => {
  it("opens the clicked project and keeps every other project closed", () => {
    expect(toggleSidebarSessionProject(null, "arkadia")).toBe("arkadia");
    expect(toggleSidebarSessionProject("arkadia", "vtc")).toBe("vtc");
  });

  it("closes the project when its header is clicked again", () => {
    expect(toggleSidebarSessionProject("arkadia", "arkadia")).toBeNull();
  });
});

describe("baseName", () => {
  it("keeps the original casing of the folder", () => {
    expect(baseName("C:\\Users\\T\\Desktop\\VTC-Planner")).toBe("VTC-Planner");
  });

  it("tolerates a trailing separator", () => {
    expect(baseName("C:\\Users\\T\\Desktop\\Qwitt\\")).toBe("Qwitt");
  });
});
