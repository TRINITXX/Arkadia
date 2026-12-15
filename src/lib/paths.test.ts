import { describe, expect, it } from "vitest";
import {
  basename,
  dirname,
  isAbsoluteLocalPath,
  joinPath,
  lastParts,
  pathRoot,
  pathSeparator,
  shortenHome,
} from "@/lib/paths";

describe("pathSeparator and pathRoot", () => {
  it("follow the platform", () => {
    expect(pathSeparator("windows")).toBe("\\");
    expect(pathSeparator("mac")).toBe("/");
    expect(pathRoot("windows")).toBe("C:\\");
    expect(pathRoot("mac")).toBe("/");
  });
});

describe("isAbsoluteLocalPath", () => {
  it("knows a drive on Windows, never a rooted POSIX path", () => {
    expect(isAbsoluteLocalPath("C:\\a\\b.png", "windows")).toBe(true);
    expect(isAbsoluteLocalPath("d:/a", "windows")).toBe(true);
    expect(isAbsoluteLocalPath("/Users/a", "windows")).toBe(false);
    expect(isAbsoluteLocalPath("a\\b", "windows")).toBe(false);
  });

  it("knows / and ~/ on macOS, never a drive, a URL tail or a relative path", () => {
    expect(isAbsoluteLocalPath("/Users/a/b.png", "mac")).toBe(true);
    expect(isAbsoluteLocalPath("~/Projets/b.png", "mac")).toBe(true);
    expect(isAbsoluteLocalPath("C:\\a\\b.png", "mac")).toBe(false);
    expect(isAbsoluteLocalPath("//host/x.png", "mac")).toBe(false);
    expect(isAbsoluteLocalPath("docs/b.png", "mac")).toBe(false);
  });
});

describe("joinPath", () => {
  it("joins with the platform's separator, one at each joint", () => {
    expect(joinPath(["C:\\proj\\", "\\a", "b"], "windows")).toBe(
      "C:\\proj\\a\\b",
    );
    expect(joinPath(["/Users/me/", "/a", "b.png"], "mac")).toBe(
      "/Users/me/a/b.png",
    );
  });

  it("keeps a root's own slash and skips empty parts", () => {
    expect(joinPath(["/", "tmp"], "mac")).toBe("/tmp");
    expect(joinPath(["C:\\", "tmp"], "windows")).toBe("C:\\tmp");
    expect(joinPath(["/a", "", "b"], "mac")).toBe("/a/b");
  });
});

describe("basename and dirname", () => {
  it("cut at both slash styles on Windows", () => {
    expect(basename("C:\\a/b\\c.png", "windows")).toBe("c.png");
    expect(dirname("C:\\a\\b\\c.png", "windows")).toBe("C:\\a\\b");
    expect(dirname("C:\\a", "windows")).toBe("C:\\");
  });

  it("cut at / on macOS, a trailing slash ignored", () => {
    expect(basename("/Users/me/Projets/", "mac")).toBe("Projets");
    expect(dirname("/Users/me/b.png", "mac")).toBe("/Users/me");
    expect(dirname("/Users", "mac")).toBe("/");
    expect(dirname("/", "mac")).toBe("/");
  });
});

describe("lastParts", () => {
  it("keeps the last two parts with the platform's separator", () => {
    expect(lastParts("C:/builds/arkadia-port-check", "windows")).toBe(
      "builds\\arkadia-port-check",
    );
    expect(lastParts("/Users/me/builds/arkadia-port-check", "mac")).toBe(
      "builds/arkadia-port-check",
    );
    expect(lastParts("/Users", "mac")).toBe("Users");
  });
});

describe("shortenHome", () => {
  it("writes the Windows home as ~, either slash", () => {
    expect(shortenHome("C:/Users/x/a/b.ts", "windows")).toBe("~/a/b.ts");
    expect(shortenHome("C:\\Users\\x\\a", "windows")).toBe("~\\a");
    expect(shortenHome("/Users/x/a", "windows")).toBe("/Users/x/a");
  });

  it("writes the Mac home as ~", () => {
    expect(shortenHome("/Users/trinitx/Projets/a.ts", "mac")).toBe(
      "~/Projets/a.ts",
    );
    expect(shortenHome("/tmp/a.ts", "mac")).toBe("/tmp/a.ts");
  });
});
