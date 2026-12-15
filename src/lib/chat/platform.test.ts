import { describe, expect, it } from "vitest";
import { killGroup } from "../../../chat-server/bash.ts";
import {
  arkadiaDataDir,
  arkadiaDataDirOrTemp,
  claudeExecutable,
} from "../../../chat-server/platform.ts";
import {
  descendantsOf,
  parsePsProcs,
  withDescendants,
  type Proc,
} from "../../../chat-server/reap.ts";
import { outputFiles } from "../../../chat-server/taskOutput.ts";
import { localPathOf } from "../../../chat-server/visualHtml.ts";

const home = "/Users/alexis";
const present =
  (...paths: string[]) =>
  (p: string) =>
    paths.includes(p);

describe("Arkadia's data folder (chat-server/platform.ts)", () => {
  it("is %LOCALAPPDATA%\\Arkadia on Windows, none without it", () => {
    expect(
      arkadiaDataDir({ LOCALAPPDATA: "C:\\Users\\A\\AppData\\Local" }, "win32"),
    ).toMatch(/Local[\\/]Arkadia$/);
    expect(arkadiaDataDir({}, "win32")).toBeNull();
    expect(arkadiaDataDirOrTemp({ TEMP: "T" }, "win32")).toMatch(
      /^T[\\/]Arkadia$/,
    );
  });

  it("is Application Support on macOS, whatever the env", () => {
    expect(arkadiaDataDir({}, "darwin", home)).toBe(
      "/Users/alexis/Library/Application Support/Arkadia",
    );
    expect(arkadiaDataDirOrTemp({}, "darwin")).toMatch(
      /Application Support[\\/]Arkadia$/,
    );
  });
});

describe("the user's Claude Code (chat-server/platform.ts)", () => {
  it("keeps Windows' lookup: ~/.local/bin, then PATH split on `;`", () => {
    const local = "C:\\Users\\A\\.local\\bin\\claude.exe";
    const exists = (p: string) => p === local || p.includes("npm");
    expect(
      claudeExecutable(
        { PATH: "C:\\x;C:\\npm" },
        "win32",
        "C:\\Users\\A",
        exists,
      ),
    ).toBe(local);
    expect(
      claudeExecutable(
        { PATH: "C:\\x;C:\\npm" },
        "win32",
        "C:\\Users\\A",
        (p) => p.includes("npm"),
      ),
    ).toMatch(/npm[\\/]claude\.exe$/);
    expect(
      claudeExecutable({ PATH: "C:\\x" }, "win32", "C:\\Users\\A", () => false),
    ).toBeUndefined();
  });

  it("finds it on the PATH of the Mac (split on `:`) first", () => {
    const env = { PATH: "/usr/bin:/opt/homebrew/bin:/bin" };
    expect(
      claudeExecutable(
        env,
        "darwin",
        home,
        present("/opt/homebrew/bin/claude", "/usr/local/bin/claude"),
      ),
    ).toBe("/opt/homebrew/bin/claude");
  });

  it("finds it in the usual places when the Finder's PATH is minimal", () => {
    const env = { PATH: "/usr/bin:/bin:/usr/sbin:/sbin" };
    expect(
      claudeExecutable(
        env,
        "darwin",
        home,
        present("/opt/homebrew/bin/claude"),
      ),
    ).toBe("/opt/homebrew/bin/claude");
    expect(
      claudeExecutable(
        {},
        "darwin",
        home,
        present("/Users/alexis/.local/bin/claude"),
      ),
    ).toBe("/Users/alexis/.local/bin/claude");
    expect(
      claudeExecutable({}, "darwin", home, present("/usr/local/bin/claude")),
    ).toBe("/usr/local/bin/claude");
    expect(claudeExecutable({}, "darwin", home, () => false)).toBeUndefined();
  });

  it("answers an absolute path even for a relative PATH entry", () => {
    const found = claudeExecutable({ PATH: ":bin" }, "darwin", home, (p) =>
      p.endsWith("/bin/claude"),
    );
    expect(found?.startsWith("/")).toBe(true);
  });
});

describe("paths of the Mac in a visual and in a task's output (chat-server)", () => {
  it("accepts a rooted path or a file: URL on macOS, never a share", () => {
    expect(
      localPathOf("/Users/alexis/Pictures/Capture d'écran (1).png", "darwin"),
    ).toBe("/Users/alexis/Pictures/Capture d'écran (1).png");
    expect(localPathOf("file:///Users/alexis/a%20b.png", "darwin")).toBe(
      "/Users/alexis/a b.png",
    );
    expect(localPathOf("file://localhost/Users/alexis/a.png", "darwin")).toBe(
      "/Users/alexis/a.png",
    );
    expect(localPathOf("//server/share/a.png", "darwin")).toBeNull();
    expect(localPathOf("file:////server/a.png", "darwin")).toBeNull();
    expect(localPathOf("images/a.png", "darwin")).toBeNull();
    expect(localPathOf("/a<b>.png", "darwin")).toBeNull();
    expect(localPathOf("C:/a.png", "darwin")).toBeNull();
    // The automounter connects to another machine when such a path is opened.
    expect(localPathOf("/net/host/export/a.png", "darwin")).toBeNull();
    expect(localPathOf("/Network/Servers/h/a.png", "darwin")).toBeNull();
    expect(localPathOf("/Users/a/../../net/h/a.png", "darwin")).toBeNull();
    expect(localPathOf("file:///net/host/a.png", "darwin")).toBeNull();
    expect(localPathOf("/Users/a/network/a.png", "darwin")).toBe(
      "/Users/a/network/a.png",
    );
  });

  it("leaves Windows as it was: a rooted path is a page's own URL there", () => {
    expect(localPathOf("/Users/alexis/a.png", "win32")).toBeNull();
    expect(localPathOf("C:\\a.png", "win32")).toBe("C:\\a.png");
    expect(localPathOf("file:///C:/a.png", "win32")).toBe("C:/a.png");
  });

  it("reads a background shell's output file on macOS", () => {
    const text =
      "Command running in background with ID: bx1. Output is being written to: /private/tmp/claude-501/-Users-a/x/tasks/bx1.output. You will be notified";
    expect(outputFiles(text, "darwin")).toEqual([
      ["bx1", "/private/tmp/claude-501/-Users-a/x/tasks/bx1.output"],
    ]);
    expect(outputFiles(text, "win32")).toEqual([]);
    expect(outputFiles("cat /tmp/tasks/abc.output", "darwin")).toEqual([]);
  });
});

describe("what a closed chat left running, on macOS (chat-server/reap.ts)", () => {
  it("reads `ps`'s lines: pid, parent, start (whole seconds) and program name", () => {
    const text = [
      "    1     0 Mon Dec 15 10:00:00 2026 /sbin/launchd",
      "  812   400 Mon Dec 15 10:01:02 2026 /opt/homebrew/bin/node",
      "  900   812 Tue Dec  1 09:05:00 2026 /Applications/Code Helper.app/Contents/MacOS/Code Helper",
      "garbage",
    ].join("\n");
    const procs = parsePsProcs(text);
    expect(procs.map((p) => [p.pid, p.ppid, p.name])).toEqual([
      [1, 0, "launchd"],
      [812, 400, "node"],
      [900, 812, "Code Helper"],
    ]);
    expect(procs[1].created).toBe(Date.parse("Mon Dec 15 10:01:02 2026") + 500);
  });

  it("kills what a leftover started too (no `taskkill /T` there)", () => {
    const p = (pid: number, ppid: number): Proc => ({
      pid,
      ppid,
      created: 0,
      name: "x",
    });
    const procs = [p(10, 1), p(11, 10), p(12, 11), p(20, 1)];
    expect(withDescendants([p(10, 1)], procs).sort()).toEqual([10, 11, 12]);
  });

  it("finds what is under the server as it leaves, never the server itself", () => {
    const p = (pid: number, ppid: number): Proc => ({
      pid,
      ppid,
      created: 0,
      name: "x",
    });
    const procs = [p(5, 1), p(10, 5), p(11, 10), p(12, 5), p(20, 1)];
    expect(descendantsOf(5, procs).sort()).toEqual([10, 11, 12]);
    expect(descendantsOf(20, procs)).toEqual([]);
  });
});

describe("stopping a `!` command's process group on macOS (chat-server/bash.ts)", () => {
  it("sends SIGTERM to the group, then SIGKILL to what survived", async () => {
    const sent: [number, string | number][] = [];
    await killGroup(42, (pid, signal) => void sent.push([pid, signal]), 120);
    expect(sent[0]).toEqual([-42, "SIGTERM"]);
    expect(sent.at(-1)).toEqual([-42, "SIGKILL"]);
  });

  it("stops at the SIGTERM when the group is gone", async () => {
    const sent: (string | number)[] = [];
    let gone = false;
    await killGroup(
      42,
      (_pid, signal) => {
        sent.push(signal);
        if (signal === "SIGTERM") gone = true;
        else if (signal === 0 && gone) throw new Error("ESRCH");
      },
      1_000,
    );
    expect(sent).not.toContain("SIGKILL");
  });
});
