// What differs between Windows and macOS for the chat server: Arkadia's data
// folder, the user's Claude Code, opening a file with its app. Each takes the
// platform, env and home as arguments (defaults: this process's) so a test
// can run any of them for the other system.

import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { posix, win32 } from "node:path";

type Env = Record<string, string | undefined>;

/** The path functions of the platform asked for, not of the host (the two are one outside tests). */
const pathsOf = (platform: NodeJS.Platform) =>
  platform === "win32" ? win32 : posix;

/**
 * Arkadia's data folder, the one the Rust side keeps its files in
 * (`dirs::data_local_dir()/Arkadia`): `%LOCALAPPDATA%\Arkadia` on Windows,
 * `~/Library/Application Support/Arkadia` on macOS. Null on Windows without
 * `LOCALAPPDATA` (callers go without, or fall back to the temp folder).
 */
export function arkadiaDataDir(
  env: Env = process.env,
  platform: NodeJS.Platform = process.platform,
  home: string = homedir(),
): string | null {
  const { join } = pathsOf(platform);
  if (platform === "win32")
    return env.LOCALAPPDATA ? join(env.LOCALAPPDATA, "Arkadia") : null;
  if (platform === "darwin")
    return join(home, "Library", "Application Support", "Arkadia");
  return join(env.XDG_DATA_HOME || join(home, ".local", "share"), "Arkadia");
}

/** `arkadiaDataDir`, or an `Arkadia` folder in the temp folder when Windows has no `LOCALAPPDATA`. */
export function arkadiaDataDirOrTemp(
  env: Env = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  return (
    arkadiaDataDir(env, platform) ??
    pathsOf(platform).join(env.TEMP ?? ".", "Arkadia")
  );
}

/**
 * The user's Claude Code, so the chat runs the same version as the terminal
 * (undefined: the SDK runs its own bundled one). On macOS the PATH of an app
 * started from the Finder is minimal, so the usual places come after it
 * (`~/.local/bin`, Homebrew's two prefixes). Always an absolute path.
 */
export function claudeExecutable(
  env: Env = process.env,
  platform: NodeJS.Platform = process.platform,
  home: string = homedir(),
  exists: (path: string) => boolean = existsSync,
): string | undefined {
  const { join, resolve } = pathsOf(platform);
  if (platform === "win32") {
    const local = join(home, ".local", "bin", "claude.exe");
    if (exists(local)) return local;
    for (const dir of (env.PATH ?? "").split(";")) {
      const exe = join(dir, "claude.exe");
      if (dir && exists(exe)) return exe;
    }
    return undefined;
  }
  const dirs = [
    ...(env.PATH ?? "").split(":").filter(Boolean),
    join(home, ".local", "bin"),
    "/opt/homebrew/bin",
    "/usr/local/bin",
  ];
  for (const dir of dirs) {
    const exe = resolve(dir, "claude");
    if (exists(exe)) return exe;
  }
  return undefined;
}

/** Opens a file with the system's app for it (the browser, for a visual's page). Never waited on. */
export function openWithSystem(
  file: string,
  platform: NodeJS.Platform = process.platform,
): void {
  if (platform === "darwin") {
    execFile("open", [file], () => {});
    return;
  }
  // Explorer exits 1 even when it opened the file: its code says nothing.
  execFile("explorer.exe", [file], { windowsHide: true }, () => {});
}
