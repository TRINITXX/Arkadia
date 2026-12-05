import {
  blockedFor,
  inRotation,
  modelFamily,
  modelUsage,
  type Account,
  type BlockedUntil,
  type UsageWindow,
} from "@/lib/accounts";
import type { JsonObject } from "@/lib/chat/chatProtocol";
import { isPseudoAccount } from "@/lib/pseudoAccounts";

/**
 * A chat stopped by the account's usage limit, and where it goes next (the
 * setting « Reprise automatique à la limite », as for the terminal).
 */

export interface ChatLimitHit {
  /** Epoch seconds, as the refusal says it. */
  resetsAt?: number;
  /**
   * The limit holds one model only, the account's others stay free: the
   * « Fable limit » of 12/11/2026 (`seven_day_overage_included`), Opus's
   * or Sonnet's weekly share.
   */
  scope?: "model";
  /** That model's family, when the refusal names it; else the chat's. */
  family?: string;
}

/** Refusals that hold one model: its family, null when not named. */
const MODEL_LIMITS: Record<string, string | null> = {
  seven_day_overage_included: null,
  seven_day_opus: "opus",
  seven_day_sonnet: "sonnet",
};

/** Whether a refusal's `rateLimitType` holds one model only. */
export function isModelLimit(type: string | undefined): boolean {
  return (
    type !== undefined &&
    Object.prototype.hasOwnProperty.call(MODEL_LIMITS, type)
  );
}

/** « You've reached your Fable limit. Switch to another model… » */
const MODEL_LIMIT_TEXT = /reached your (\w+) limit/i;

function replyText(message: JsonObject): string {
  const content = (message.message as JsonObject | undefined)?.content;
  if (!Array.isArray(content)) return "";
  return content
    .map((c) => {
      const block = c as JsonObject;
      return block?.type === "text" && typeof block.text === "string"
        ? block.text
        : "";
    })
    .join(" ");
}

/**
 * The limit refusing a request of the chat's own turn, or null: a rejected
 * `rate_limit_event` (not while extra usage pays for it), or Claude's reply
 * replaced by the `rate_limit` error.
 */
export function chatLimitHit(message: JsonObject): ChatLimitHit | null {
  if (message.parent_tool_use_id) return null;
  if (message.type === "rate_limit_event") {
    const info = (message.rate_limit_info ?? {}) as JsonObject;
    if (info.status !== "rejected") return null;
    if (info.isUsingOverage === true || info.overageInUse === true) return null;
    const hit: ChatLimitHit =
      typeof info.resetsAt === "number" ? { resetsAt: info.resetsAt } : {};
    const type =
      typeof info.rateLimitType === "string" ? info.rateLimitType : "";
    if (isModelLimit(type)) {
      hit.scope = "model";
      const family = MODEL_LIMITS[type];
      if (family) hit.family = family;
    }
    return hit;
  }
  if (message.type === "assistant" && message.error === "rate_limit") {
    const named = modelFamily(MODEL_LIMIT_TEXT.exec(replyText(message))?.[1]);
    return named ? { scope: "model", family: named } : {};
  }
  return null;
}

/** At most one 5-hour window and a minute: no refusal's date holds longer. */
const WINDOW_CAP_MS = 5 * 3600_000 + 60_000;

/**
 * When a model limit lifts (ms). The refusal's own date is not trusted: on
 * 12/11/2026 the « Fable limit » said Sunday, and Fable came back at the
 * account's 5-hour reset. The earlier of the two, then, and never past one
 * 5-hour window (the reset not known); a share really used up shows in the
 * poll's figure (`modelUsage`), which keeps it out till its reset.
 */
export function modelLimitUntil(
  resetsAt: number | undefined,
  account: Account | undefined,
  now: number,
): number {
  const five = account?.usage?.fiveHour?.resetsAt;
  const times = [resetsAt, five]
    .filter((t): t is number => typeof t === "number" && t * 1000 > now)
    .map((t) => t * 1000 + 60_000);
  return Math.min(...times, now + WINDOW_CAP_MS);
}

/**
 * When any limit lifts (ms), the account's whole as one model's: its date is
 * trusted up to one 5-hour window only (`modelLimitUntil`). On 13/11/2026 a
 * `seven_day` refusal said Monday while the week stood at 29 %, and the
 * account served again the next morning: it stayed blocked till Monday. A
 * week really used up shows in the poll's figure (`fullUntil`), which keeps
 * the account out till its reset. A reset already past (clock skew) retries
 * in 5 minutes, never at once.
 */
export function limitUntil(
  resetsAt: number | undefined,
  account: Account | undefined,
  now: number,
): number {
  if (resetsAt === undefined || resetsAt * 1000 <= now) return now + 5 * 60_000;
  return modelLimitUntil(resetsAt, account, now);
}

/** The longest a saved block can be: one 5-hour window and its margins. */
export const LONGEST_BLOCK_MS = WINDOW_CAP_MS + 60_000;

/**
 * The model a chat goes on with when its own is out on every account: Opus
 * for Fable, the user's pick of 12/11/2026. Any other waits for its own.
 */
export function fallbackModel(family: string | null): string | null {
  return family === "fable" ? "opus" : null;
}

/** « Opus » for a family or alias. */
export function modelName(model: string): string {
  const family = modelFamily(model) ?? model;
  return family.charAt(0).toUpperCase() + family.slice(1);
}

export type ChatLimitPlan =
  /** `model`: started on it, the chat's own being out there. */
  { kind: "switch"; accountId: string; model?: string } | { kind: "none" };

const fullUntil = (w: UsageWindow | null | undefined): number =>
  w && w.pct >= 100 && w.resetsAt ? w.resetsAt * 1000 : 0;

/**
 * When an account is free again for a model family (ms): no limit hit
 * blocks it, no window full, that model's weekly share not used up.
 */
function freeAt(
  a: Account,
  blocked: BlockedUntil,
  family: string | null,
): number {
  return Math.max(
    blockedFor(blocked, a.id, family),
    fullUntil(a.usage?.fiveHour),
    fullUntil(a.usage?.sevenDay),
    family ? fullUntil(modelUsage(a.usage, family)) : 0,
  );
}

/**
 * No account free now: when the first other signed-in one is (ms), for its
 * model or the one it falls back on, for the chat to move then rather than
 * stay stopped (the user's report of 01/11/2026: the first account came
 * back at 07:20, the chat never moved). Null: none to wait for. An account
 * out of the rotation (`inRotation`) is not waited for.
 */
export function nextFreeAccountAt(
  accounts: readonly Account[],
  blocked: BlockedUntil,
  from: string,
  now: number,
  family: string | null = null,
): number | null {
  const fallback = fallbackModel(family);
  const times = accounts
    .filter((a) => a.loggedIn && a.id !== from && inRotation(a))
    .map((a) =>
      Math.min(
        freeAt(a, blocked, family),
        fallback ? freeAt(a, blocked, fallback) : Infinity,
      ),
    )
    .filter((t) => t > now);
  return times.length > 0 ? Math.min(...times) : null;
}

/**
 * The accounts as a chat on the credits sees them: the one it left for the
 * credits (`home`) counts in the rotation, for the chat to come back there
 * as before it left (`inRotation`).
 */
export function withHomeInRotation(
  accounts: readonly Account[],
  home: string | undefined,
): readonly Account[] {
  return home
    ? accounts.map((a) => (a.id === home ? { ...a, rotation: true } : a))
    : accounts;
}

/**
 * A chat's kept account (its input's lock, `PaneChat.keepAccount`): the
 * signed-in account it never leaves at the limit, or none (not kept, or
 * that account gone or signed out: the usual rule then).
 */
function keptAccount(
  accounts: readonly Account[],
  keep: string | null,
): Account | undefined {
  return keep ? accounts.find((a) => a.id === keep && a.loggedIn) : undefined;
}

/**
 * A kept chat's move (the user's picks of 26/11/2026): from the credits,
 * back to its account once free; its model out there alone (Fable's
 * limit), the next model there at once. Never another account.
 */
function planKept(
  kept: Account,
  blocked: BlockedUntil,
  from: string,
  now: number,
  family: string | null,
): ChatLimitPlan {
  if (kept.id !== from && freeAt(kept, blocked, family) <= now)
    return { kind: "switch", accountId: kept.id };
  const fallback = fallbackModel(family);
  if (fallback && freeAt(kept, blocked, fallback) <= now)
    return { kind: "switch", accountId: kept.id, model: fallback };
  return { kind: "none" };
}

/**
 * The user's rule for a chat: another signed-in account free right now for
 * its model, the one whose 5-hour window resets soonest (its quota comes
 * back anyway); an account with no reset known (window not started) comes
 * last, then the least used. Its model out everywhere (Fable's limit), an
 * account free for the next model (`fallbackModel`), its own first: Opus
 * there rather than a wait (the user's pick of 12/11/2026). An account out
 * of the rotation (`inRotation`) is never picked, its own chats aside (the
 * next model there). `keep`: the chat's kept account, the only one it may go
 * to (`planKept`), in the rotation or not.
 */
export function planChatLimitSwitch(
  accounts: readonly Account[],
  blocked: BlockedUntil,
  from: string,
  now: number,
  family: string | null = null,
  keep: string | null = null,
): ChatLimitPlan {
  const kept = keptAccount(accounts, keep);
  if (kept) return planKept(kept, blocked, from, now, family);
  const signedIn = accounts.filter(
    (a) => a.loggedIn && (inRotation(a) || a.id === from),
  );
  const reset = (a: Account) => {
    const at = a.usage?.fiveHour?.resetsAt;
    return at && at * 1000 > now ? at : Infinity;
  };
  const pct = (a: Account) => a.usage?.fiveHour?.pct ?? Infinity;
  const best = (list: Account[]) =>
    list.reduce((b, a) =>
      reset(a) < reset(b) || (reset(a) === reset(b) && pct(a) < pct(b)) ? a : b,
    );
  const free = signedIn.filter(
    (a) => a.id !== from && freeAt(a, blocked, family) <= now,
  );
  if (free.length > 0) return { kind: "switch", accountId: best(free).id };
  const fallback = fallbackModel(family);
  if (!fallback) return { kind: "none" };
  const other = signedIn.filter((a) => freeAt(a, blocked, fallback) <= now);
  if (other.length === 0) return { kind: "none" };
  const here = other.find((a) => a.id === from);
  return {
    kind: "switch",
    accountId: (here ?? best(other)).id,
    model: fallback,
  };
}

/** What a chat at its limit does next (`useChatLimitSwitch`'s loop). */
export type ChatLimitStep =
  | Extract<ChatLimitPlan, { kind: "switch" }>
  /**
   * No account free: it waits till `at`. `here`: its own account's reset
   * (« reprise ici »), else the first account back (« bascule »).
   * `credits`: the banner offers a pseudo-account meanwhile (the local
   * model, else the API credits).
   */
  | { kind: "wait"; at: number; here: boolean; credits: boolean }
  /** On a pseudo-account, refused, and no subscription account to go back to. */
  | { kind: "stuck" };

/**
 * The limit switch's rule, one step: a free account takes the chat now;
 * else it waits for the first account back, or for its own reset (`until`)
 * when that comes first. A chat on a pseudo-account (`from` = `api`, the
 * credits, or `local`, the local model) never waits for « its own » reset:
 * it has none, it goes back to a subscription account, and the credits are
 * not offered again. `keep`: the
 * chat's kept account, waited for whatever the others' quotas.
 */
export function chatLimitStep(
  accounts: readonly Account[],
  blocked: BlockedUntil,
  from: string,
  until: number,
  now: number,
  family: string | null = null,
  keep: string | null = null,
): ChatLimitStep {
  const plan = planChatLimitSwitch(accounts, blocked, from, now, family, keep);
  if (plan.kind === "switch") return plan;
  const kept = keptAccount(accounts, keep);
  if (kept) {
    const fallback = fallbackModel(family);
    const free = (f: string | null) => freeAt(kept, blocked, f);
    const back = Math.min(free(family), fallback ? free(fallback) : Infinity);
    // On the credits: back to its account, the credits not offered again.
    if (kept.id !== from)
      return { kind: "wait", at: back, here: false, credits: false };
    return {
      kind: "wait",
      at: Math.max(until, free(family)),
      here: true,
      credits: true,
    };
  }
  const next = nextFreeAccountAt(accounts, blocked, from, now, family);
  if (isPseudoAccount(from))
    return next === null
      ? { kind: "stuck" }
      : { kind: "wait", at: next, here: false, credits: false };
  // Its own account back: its block, and its figure, the week or the
  // model's share really used up (blocks hold one 5-hour window at most).
  const own = accounts.find((a) => a.id === from);
  const back = own ? Math.max(until, freeAt(own, blocked, family)) : until;
  if (next === null || next >= back)
    return { kind: "wait", at: back, here: true, credits: true };
  return { kind: "wait", at: next, here: false, credits: true };
}

/** Why the API refused a chat on the credits, in the banner's words. */
const CREDITS_ERRORS: Record<string, string> = {
  billing_error: "solde épuisé ou plafond atteint",
  authentication_failed: "clé API refusée",
  rate_limit: "limite de débit de l'API",
};

/**
 * A request of a chat on the credits that the API refused, or null: its
 * reply replaced by an error (`billing_error`, a bad key, a 429). A session
 * on a key gets no subscription limit (`rate_limit_event`).
 */
export function creditsFailure(message: JsonObject): string | null {
  if (message.parent_tool_use_id) return null;
  if (message.type !== "assistant" || typeof message.error !== "string")
    return null;
  return Object.prototype.hasOwnProperty.call(CREDITS_ERRORS, message.error)
    ? CREDITS_ERRORS[message.error]
    : null;
}
