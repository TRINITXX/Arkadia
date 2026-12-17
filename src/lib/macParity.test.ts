/**
 * pc1 and the Mac run the same Arkadia: a feature added on one must work on
 * the other. Code that only Windows runs is where a feature quietly goes
 * missing on the Mac, so every file holding some is listed in
 * `docs/mac-parity.json` with how many markers it has and what the Mac does
 * instead. A new marker fails here until its change gives the Mac the same
 * feature (and the note says where) or records why it stays pc1-only.
 *
 * Refresh the counts after such a change:
 *   UPDATE_MAC_PARITY=1 npx vitest run src/lib/macParity.test.ts
 * New files come in with the note "TODO", which still fails: write it.
 */

import { readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = path.resolve(__dirname, "../..");
const BASELINE = path.join(ROOT, "docs/mac-parity.json");

interface Scan {
  dirs: string[];
  ext: RegExp;
  markers: RegExp[];
}

/** Windows-only code: a cfg gate, a Windows tool or folder, a page check. */
const SCANS: Scan[] = [
  {
    dirs: ["src-tauri/src", "crates"],
    ext: /\.rs$/,
    markers: [
      /cfg\((?:(?:all|any)\()?(?:windows|target_os = "windows")\b/,
      /cfg\(not\(target_os = "macos"\)\)/,
      /cfg\(not\(unix\)\)/,
      /"(?:powershell|pwsh|taskkill|explorer|schtasks)(?:\.exe)?"|"cmd\.exe"/,
      /\b(?:LOCAL)?APPDATA\b/,
      /\bwindows::Win32\b/,
    ],
  },
  {
    dirs: ["chat-server"],
    ext: /\.ts$/,
    markers: [
      /process\.platform === "win32"/,
      /process\.platform !== "darwin"/,
      /"(?:powershell|pwsh|taskkill|explorer)(?:\.exe)?"|"cmd\.exe"/,
      /\b(?:LOCAL)?APPDATA\b/,
    ],
  },
  {
    dirs: ["src"],
    ext: /\.tsx?$/,
    markers: [/!isMacOS\b/, /\bisWindows\b/],
  },
];

const SKIP_DIR = /^(?:node_modules|target|dist|\.git)$/;

function files(dir: string, ext: RegExp): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) {
      if (!SKIP_DIR.test(name)) out.push(...files(full, ext));
    } else if (ext.test(name) && !/\.test\.tsx?$/.test(name)) {
      out.push(full);
    }
  }
  return out;
}

/** Lines that are comments only: a marker named in prose is no code. */
const COMMENT = /^\s*(?:\/\/|\/?\*)/;

/** Markers per file, by its path from the repo root. */
function scanRepo(): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const scan of SCANS) {
    for (const dir of scan.dirs) {
      for (const file of files(path.join(ROOT, dir), scan.ext)) {
        let n = 0;
        for (const line of readFileSync(file, "utf8").split("\n")) {
          if (COMMENT.test(line)) continue;
          n += scan.markers.filter((m) => m.test(line)).length;
        }
        if (n > 0)
          counts[path.relative(ROOT, file).split(path.sep).join("/")] = n;
      }
    }
  }
  return counts;
}

interface Entry {
  count: number;
  /** What the Mac does instead, or why this stays pc1-only. */
  mac: string;
}

function readBaseline(): Record<string, Entry> {
  try {
    return JSON.parse(readFileSync(BASELINE, "utf8")) as Record<string, Entry>;
  } catch {
    return {};
  }
}

describe("Mac parity", () => {
  const actual = scanRepo();
  const baseline = readBaseline();

  if (process.env.UPDATE_MAC_PARITY) {
    const next: Record<string, Entry> = {};
    for (const file of Object.keys(actual).sort())
      next[file] = {
        count: actual[file],
        mac: baseline[file]?.mac ?? "TODO",
      };
    writeFileSync(BASELINE, `${JSON.stringify(next, null, 2)}\n`);
  }

  it("lists every file with Windows-only code, with what the Mac does", () => {
    const problems: string[] = [];
    for (const [file, count] of Object.entries(actual)) {
      const entry = baseline[file];
      if (!entry) {
        problems.push(
          `${file}: new Windows-only code. Give the Mac the same feature in this change, or record why it stays pc1-only.`,
        );
      } else if (count > entry.count) {
        problems.push(
          `${file}: ${count - entry.count} more Windows-only marker(s). Give the Mac the same feature in this change, or record why it stays pc1-only.`,
        );
      } else if (count < entry.count) {
        problems.push(`${file}: fewer markers than listed, lower its count.`);
      }
      if (entry && (!entry.mac.trim() || entry.mac.trim() === "TODO"))
        problems.push(`${file}: say what the Mac does instead.`);
    }
    for (const file of Object.keys(baseline))
      if (!(file in actual))
        problems.push(`${file}: no Windows-only code left, remove its entry.`);
    expect(
      problems,
      `docs/mac-parity.json (refresh: UPDATE_MAC_PARITY=1)`,
    ).toEqual([]);
  });
});
