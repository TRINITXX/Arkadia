import { describe, expect, it } from "vitest";
import { acpLaunch } from "@chat-server/acpClient";

describe("acpLaunch", () => {
  it("runs a Windows .cmd / .bat shim through cmd.exe, an .exe directly", () => {
    expect(acpLaunch("C:\\Users\\me\\agy\\bin\\agy.exe", "win32")).toEqual({
      file: "C:\\Users\\me\\agy\\bin\\agy.exe",
      args: ["acp"],
      verbatim: false,
    });
    expect(
      acpLaunch(
        "C:\\Program Files\\agy\\agy.CMD",
        "win32",
        "C:\\Windows\\system32\\cmd.exe",
      ),
    ).toEqual({
      file: "C:\\Windows\\system32\\cmd.exe",
      args: ["/d", "/s", "/c", '""C:\\Program Files\\agy\\agy.CMD" acp"'],
      verbatim: true,
    });
    expect(acpLaunch("/usr/local/bin/agy.cmd", "linux").args).toEqual(["acp"]);
  });

  it("refuses a shim path cmd.exe would still expand", () => {
    expect(() => acpLaunch("C:\\%TEMP%\\agy.bat", "win32")).toThrow();
  });
});
