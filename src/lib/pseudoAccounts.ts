/**
 * The pseudo-accounts: a chat on one runs on no subscription, so it has no
 * quota, no usage to report and nothing to keep at the limit. The API
 * credits (`api`, `creditsAccount.ts`) and the local model (`local`,
 * `src-tauri/src/local_model.rs`). Every page-side case asks here, never
 * `=== "api"`. No import of Tauri: the iPhone app reaches `accounts.ts`,
 * which marks them (`phoneBundle.test`).
 */

import { CREDITS_ACCOUNT_ID } from "@/lib/creditsAccount";
import type { PermissionMode } from "@/lib/chat/chatProtocol";

/** The pseudo-account of a chat on the local model (`local_model::ACCOUNT`). */
export const LOCAL_ACCOUNT_ID = "local";
/** Its colour, apart from the accounts', the credits' and the agent states' (`local_model::COLOR`). */
export const LOCAL_COLOR = "#a3e635";
/** The ink on its colour (« LOCAL », « gratuit »). */
export const LOCAL_INK = "#1a2e05";
/** Its mark's name until Rust gives its own (« Local (Flash-Next) »). */
export const LOCAL_LABEL = "Local";

/** The pseudo-account of a chat on Google Antigravity (`antigravity::ACCOUNT`). */
export const ANTIGRAVITY_ACCOUNT_ID = "antigravity";
/** Distinct from subscription palette, credits (`#34d399`) and local (`#a3e635`). */
export const ANTIGRAVITY_COLOR = "#38bdf8";
/** The ink on its colour (« AGY », « ACP »). */
export const ANTIGRAVITY_INK = "#082f49";
/** Its mark's name until Rust gives its own. */
export const ANTIGRAVITY_LABEL = "Antigravity";
/** The four modes supported by `agy acp` (no `bypassPermissions`). */
export const ANTIGRAVITY_MODES: PermissionMode[] = [
  "default",
  "acceptEdits",
  "plan",
  "auto",
];

/**
 * The model it serves, as `local-model.json` names it (`model`): short in a
 * chat, in full on the « Comptes » card.
 */
export const LOCAL_MODEL = {
  id: "qwen3.8-flash-next-iq3_s",
  name: "Flash-Next",
  fullName: "Qwen3.8 Flash-Next",
} as const;

export type PseudoAccountKind = "credits" | "local" | "antigravity";

/** Which pseudo-account a pane's account is, or null for a subscription. */
export function pseudoAccountKind(
  accountId: string | null | undefined,
): PseudoAccountKind | null {
  if (accountId === CREDITS_ACCOUNT_ID) return "credits";
  if (accountId === LOCAL_ACCOUNT_ID) return "local";
  if (accountId === ANTIGRAVITY_ACCOUNT_ID) return "antigravity";
  return null;
}

/** A pane's account is no subscription: no quota, no usage, no lock. */
export function isPseudoAccount(accountId: string | null | undefined): boolean {
  return pseudoAccountKind(accountId) !== null;
}

/** Whether a pane runs Google Antigravity (`agy acp`), not Claude Code. */
export function isAntigravityAccount(
  accountId: string | null | undefined,
): boolean {
  return pseudoAccountKind(accountId) === "antigravity";
}

/** Whether a session runs the local model (a `[1m]` suffix aside). */
export function isLocalModel(model: string | null | undefined): boolean {
  return model?.replace(/\[.*\]$/, "") === LOCAL_MODEL.id;
}
