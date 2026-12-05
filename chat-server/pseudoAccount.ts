/**
 * A chat server on a pseudo-account, never a subscription: the API credits
 * (`src-tauri/src/credits.rs`, account `api`), whose key Rust put in this
 * process's env and Claude Code takes over the claude.ai sign-in, or the
 * local model (`src-tauri/src/local_model.rs`, account `local`), whose
 * server on this PC Rust named there with its model. Pure, so the page's
 * tests check it.
 */

import { atRest, type SleepFacts } from "./sleep.ts";

/** The account key Rust starts the credits' server with (`ARKADIA_CHAT_ACCOUNT`). */
export const CREDITS_ACCOUNT = "api";

/** The local model's, likewise. */
export const LOCAL_ACCOUNT = "local";

/** Always this model on the credits, whatever the pane asked: never Fable. */
export const CREDITS_MODEL = "claude-opus-5-5";

/** What a pseudo-account holds its sessions to. */
export interface PseudoAccount {
  kind: "credits" | "local";
  /** The one model its sessions run, or null if Rust named none. */
  model: string | null;
}

/**
 * The pseudo-account this server runs for, or null on a subscription. The
 * local model's id is the one Rust gave Claude Code (`ANTHROPIC_MODEL`).
 */
export function pseudoAccount(
  account: string | null,
  env: Readonly<Record<string, string | undefined>>,
): PseudoAccount | null {
  if (account === CREDITS_ACCOUNT) return { kind: "credits", model: CREDITS_MODEL };
  if (account === LOCAL_ACCOUNT) return { kind: "local", model: env.ANTHROPIC_MODEL || null };
  return null;
}

/** The model a session runs: the pseudo-account's, else the one asked. */
export function sessionModel(
  pseudo: PseudoAccount | null,
  model: string | undefined,
): string | undefined {
  return pseudo?.model ?? model;
}

/**
 * The model a pseudo-account's session goes back to, or null: one it
 * reports (its init, a context read) other than its own, `/model fable`
 * typed in the chat. Never on a subscription.
 */
export function strayModel(
  pseudo: PseudoAccount | null,
  reported: string | undefined,
): string | null {
  if (!pseudo?.model || !reported) return null;
  // `claude-opus-5-5[1m]` is Opus 5.5 too.
  return reported.startsWith(pseudo.model) ? null : pseudo.model;
}

/**
 * Claude Code's extra flags. Claude in Chrome (`--chrome`) only on a
 * subscription: a key turns it off anyway (checked 13/11/2026), and the
 * local model goes without it too.
 */
export function sessionArgs(pseudo: PseudoAccount | null): Record<string, string | null> {
  return {
    "replay-user-messages": null,
    ...(pseudo ? {} : { chrome: null }),
    "thinking-display": "summarized",
  };
}

/**
 * What Rust gives the local model's Claude Code (`local_model::claude_env`):
 * the server on this PC, its token, its model for every role, its sizes.
 */
function localModelVar(name: string): boolean {
  return (
    name === "ANTHROPIC_BASE_URL" ||
    name === "ANTHROPIC_AUTH_TOKEN" ||
    (name.startsWith("ANTHROPIC_") && name.includes("MODEL")) ||
    name === "CLAUDE_CODE_SUBAGENT_MODEL" ||
    name.startsWith("CLAUDE_CODE_MAX_")
  );
}

/**
 * A `!` command's env: the user's own shell, a `claude` typed there on the
 * subscription. Never the credits' key, and never the local model's server
 * and model, which Rust put in the local chat server's env.
 */
export function bangEnv(pseudo: PseudoAccount | null, env: Record<string, string>): Record<string, string> {
  const { ANTHROPIC_API_KEY: _key, ...rest } = env;
  if (pseudo?.kind !== "local") return rest;
  return Object.fromEntries(Object.entries(rest).filter(([name]) => !localModelVar(name)));
}

/** What one chat of the local model's server tells of its use (`modelBusy`). */
export interface ModelUse {
  /** Its rest facts, a request on its way counting as a turn, sign-ins aside from `requests`. */
  facts: SleepFacts;
  /** Since its Claude Code last said something, or the user did something in it (ms). */
  quietMs: number;
}

/** A turn that waits on the user and says nothing this long lets the model go. */
export const WAITING_QUIET_MS = 60_000;

/**
 * Whether one of the local model's chats is at work: Rust stops the model
 * only after `idleMinutes` with none (`local_model.rs`). A turn (one Claude
 * Code opened by itself included: a wakeup, a task's end, another session's
 * message), a background task, a message not yet taken, a `!` command, a
 * wakeup scheduled. A turn that only waits on the user (a permission, a
 * question, an MCP request) no longer counts once silent: the answer starts
 * the model again.
 */
export function modelBusy(chats: readonly ModelUse[]): boolean {
  return chats.some(({ facts, quietMs }) => {
    if (atRest({ ...facts, requests: 0 })) return false;
    const waitsOnUser =
      facts.requests > 0 &&
      facts.tasks === 0 &&
      facts.queued === 0 &&
      facts.bangs === 0 &&
      facts.crons === 0;
    return !waitsOnUser || quietMs < WAITING_QUIET_MS;
  });
}

/** The local chat server's word on its chats, read by Rust alone (`local_model::busy_report`). */
export function busyLine(busy: boolean): string {
  return JSON.stringify({ type: "model_busy", busy });
}
