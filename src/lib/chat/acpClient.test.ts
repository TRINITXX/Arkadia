import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { AcpClient, acpLaunch } from "@chat-server/acpClient";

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

/** A fake `agy` that leaves a `sleep` of its own behind, then runs `tail` (a shell line). */
async function closeAfter(tail: string): Promise<boolean> {
  const dir = mkdtempSync(join(tmpdir(), "acp-tree-"));
  const pidFile = join(dir, "grandchild.pid");
  const bin = join(dir, "agy");
  writeFileSync(
    bin,
    `#!/bin/sh\nsleep 300 &\necho $! > '${pidFile}'\n${tail}\n`,
  );
  chmodSync(bin, 0o755);
  let grandchild = 0;
  let client: AcpClient | null = null;
  try {
    client = new AcpClient({ binary: bin, cwd: dir });
    for (let i = 0; i < 100 && !grandchild; i++) {
      await new Promise((r) => setTimeout(r, 50));
      try {
        grandchild = Number.parseInt(readFileSync(pidFile, "utf8"), 10) || 0;
      } catch {
        // Not written yet.
      }
    }
    expect(grandchild).toBeGreaterThan(0);
    await client.close();
    await new Promise((r) => setTimeout(r, 200));
    try {
      process.kill(grandchild, 0);
      process.kill(grandchild, "SIGKILL");
      return true;
    } catch {
      return false;
    }
  } finally {
    await client?.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

describe.skipIf(process.platform === "win32")(
  "AcpClient.close on macOS",
  () => {
    it("kills the child's descendants while it still runs", async () => {
      expect(await closeAfter("wait")).toBe(false);
    }, 15_000);

    it("kills what a child that already exited left in its group", async () => {
      expect(await closeAfter("exit 0")).toBe(false);
    }, 15_000);
  },
);
