// What the welcome's list of the folder's sessions reads in a transcript
// beyond what `listSessions` gives: who started it, and its first prompt
// in full (the SDK's `firstPrompt` stops at 200 characters).

import { createReadStream } from "node:fs";
import { open } from "node:fs/promises";
import { createInterface } from "node:readline";

/**
 * Claude Code's entry point of a run without a screen (`claude -p`): the
 * automations' (Windows scheduled tasks). The chat's own sessions, a
 * reminder's included, are `sdk-ts`; the terminal's `cli` (checked on the
 * transcripts of 06/12/2026).
 */
const HEADLESS = "sdk-cli";
/** A transcript's start names its entry point in its first prompt's line. */
const PROBE_BYTES = 16 * 1024;
/** The first prompt is among a transcript's first lines, never past these. */
const PROMPT_LINES = 400;

/** The first and the last entry point a piece of transcript names. */
export function entrypoints(text: string): { first?: string; last?: string } {
  const all = [...text.matchAll(/"entrypoint":"([^"]+)"/g)].map((m) => m[1]);
  return { first: all[0], last: all.at(-1) };
}

/**
 * Started by an automation (`claude -p`) and never resumed since in a chat
 * or a terminal: its end names no other entry point.
 */
export function headless(head: string, tail: string): boolean {
  const start = entrypoints(head).first;
  if (start !== HEADLESS) return false;
  return (entrypoints(tail).last ?? start) === HEADLESS;
}

/** The same, read from the transcript's start and end: false when unreadable. */
export async function ranHeadless(file: string): Promise<boolean> {
  let handle;
  try {
    handle = await open(file, "r");
    const { size } = await handle.stat();
    const read = async (at: number) => {
      const buffer = Buffer.alloc(Math.min(PROBE_BYTES, size - at));
      await handle!.read(buffer, 0, buffer.length, at);
      return buffer.toString("utf8");
    };
    const head = await read(0);
    if (entrypoints(head).first !== HEADLESS) return false;
    return headless(head, size > PROBE_BYTES ? await read(size - PROBE_BYTES) : head);
  } catch {
    return false;
  } finally {
    await handle?.close();
  }
}

/**
 * A transcript line the user wrote: not Claude Code's own (`isMeta`, a
 * compaction's summary), nor another session's or a task's (`origin`).
 */
export function typedEntry(line: string): { message: unknown } | null {
  if (!line.includes('"type":"user"')) return null;
  let entry: {
    type?: unknown;
    isMeta?: unknown;
    isCompactSummary?: unknown;
    origin?: { kind?: unknown };
    message?: unknown;
  };
  try {
    entry = JSON.parse(line);
  } catch {
    return null;
  }
  if (entry.type !== "user" || entry.isMeta === true || entry.isCompactSummary === true) return null;
  const kind = entry.origin?.kind;
  if (kind !== undefined && kind !== "human") return null;
  return { message: entry.message };
}

/**
 * The first message the user wrote in a session, whole, as `textOf` reads it
 * (out of its tags, without an image's label); null when none is found.
 * Streamed: a screenshot makes its line weigh megabytes.
 */
export async function firstPrompt(
  file: string,
  textOf: (message: unknown) => string | null,
): Promise<string | null> {
  const stream = createReadStream(file, { encoding: "utf8" });
  const lines = createInterface({ input: stream, crlfDelay: Infinity });
  let seen = 0;
  try {
    for await (const line of lines) {
      if (++seen > PROMPT_LINES) break;
      const entry = typedEntry(line);
      const text = entry && textOf(entry.message);
      if (text) return text;
    }
    return null;
  } finally {
    lines.close();
    stream.destroy();
  }
}

/**
 * The list sent, newest first: the user's own sessions up to `limit`, and
 * an automation's only among the `limit` latest (what /resume always showed).
 */
export function keptSessions<T extends { auto?: boolean }>(sessions: T[], limit: number): T[] {
  let own = 0;
  return sessions.filter((s, i) => (s.auto ? i < limit : ++own <= limit));
}
