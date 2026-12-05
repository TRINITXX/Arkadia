/**
 * The pseudo-accounts: a chat on one runs on no subscription, so it has no
 * quota, no usage to report and nothing to keep at the limit. The API
 * credits (`api`, `creditsAccount.ts`) and the local model (`local`,
 * `src-tauri/src/local_model.rs`). Every page-side case asks here, never
 * `=== "api"`. No import of Tauri: the iPhone app reaches `accounts.ts`,
 * which marks them (`phoneBundle.test`).
 */

import { CREDITS_ACCOUNT_ID } from "@/lib/creditsAccount";

/** The pseudo-account of a chat on the local model (`local_model::ACCOUNT`). */
export const LOCAL_ACCOUNT_ID = "local";
/** Its colour, apart from the accounts', the credits' and the agent states' (`local_model::COLOR`). */
export const LOCAL_COLOR = "#a3e635";
/** The ink on its colour (« LOCAL », « gratuit »). */
export const LOCAL_INK = "#1a2e05";
/** Its mark's name until Rust gives its own (« Local (Flash-Next) »). */
export const LOCAL_LABEL = "Local";

/**
 * The model it serves, as `local-model.json` names it (`model`): short in a
 * chat, in full on the « Comptes » card.
 */
export const LOCAL_MODEL = {
  id: "qwen3.8-flash-next-iq3_s",
  name: "Flash-Next",
  fullName: "Qwen3.8 Flash-Next",
} as const;

export type PseudoAccountKind = "credits" | "local";

/** Which pseudo-account a pane's account is, or null for a subscription. */
export function pseudoAccountKind(
  accountId: string | null | undefined,
): PseudoAccountKind | null {
  if (accountId === CREDITS_ACCOUNT_ID) return "credits";
  if (accountId === LOCAL_ACCOUNT_ID) return "local";
  return null;
}

/** A pane's account is no subscription: no quota, no usage, no lock. */
export function isPseudoAccount(accountId: string | null | undefined): boolean {
  return pseudoAccountKind(accountId) !== null;
}

/** Whether a session runs the local model (a `[1m]` suffix aside). */
export function isLocalModel(model: string | null | undefined): boolean {
  return model?.replace(/\[.*\]$/, "") === LOCAL_MODEL.id;
}
