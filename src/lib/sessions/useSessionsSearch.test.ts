import { describe, it, expect } from "vitest";
import {
  buildSessionsView,
  limitSections,
  projectFilterFalls,
  type SessionSection,
} from "./useSessionsSearch";
import type { ClaudeSession, SessionMatch } from "@/lib/sessionsIndex";
import type { Project } from "@/types";

const s = (
  id: string,
  title: string,
  cwd: string,
  mtime: number,
): ClaudeSession => ({
  id,
  path: `C:\\Users\\T\\.claude\\projects\\enc\\${id}.jsonl`,
  cwd,
  title,
  from_prompt: false,
  mtime,
});

const project = (id: string, name: string, path: string): Project => ({
  id,
  name,
  path,
  color: "#fff",
  order: 0,
});

const match = (id: string): SessionMatch => ({
  id,
  excerpt: "…",
  count: 1,
  messages: 1,
  passages: [],
  at: [0],
  prose: 4,
});

// 2026-07-28 14:30 local: every date below is anchored on it.
const NOW = new Date(2026, 6, 28, 14, 30).getTime();
const DAY = 24 * 60 * 60 * 1000;
const ARK = "C:\\Users\\T\\Desktop\\Arkadia";
const FID = "C:\\Users\\T\\Desktop\\FidelyPass";
const projects = [project("p1", "Arkadia", ARK), project("p2", "Fidely", FID)];
const sessions = [
  s("a", "Écran de connexion", ARK, NOW - 1000),
  s("b", "Audit des prix", FID, NOW - DAY),
  s("c", "Notes diverses", ARK, NOW - 10 * DAY),
];

const view = (over: Partial<Parameters<typeof buildSessionsView>[0]> = {}) =>
  buildSessionsView({
    sessions,
    projects,
    query: "",
    matches: null,
    projectKey: null,
    now: NOW,
    ...over,
  });

describe("buildSessionsView", () => {
  it("groups every session by date when there is no query", () => {
    const v = view();
    expect(v.sections.map((x) => x.label)).toEqual([
      "Aujourd'hui",
      "Hier",
      "Ce mois-ci",
    ]);
    expect(v.total).toBe(3);
    expect(v.buckets.find((b) => b.key === "p1")?.count).toBe(2);
  });

  it("splits a search into title matches then message matches", () => {
    const v = view({ query: "ecran", matches: [match("a"), match("b")] });
    expect(v.sections.map((x) => x.label)).toEqual([
      "Dans le titre",
      "Dans les messages",
    ]);
    expect(v.sections[0].sessions.map((x) => x.id)).toEqual(["a"]);
    expect(v.sections[1].sessions.map((x) => x.id)).toEqual(["b"]);
  });

  it("counts the results per project and drops the empty ones", () => {
    const v = view({ query: "ecran", matches: [match("a")] });
    expect(v.buckets.map((b) => [b.key, b.count])).toEqual([["p1", 1]]);
    expect(v.total).toBe(1);
  });

  it("filters on a project", () => {
    const v = view({ projectKey: "p2" });
    expect(v.projectKey).toBe("p2");
    expect(v.sections.flatMap((x) => x.sessions.map((y) => y.id))).toEqual([
      "b",
    ]);
  });

  it("drops a project filter that has no result left", () => {
    const v = view({
      query: "ecran",
      matches: [match("a")],
      projectKey: "p2",
    });
    expect(v.projectKey).toBeNull();
    expect(v.total).toBe(1);
  });

  it("treats a one-letter query as no search", () => {
    expect(view({ query: "e", matches: [] }).sections[0].label).toBe(
      "Aujourd'hui",
    );
  });
});

describe("projectFilterFalls", () => {
  const base = {
    projectFilter: "p2",
    viewProjectKey: null,
    searchable: true,
    answered: false,
  };

  it("keeps the filter while the query's answer has not come", () => {
    expect(projectFilterFalls(base)).toBe(false);
  });

  it("keeps it when the answer has results in the project", () => {
    expect(
      projectFilterFalls({ ...base, viewProjectKey: "p2", answered: true }),
    ).toBe(false);
  });

  it("drops it when the answer leaves nothing in the project", () => {
    expect(projectFilterFalls({ ...base, answered: true })).toBe(true);
  });

  it("drops it without a search when the project is empty", () => {
    expect(projectFilterFalls({ ...base, searchable: false })).toBe(true);
  });

  it("has nothing to drop without a filter", () => {
    expect(
      projectFilterFalls({ ...base, projectFilter: null, answered: true }),
    ).toBe(false);
  });
});

describe("limitSections", () => {
  const section = (label: string, n: number): SessionSection => ({
    label,
    sessions: Array.from({ length: n }, (_, i) =>
      s(`${label}${i}`, "t", ARK, NOW),
    ),
  });

  it("keeps whole sections that fit", () => {
    const out = limitSections([section("x", 2), section("y", 2)], 10);
    expect(out.map((o) => o.sessions.length)).toEqual([2, 2]);
  });

  it("cuts the last section short and drops those after it", () => {
    const out = limitSections(
      [section("x", 3), section("y", 4), section("z", 2)],
      5,
    );
    expect(out.map((o) => [o.label, o.sessions.length])).toEqual([
      ["x", 3],
      ["y", 2],
    ]);
  });
});
