import { describe, expect, it } from "vitest";
import {
  NO_PROJECT_SYNC,
  baselineOf,
  dropDeadProjects,
  folderHere,
  foldersToFind,
  fromSameBuild,
  isProjectDead,
  markDeleted,
  mergeSharedProjects,
  projectsPayload,
  readProjectSync,
  rebaseline,
  samePath,
  seedProjectSync,
  stampLocalChanges,
  validateProjectsPayload,
  type ProjectSync,
} from "@/lib/sharedProjects";
import type { Project, Workspace } from "@/types";

function project(id: string, extra: Partial<Project> = {}): Project {
  return {
    id,
    name: id,
    path: `C:\\Users\\x\\Desktop\\${id}`,
    color: "#ff6b6b",
    order: 0,
    ...extra,
  };
}

function workspace(id: string, extra: Partial<Workspace> = {}): Workspace {
  return { id, name: id, order: 0, collapsed: false, ...extra };
}

function sync(extra: Partial<ProjectSync> = {}): ProjectSync {
  return { ...NO_PROJECT_SYNC, ...extra };
}

/** What the other machine would send for these lists and dates. */
function from(
  projects: Project[],
  workspaces: Workspace[],
  dates: Partial<ProjectSync>,
): unknown {
  return JSON.parse(
    JSON.stringify(projectsPayload(projects, workspaces, sync(dates))),
  );
}

const none = new Set<string>();

describe("mergeSharedProjects", () => {
  it("takes a newer change with its date, and keeps this machine's folder and « Actifs » order", () => {
    const mine = [project("a", { activeOrder: 2 })];
    const merge = mergeSharedProjects(
      from(
        [project("a", { name: "A2", color: "#4f9dff", path: "/Users/x/a" })],
        [],
        { projects: { a: 200 } },
      ),
      mine,
      [],
      sync({ projects: { a: 100 } }),
      none,
    );
    expect(merge?.projects).toEqual([
      { ...mine[0], name: "A2", color: "#4f9dff", workspaceId: null },
    ]);
    expect(merge?.sync.projects).toEqual({ a: 200 });
  });

  it("keeps ours when ours is as new or newer", () => {
    const incoming = from([project("a", { name: "old" })], [], {
      projects: { a: 100 },
    });
    expect(
      mergeSharedProjects(
        incoming,
        [project("a")],
        [],
        sync({ projects: { a: 100 } }),
        none,
      ),
    ).toBeNull();
    expect(
      mergeSharedProjects(
        incoming,
        [project("a")],
        [],
        sync({ projects: { a: 300 } }),
        none,
      ),
    ).toBeNull();
  });

  it("adds a project it lacks without a folder here, whatever its date", () => {
    const merge = mergeSharedProjects(
      from([project("new", { workspaceId: "w" })], [workspace("w")], {}),
      [],
      [],
      NO_PROJECT_SYNC,
      none,
    );
    expect(merge?.projects).toEqual([
      {
        id: "new",
        name: "new",
        path: "",
        color: "#ff6b6b",
        order: 0,
        workspaceId: "w",
      },
    ]);
    expect(merge?.workspaces).toEqual([workspace("w")]);
  });

  it("deletes on a tombstone newer than our last change, and a tombstone keeps it from coming back", () => {
    const merge = mergeSharedProjects(
      from([], [], { deletedProjects: { a: 300 } }),
      [project("a"), project("b")],
      [],
      sync({ projects: { a: 100, b: 100 } }),
      none,
    );
    expect(merge?.projects.map((p) => p.id)).toEqual(["b"]);
    expect(merge?.sync.deletedProjects).toEqual({ a: 300 });
    // The other machine's older copy does not bring it back.
    expect(
      mergeSharedProjects(
        from([project("a")], [], { projects: { a: 200 } }),
        merge?.projects ?? [],
        [],
        merge?.sync ?? NO_PROJECT_SYNC,
        none,
      ),
    ).toBeNull();
  });

  it("keeps a project changed here after the other machine deleted it", () => {
    const merge = mergeSharedProjects(
      from([], [], { deletedProjects: { a: 300 } }),
      [project("a")],
      [],
      sync({ projects: { a: 400 } }),
      none,
    );
    expect(merge?.projects.map((p) => p.id)).toEqual(["a"]);
    expect(merge && isProjectDead(merge.sync, "a")).toBe(false);
  });

  it("never closes a tab: a deleted project with tabs open here stays, dead, until they close", () => {
    const merge = mergeSharedProjects(
      from([], [], { deletedProjects: { a: 300 } }),
      [project("a")],
      [],
      sync({ projects: { a: 100 } }),
      new Set(["a"]),
    );
    expect(merge?.projects.map((p) => p.id)).toEqual(["a"]);
    const after = merge?.sync ?? NO_PROJECT_SYNC;
    expect(isProjectDead(after, "a")).toBe(true);
    // Not sent back as alive, not dated when touched.
    expect(projectsPayload(merge?.projects ?? [], [], after).projects).toEqual(
      [],
    );
    const list = merge?.projects ?? [];
    expect(dropDeadProjects(list, after, new Set(["a"]))).toBe(list);
    expect(dropDeadProjects(list, after, none)).toEqual([]);
  });

  it("deletes a workspace and sends its projects back to the ungrouped ones", () => {
    const merge = mergeSharedProjects(
      from([], [], { deletedWorkspaces: { w: 300 } }),
      [project("a", { workspaceId: "w" })],
      [workspace("w")],
      sync({ workspaces: { w: 100 } }),
      none,
    );
    expect(merge?.workspaces).toEqual([]);
    expect(merge?.projects[0].workspaceId).toBeNull();
  });

  it("keeps a workspace's fold on this machine", () => {
    const merge = mergeSharedProjects(
      from([], [workspace("w", { name: "W2", order: 4 })], {
        workspaces: { w: 200 },
      }),
      [],
      [workspace("w", { collapsed: true })],
      NO_PROJECT_SYNC,
      none,
    );
    expect(merge?.workspaces).toEqual([
      { id: "w", name: "W2", order: 4, collapsed: true },
    ]);
  });

  it("first exchange: a union, pc1's names, colours and order over the Mac's undated ones", () => {
    const pc1Projects = [
      project("shared", { name: "pc1 name", order: 1, workspaceId: "w" }),
      project("pc1only", { order: 2 }),
    ];
    const pc1Workspaces = [workspace("w", { name: "VTC" })];
    const pc1Sync = seedProjectSync(
      NO_PROJECT_SYNC,
      pc1Projects,
      pc1Workspaces,
      false,
    );
    const macProjects = [
      project("shared", { name: "mac name", path: "/Users/x/Projets/shared" }),
      project("maconly", { path: "/Users/x/builds/maconly" }),
    ];
    const macWorkspaces = [workspace("w", { name: "old", collapsed: true })];
    const macSync = seedProjectSync(
      NO_PROJECT_SYNC,
      macProjects,
      macWorkspaces,
      true,
    );
    expect(macSync).toBe(NO_PROJECT_SYNC);

    const onMac = mergeSharedProjects(
      JSON.parse(
        JSON.stringify(projectsPayload(pc1Projects, pc1Workspaces, pc1Sync)),
      ),
      macProjects,
      macWorkspaces,
      macSync,
      none,
    );
    expect(onMac?.projects.map((p) => [p.id, p.name, p.path])).toEqual([
      ["shared", "pc1 name", "/Users/x/Projets/shared"],
      ["maconly", "maconly", "/Users/x/builds/maconly"],
      ["pc1only", "pc1only", ""],
    ]);
    expect(onMac?.projects[0].workspaceId).toBe("w");
    expect(onMac?.workspaces).toEqual([
      { id: "w", name: "VTC", order: 0, collapsed: true },
    ]);

    const onPc1 = mergeSharedProjects(
      JSON.parse(
        JSON.stringify(
          projectsPayload(
            onMac?.projects ?? [],
            onMac?.workspaces ?? [],
            onMac?.sync ?? NO_PROJECT_SYNC,
          ),
        ),
      ),
      pc1Projects,
      pc1Workspaces,
      pc1Sync,
      none,
    );
    // pc1 keeps its own and gains the Mac's, without a folder.
    expect(onPc1?.projects.map((p) => [p.id, p.name, p.path])).toEqual([
      ["shared", "pc1 name", pc1Projects[0].path],
      ["pc1only", "pc1only", pc1Projects[1].path],
      ["maconly", "maconly", ""],
    ]);
  });

  it("drops a malformed entry alone, never the whole list", () => {
    const good = from([project("a"), project("b")], [workspace("w")], {
      projects: { a: 10, b: 10 },
    });
    expect(validateProjectsPayload(good)).toBeDefined();
    const kept = (mutate: (x: Record<string, unknown>) => void) => {
      const copy = JSON.parse(JSON.stringify(good)) as Record<string, unknown>;
      mutate(copy);
      return mergeSharedProjects(copy, [], [], NO_PROJECT_SYNC, none)
        ?.projects.map((p) => p.id)
        .join(",");
    };
    const projects = (x: Record<string, unknown>) =>
      x.projects as Record<string, unknown>[];
    expect(kept(() => {})).toBe("a,b");
    expect(kept((x) => (projects(x)[1].color = "red;x"))).toBe("a");
    expect(kept((x) => (projects(x)[1].color = `#${"0".repeat(40)}`))).toBe(
      "a",
    );
    expect(kept((x) => (projects(x)[1].order = "1"))).toBe("a");
    expect(kept((x) => (projects(x)[1].id = projects(x)[0].id))).toBe("a");
    expect(kept((x) => (projects(x)[1].id = "__proto__"))).toBe("a");
    expect(kept((x) => (projects(x)[1].workspaceId = 3))).toBe("a");
    expect(kept((x) => delete projects(x)[1].path)).toBe("a");
    // A bad date is dropped alone too: b still comes, undated.
    expect(
      kept(
        (x) =>
          ((x.sync as Record<string, unknown>).projects = { a: 10, b: -1 }),
      ),
    ).toBe("a,b");
    // A wrong shape still refuses the payload whole.
    expect(kept((x) => delete x.workspaces)).toBeUndefined();
    expect(kept((x) => delete x.sync)).toBeUndefined();
    expect(mergeSharedProjects(null, [], [], NO_PROJECT_SYNC, none)).toBeNull();
  });

  it("takes any CSS colour a style can hold, never markup", () => {
    const colour = (color: string) =>
      validateProjectsPayload(from([project("a", { color })], [], {}))?.projects
        .length;
    expect(colour("#4f9dff")).toBe(1);
    expect(colour("red")).toBe(1);
    expect(colour("rgb(10 20 30 / 50%)")).toBe(1);
    expect(colour("hsl(210, 100%, 65%)")).toBe(1);
    expect(colour("red;background:url(x)")).toBe(0);
    expect(colour('"><b>')).toBe(0);
    expect(colour("")).toBe(0);
  });
});

describe("fromSameBuild", () => {
  it("never mixes a debug build's list with a release one's", () => {
    const release = from([project("a")], [], {});
    const debug = JSON.parse(
      JSON.stringify(projectsPayload([project("a")], [], sync(), true)),
    ) as unknown;
    expect(fromSameBuild(release, false)).toBe(true);
    expect(fromSameBuild(debug, true)).toBe(true);
    expect(fromSameBuild(release, true)).toBe(false);
    expect(fromSameBuild(debug, false)).toBe(false);
    expect(fromSameBuild(null, false)).toBe(false);
  });
});

describe("rebaseline", () => {
  it("sees the merged entries as received, and keeps an edit made meanwhile to date", () => {
    const before = [project("a"), project("b")];
    const base = baselineOf(before, []);
    // The merge renamed a; meanwhile the user recoloured b (not dated yet).
    const merged = [{ ...before[0], name: "A2" }, before[1]];
    const next = rebaseline(
      base,
      baselineOf(before, []),
      baselineOf(merged, []),
    );
    const shown = [merged[0], { ...before[1], color: "#123456" }];
    const dated = stampLocalChanges(next, shown, [], sync(), 1000);
    expect(dated.projects).toEqual({ b: 1000 });
  });

  it("forgets what the merge removed", () => {
    const before = [project("a")];
    const next = rebaseline(
      baselineOf(before, [workspace("w")]),
      baselineOf(before, [workspace("w")]),
      baselineOf(before, []),
    );
    expect(next.workspaces.has("w")).toBe(false);
    expect(next.projects.get("a")).toBe(
      baselineOf(before, []).projects.get("a"),
    );
  });
});

describe("stampLocalChanges", () => {
  const list = [project("a", { activeOrder: 1 })];
  const spaces = [workspace("w")];
  const base = baselineOf(list, spaces);

  it("dates a rename, a move or a new entry, never before the date held", () => {
    const next = stampLocalChanges(
      base,
      [{ ...list[0], name: "A2" }, project("b")],
      [workspace("w", { order: 2 })],
      sync({ projects: { a: 5000 } }),
      1000,
    );
    expect(next.projects).toEqual({ a: 5001, b: 1000 });
    expect(next.workspaces).toEqual({ w: 1000 });
  });

  it("dates nothing for a folder, an « Actifs » order, a fold or a removal", () => {
    const before = sync({ projects: { a: 5 } });
    expect(
      stampLocalChanges(
        base,
        [{ ...list[0], path: "", activeOrder: 9 }],
        [workspace("w", { collapsed: true })],
        before,
        1000,
      ),
    ).toBe(before);
    expect(stampLocalChanges(base, [], spaces, before, 1000)).toBe(before);
  });

  it("a deletion is a tombstone newer than the last change", () => {
    const after = markDeleted(
      sync({ projects: { a: 5000 } }),
      "project",
      "a",
      1000,
    );
    expect(after.deletedProjects).toEqual({ a: 5001 });
    expect(isProjectDead(after, "a")).toBe(true);
  });
});

describe("seedProjectSync and readProjectSync", () => {
  it("dates pc1's undated entries 1, not the Mac's, nor a tombstoned one", () => {
    const seeded = seedProjectSync(
      sync({ projects: { a: 50 }, deletedProjects: { gone: 9 } }),
      [project("a"), project("b"), project("gone")],
      [workspace("w")],
      false,
    );
    expect(seeded.projects).toEqual({ a: 50, b: 1 });
    expect(seeded.workspaces).toEqual({ w: 1 });
  });

  it("drops what it cannot read", () => {
    expect(readProjectSync("x")).toEqual(NO_PROJECT_SYNC);
    expect(
      readProjectSync({ projects: { a: 3, b: "x", c: Number.NaN } }).projects,
    ).toEqual({ a: 3 });
  });
});

describe("folders", () => {
  const pc1 = {
    home: "C:\\Users\\TRINITX",
    desktop: "C:\\Users\\TRINITX\\Desktop",
  };
  const mac = { home: "/Users/trinitx", desktop: "/Users/trinitx/Desktop" };

  it("gives a pc1 project its Mac folder by the import's rule", () => {
    expect(
      folderHere(
        "C:\\Users\\TRINITX\\Desktop\\Claude Desktop\\Arkadia",
        "mac",
        mac,
      ),
    ).toBe("/Users/trinitx/Projets/Claude Desktop/Arkadia");
    expect(folderHere("E:\\work\\site", "mac", mac)).toBeNull();
  });

  it("gives a Mac project its pc1 folder by the same rule backwards", () => {
    expect(
      folderHere("/Users/trinitx/Projets/VTC-Planner/Motion", "pc1", pc1),
    ).toBe("C:\\Users\\TRINITX\\Desktop\\VTC-Planner\\Motion");
    expect(folderHere("/Users/trinitx/.claude/skills", "pc1", pc1)).toBe(
      "C:\\Users\\TRINITX\\.claude\\skills",
    );
    expect(
      folderHere("/Users/trinitx/builds/arkadia-port-check", "pc1", pc1),
    ).toBeNull();
  });

  it("looks for the folders of the projects that have none here", () => {
    const incoming = validateProjectsPayload(
      from([project("a"), project("b"), project("c", { path: "" })], [], {}),
    );
    expect(incoming).toBeDefined();
    if (!incoming) return;
    expect(
      foldersToFind(
        [project("a", { path: "" }), project("b"), project("c", { path: "" })],
        incoming,
      ),
    ).toEqual([{ id: "a", theirPath: project("a").path }]);
  });

  it("compares two spellings of one folder", () => {
    expect(samePath("C:\\A\\b\\", "c:/a/B")).toBe(true);
    expect(samePath("", "")).toBe(false);
  });
});
