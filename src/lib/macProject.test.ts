import { describe, expect, it } from "vitest";
import { macFolderFor, syncedMacFolder, syncedPc1Folder } from "./macProject";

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

describe("syncedMacFolder and syncedPc1Folder", () => {
  it("refuse a path that climbs out of a synced place", () => {
    expect(
      syncedMacFolder("C:\\Users\\x\\Desktop\\..\\..\\Windows", "/Users/x"),
    ).toBeNull();
    expect(
      syncedPc1Folder(
        "/Users/x/Projets/../../../etc",
        "C:\\Users\\x\\Desktop",
        "C:\\Users\\x",
      ),
    ).toBeNull();
    expect(syncedMacFolder("C:\\Users\\x\\Desktop\\a..b", "/Users/x")).toBe(
      "/Users/x/Projets/a..b",
    );
  });
});
