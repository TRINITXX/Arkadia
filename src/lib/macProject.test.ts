import { describe, expect, it } from "vitest";
import type { Project } from "@/types";
import { macDirForCwd, macFolderFor } from "./macProject";

function proj(path: string, extra: Partial<Project> = {}): Project {
  return {
    id: path,
    name: "p",
    path,
    color: "#a8a8a8",
    order: 0,
    workspaceId: null,
    ...extra,
  };
}

describe("macFolderFor", () => {
  it("maps a Desktop folder to the same path under ~/Projets", () => {
    expect(
      macFolderFor("C:\\Users\\TRINITX\\Desktop\\Claude Desktop\\Arkadia"),
    ).toBe("~/Projets/Claude Desktop/Arkadia");
    expect(macFolderFor("C:\\Users\\TRINITX\\Desktop\\VTC-Planner\\")).toBe(
      "~/Projets/VTC-Planner",
    );
  });

  it("gives the synced folders outside the Desktop their own place", () => {
    expect(macFolderFor("D:\\Assets IA")).toBe(
      "~/Projets/Claude Desktop/Assets IA",
    );
    expect(macFolderFor("C:\\Users\\TRINITX\\Desktop\\Transferts")).toBe(
      "~/Transferts",
    );
    expect(macFolderFor("C:\\Users\\TRINITX\\.claude\\skills")).toBe(
      "~/.claude/skills",
    );
  });

  it("falls back on the folder's name for an unsynced place", () => {
    expect(macFolderFor("E:\\work\\site")).toBe("~/Projets/site");
    expect(macFolderFor("")).toBe("~/Projets");
  });
});

describe("macDirForCwd", () => {
  const root = "C:\\Users\\TRINITX\\Desktop\\VTC-Planner";

  it("is undefined for a project that stays on pc1", () => {
    expect(macDirForCwd([proj(root)], root)).toBeUndefined();
    expect(macDirForCwd([], root)).toBeUndefined();
  });

  it("uses the guessed folder, or the one the user typed", () => {
    expect(macDirForCwd([proj(root, { onMac: true })], root)).toBe(
      "~/Projets/VTC-Planner",
    );
    expect(
      macDirForCwd([proj(root, { onMac: true, macPath: "~/dev/vtc/" })], root),
    ).toBe("~/dev/vtc");
  });

  it("keeps the sub-path of a folder under the project", () => {
    const p = proj(root, { onMac: true });
    expect(macDirForCwd([p], `${root}\\VTC-Planner-Website\\src`)).toBe(
      "~/Projets/VTC-Planner/VTC-Planner-Website/src",
    );
    // Same prefix, other folder: not under the project.
    expect(macDirForCwd([p], `${root}-old`)).toBeUndefined();
  });

  it("goes by the deepest project containing the folder", () => {
    const parent = proj(root, { onMac: true });
    const child = proj(`${root}\\VTC-Planner-Mobile`);
    expect(
      macDirForCwd([parent, child], `${root}\\VTC-Planner-Mobile\\app`),
    ).toBeUndefined();
  });
});
