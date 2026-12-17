/**
 * Claude accounts as the Rust side reports them (`accounts_state`), plus the
 * pure helpers the sidepanel, the tab bar and the toolbar share.
 *
 * Panes carry an `accountId`; a pane without one runs on the main account.
 */

import type { PaneState, Tab } from "@/types";
import { stateFromTitle } from "@/lib/agentState";
import { isMacOS } from "@/lib/platform";
import { CREDITS_COLOR, CREDITS_LABEL } from "@/lib/creditsAccount";
import {
  ANTIGRAVITY_COLOR,
  ANTIGRAVITY_LABEL,
  isAntigravityAccount,
  isPseudoAccount,
  LOCAL_COLOR,
  LOCAL_LABEL,
  pseudoAccountKind,
} from "@/lib/pseudoAccounts";

export const MAIN_ACCOUNT_ID = "main";

/** Same order as the Rust palette. No green/amber (agent states), no red. */
export const ACCOUNT_COLORS = [
  "#a78bfa",
  "#f472b6",
  "#22d3ee",
  "#818cf8",
  "#d4d4d8",
  "#e879f9",
] as const;

export interface UsageWindow {
  pct: number;
  /** Unix seconds; absent once the window has reset. */
  resetsAt?: number | null;
}

/** The week's share one model may use (Fable), as the last poll read it. */
export interface ModelUsage extends UsageWindow {
  /** As the endpoint names it: `Fable`. */
  model: string;
}

export interface AccountUsage {
  fiveHour?: UsageWindow | null;
  sevenDay?: UsageWindow | null;
  /** Per-model weekly shares (the poll's alone, every 30 min). */
  models?: ModelUsage[];
  /** Unix milliseconds. */
  updatedAt: number;
  source: string;
}

export interface Account {
  id: string;
  label: string;
  customLabel: boolean;
  color: string;
  /**
   * Whether the limit switch may move a chat or a terminal onto it (the
   * user's toggle of 28/11/2026). Off, it is only left, never picked.
   */
  rotation: boolean;
  email: string | null;
  plan: string | null;
  loggedIn: boolean;
  usage: AccountUsage | null;
  /** No fresh figure: the UI greys the gauges. */
  stale: boolean;
}

/**
 * The local model's pseudo-account (`LocalAccountView`): offered beside the
 * accounts, never among them, so the rotation, the usage and the limit
 * switch never see it.
 */
export interface LocalAccount {
  id: string;
  /** « Local (Flash-Next) ». */
  label: string;
  color: string;
}

/** Antigravity's pseudo-account (`AntigravityAccountView`), beside accounts. */
export interface AntigravityAccount {
  id: string;
  label: string;
  color: string;
}

export interface AccountsState {
  /** Its id when new tabs open on a pseudo-account (`local` or `antigravity`). */
  current: string;
  max: number;
  accounts: Account[];
  /** Null while the local mode can't run; absent from an older backend. */
  local?: LocalAccount | null;
  /** Null while the `agy` CLI is absent; absent from an older backend. */
  antigravity?: AntigravityAccount | null;
}

export interface AccountMark {
  color: string;
  label: string;
}

export function paneAccountId(accountId: string | undefined): string {
  return accountId ?? MAIN_ACCOUNT_ID;
}

/**
 * A pane's account where only a subscription serves: a split, the terminal a
 * chat turns back into, claude.ai's sign-in for artifacts, a Chrome profile,
 * a terminal's quota. A chat on a pseudo-account (the API credits, the local
 * model) counts as the main account's there (its shell runs on it).
 * Undefined: the main account, as panes hold it.
 */
export function subscriptionAccount(
  accountId: string | undefined,
): string | undefined {
  return isPseudoAccount(accountId) ? undefined : accountId;
}

/**
 * The account a pane runs on, as panes hold it: a chat's own, a terminal's
 * subscription (a pseudo-account serves chats only: Rust's `prepare_launch`
 * runs a terminal on it on the main account). A terminal restored with
 * `local` reopens on main.
 */
export function paneRunAccount(
  accountId: string | undefined,
  chat: boolean,
): string | undefined {
  return chat ? accountId : subscriptionAccount(accountId);
}

/**
 * The accounts of a new tab, `current` being the one picked for new tabs:
 * its terminal on a subscription (the main account under the local model,
 * whose mode is for chats only), a chat started on the tab on `current`.
 */
export function newTabAccounts(current: string): {
  terminal: string;
  chat: string;
} {
  return {
    terminal: paneAccountId(subscriptionAccount(current)),
    chat: current,
  };
}

/**
 * The account of a pane turned into a chat, as panes hold it: `chosen` (an
 * account's id) for a new tab's chat (`newTabAccounts`), the local model
 * maybe; without it, the one its terminal ran on, so a session it resumes
 * stays on its account.
 */
export function startedChatAccount(
  paneAccount: string | undefined,
  chosen?: string,
): string | undefined {
  if (chosen === undefined) return paneRunAccount(paneAccount, false);
  return chosen === MAIN_ACCOUNT_ID ? undefined : chosen;
}

/**
 * The account a Claude Code chat starts on: never Antigravity, which runs
 * `agy` and would send a Claude session id to its `session/load`. With new
 * tabs on Antigravity, a toolbar Claude command (ccd, ccdr, `claude
 * --resume`), a reminder and « Reprendre » start on the main account.
 */
export function claudeChatAccount(
  accountId: string | undefined,
): string | undefined {
  return isAntigravityAccount(accountId) ? MAIN_ACCOUNT_ID : accountId;
}

/** The local model's pseudo-account while new tabs open on it. */
export function currentLocal(state: AccountsState): LocalAccount | null {
  return state.local && state.current === state.local.id ? state.local : null;
}

/** Antigravity's pseudo-account while new tabs open on it. */
export function currentAntigravity(
  state: AccountsState,
): AntigravityAccount | null {
  return state.antigravity && state.current === state.antigravity.id
    ? state.antigravity
    : null;
}

/** A pseudo-account's mark: credits « C », local « L », Antigravity « A ». */
function pseudoAccountMark(
  accountId: string,
  state: AccountsState,
): AccountMark | null {
  switch (pseudoAccountKind(accountId)) {
    case "credits":
      return { color: CREDITS_COLOR, label: CREDITS_LABEL };
    case "local":
      return {
        color: state.local?.color ?? LOCAL_COLOR,
        label: state.local?.label ?? LOCAL_LABEL,
      };
    case "antigravity":
      return {
        color: state.antigravity?.color ?? ANTIGRAVITY_COLOR,
        label: state.antigravity?.label ?? ANTIGRAVITY_LABEL,
      };
    default:
      return null;
  }
}

/**
 * Account mark of each tab (its focused pane's account). One account needs
 * no marking: only a chat on a pseudo-account is marked then.
 */
export function tabAccountMarks(
  tabs: Tab[],
  state: AccountsState | null,
): Record<string, AccountMark> {
  if (!state) return {};
  const several = state.accounts.length >= 2;
  const byId = new Map(state.accounts.map((a) => [a.id, a]));
  const marks: Record<string, AccountMark> = {};
  for (const tab of tabs) {
    const pane = tab.panes[tab.activePaneId];
    const id = paneAccountId(paneRunAccount(pane?.accountId, !!pane?.chat));
    const pseudo = pseudoAccountMark(id, state);
    if (pseudo) {
      marks[tab.id] = pseudo;
      continue;
    }
    if (!several) continue;
    const account = byId.get(id) ?? byId.get(MAIN_ACCOUNT_ID);
    if (account) marks[tab.id] = { color: account.color, label: account.label };
  }
  return marks;
}

/**
 * Whether "switch account" may move `pane`: a Claude chat pane, or a terminal
 * running Claude right now (a status glyph in its title). Antigravity chats
 * never: their sessions are incompatible with Claude Code accounts.
 */
function switchesAccount(pane: PaneState): boolean {
  return pane.chat
    ? !isAntigravityAccount(pane.accountId)
    : stateFromTitle(pane.title) !== null;
}

/**
 * Panes of a tab that "switch account" relaunches: those running Claude right
 * now (a status glyph in their title, or a chat) on another account than
 * `accountId`. Plain shells keep their account.
 */
export function claudePanesToSwitch(tab: Tab, accountId: string): string[] {
  return Object.values(tab.panes)
    .filter(
      (p) => switchesAccount(p) && paneAccountId(p.accountId) !== accountId,
    )
    .map((p) => p.id);
}

/**
 * The owner's refusal of the other machine's "switch account" on `tab`
 * (`tabAccount`): a tab without a Claude pane has nothing to move. Null when
 * it has one, already on `accountId` included (nothing to do, as a local
 * switch).
 */
export function tabAccountRefusal(tab: Tab): string | null {
  return Object.values(tab.panes).some(switchesAccount)
    ? null
    : "aucune conversation Claude dans cet onglet";
}

/** The tab menu on a tab of the other machine (`TabContextMenu`). */
export interface RemoteTabAccountMenu {
  /** Its panes the switch would move: something to switch when not empty. */
  paneIds: string[];
  /** The account shown ticked: a chat's, null when only terminals run
   *  Claude (the snapshot gives a terminal a colour and a label, no id). */
  currentAccountId: string | null;
}

/**
 * What the tab menu shows for a tab of the other machine. Its titles carry
 * no glyph (`plainTitle`): a terminal counts by the snapshot's
 * `claudePaneIds`, a chat always, Antigravity's never. The tick follows its
 * active pane when it is such a chat, else its first one.
 */
export function remoteTabAccountMenu(
  tab: Tab,
  claudePaneIds: ReadonlySet<string>,
): RemoteTabAccountMenu {
  const panes = Object.values(tab.panes).filter((p) =>
    p.chat ? !isAntigravityAccount(p.accountId) : claudePaneIds.has(p.id),
  );
  const chat =
    panes.find((p) => p.chat && p.id === tab.activePaneId) ??
    panes.find((p) => p.chat);
  return {
    paneIds: panes.map((p) => p.id),
    currentAccountId: chat ? paneAccountId(chat.accountId) : null,
  };
}

/**
 * Unix ms until which each account is known to be at its usage limit. A key
 * `<account>:<family>` (`modelBlockKey`) holds one model only: the « Fable
 * limit » of 12/11/2026 left Opus free on that account.
 */
export type BlockedUntil = Record<string, number>;

/** `1e37cada:fable`: a limit on one model family of an account. */
export function modelBlockKey(accountId: string, family: string): string {
  return `${accountId}:${family}`;
}

/** The model family of an id or alias (`claude-fable-5-2` → `fable`). */
export function modelFamily(model: string | null | undefined): string | null {
  const m = /(fable|opus|sonnet|haiku)/i.exec(model ?? "");
  return m ? m[1].toLowerCase() : null;
}

/** An account's weekly share for one model family, if the poll read one. */
export function modelUsage(
  usage: AccountUsage | null | undefined,
  family: string,
): ModelUsage | null {
  return usage?.models?.find((m) => modelFamily(m.model) === family) ?? null;
}

/**
 * Until when (ms) a limit hit keeps an account from a model family: its
 * whole-account block or that model's. A model not known (`null`): any of
 * its model blocks counts, the safe side.
 */
export function blockedFor(
  blocked: BlockedUntil,
  accountId: string,
  family: string | null,
): number {
  let until = blocked[accountId] ?? 0;
  const prefix = `${accountId}:`;
  for (const [key, at] of Object.entries(blocked)) {
    if (!key.startsWith(prefix)) continue;
    if (family === null || key === prefix + family) until = Math.max(until, at);
  }
  return until;
}

/**
 * Per account, its blocks of every model folded in: the terminal knows no
 * model, so a model's limit keeps its Claude off that account as before.
 */
export function accountBlocks(blocked: BlockedUntil): BlockedUntil {
  const out: BlockedUntil = {};
  for (const [key, at] of Object.entries(blocked)) {
    const id = key.split(":")[0];
    out[id] = Math.max(out[id] ?? 0, at);
  }
  return out;
}

/**
 * Whether the limit switch may pick an account (its « Rotation automatique »
 * toggle). Only `false` keeps it out: a state without the field, from an
 * older backend, leaves every account in.
 */
export function inRotation(account: Account): boolean {
  return account.rotation !== false;
}

/**
 * Whether the automatic switch on a usage limit runs here: its setting, on
 * pc1 only. The Mac never moves a session to another account by itself
 * (Alexis's choice of 15/12/2026): its accounts are chosen by hand.
 */
export function autoSwitchRuns(
  setting: boolean,
  mac: boolean = isMacOS,
): boolean {
  return setting && !mac;
}

export type AutoSwitchPlan =
  | { kind: "switch"; accountId: string }
  /** Every account is blocked: resume on `accountId` at `at` (Unix ms). */
  | { kind: "wait"; accountId: string; at: number }
  | { kind: "none" };

/**
 * Where a Claude paused on a usage limit goes next: the signed-in account with
 * the most 5-hour headroom (the weekly window does not rank). An account is
 * out while a limit hit blocks it, or while either usage figure reads 100 %
 * before its reset. A missing figure ranks last, not out. With every account
 * out, wait for the earliest one to reset. An account out of the rotation
 * (`inRotation`) is never picked, but its own Claude may resume on it.
 */
export function planAutoSwitch(
  accounts: Account[],
  blocked: BlockedUntil,
  now: number,
  from: string,
): AutoSwitchPlan {
  const fullUntil = (w: UsageWindow | null | undefined): number =>
    w && w.pct >= 100 && w.resetsAt ? w.resetsAt * 1000 : 0;
  const freeAt = (a: Account): number =>
    Math.max(
      blocked[a.id] ?? 0,
      fullUntil(a.usage?.fiveHour),
      fullUntil(a.usage?.sevenDay),
    );
  const signedIn = accounts.filter(
    (a) => a.loggedIn && (inRotation(a) || a.id === from),
  );
  const free = signedIn.filter((a) => freeAt(a) <= now);
  if (free.length > 0) {
    const pct = (a: Account) => a.usage?.fiveHour?.pct ?? Infinity;
    const best = free.reduce((b, a) => (pct(a) < pct(b) ? a : b));
    return { kind: "switch", accountId: best.id };
  }
  if (signedIn.length === 0) return { kind: "none" };
  const first = signedIn.reduce((b, a) => (freeAt(a) < freeAt(b) ? a : b));
  return { kind: "wait", accountId: first.id, at: freeAt(first) };
}

/** "62 %" style figure, "--" when unknown. */
export function formatPct(window: UsageWindow | null | undefined): string {
  if (!window) return "--";
  return `${Math.round(window.pct)} %`;
}

/** Reset time for a tooltip: "17:20" today, "ven. 16:00" otherwise. */
export function formatReset(
  resetsAt: number | null | undefined,
  now: Date = new Date(),
): string | null {
  if (!resetsAt) return null;
  const d = new Date(resetsAt * 1000);
  const time = d.toLocaleTimeString("fr-FR", {
    hour: "2-digit",
    minute: "2-digit",
  });
  if (d.toDateString() === now.toDateString()) return time;
  const day = d.toLocaleDateString("fr-FR", { weekday: "short" });
  return `${day} ${time}`;
}

/** Time left before a reset as "1:30" (h:mm), null once past or unknown. */
export function formatCountdown(
  resetsAt: number | null | undefined,
  nowMs: number = Date.now(),
): string | null {
  if (!resetsAt) return null;
  // Rounded up: "0:00" would read as reset already.
  const min = Math.ceil((resetsAt * 1000 - nowMs) / 60000);
  if (min <= 0) return null;
  return `${Math.floor(min / 60)}:${String(min % 60).padStart(2, "0")}`;
}

/** Time left before a reset in words: « dans 2 h 15 », « dans 45 min ». */
export function formatIn(
  resetsAt: number | null | undefined,
  nowMs: number = Date.now(),
): string | null {
  if (!resetsAt) return null;
  const min = Math.floor((resetsAt * 1000 - nowMs) / 60000);
  if (resetsAt * 1000 <= nowMs) return null;
  if (min < 1) return "dans < 1 min";
  const h = Math.floor(min / 60);
  const m = min % 60;
  if (h === 0) return `dans ${m} min`;
  return m === 0 ? `dans ${h} h` : `dans ${h} h ${String(m).padStart(2, "0")}`;
}

/** A weekly return in full: « dim. 15/11 à 08:00 », « demain à 08:00 ». */
export function formatReturnDate(
  resetsAt: number | null | undefined,
  now: Date = new Date(),
): string | null {
  if (!resetsAt) return null;
  const d = new Date(resetsAt * 1000);
  const time = d.toLocaleTimeString("fr-FR", {
    hour: "2-digit",
    minute: "2-digit",
  });
  if (d.toDateString() === now.toDateString()) return `aujourd'hui à ${time}`;
  const tomorrow = new Date(now.getTime() + 86_400_000);
  if (d.toDateString() === tomorrow.toDateString()) return `demain à ${time}`;
  const day = d.toLocaleDateString("fr-FR", { weekday: "short" });
  const date = d.toLocaleDateString("fr-FR", {
    day: "2-digit",
    month: "2-digit",
  });
  return `${day} ${date} à ${time}`;
}

/** "il y a 12 min" for the age of a usage figure. */
export function formatAge(
  updatedAt: number,
  nowMs: number = Date.now(),
): string {
  const min = Math.max(0, Math.round((nowMs - updatedAt) / 60000));
  if (min < 1) return "à l'instant";
  if (min < 60) return `il y a ${min} min`;
  const h = Math.round(min / 60);
  return `il y a ${h} h`;
}

/** Multi-line tooltip of an account row. */
export function accountTooltip(
  account: Account,
  now: Date = new Date(),
): string {
  const lines: string[] = [account.label];
  if (account.email) lines.push(account.email);
  if (!account.loggedIn) lines.push("Non connecté : clic droit → Se connecter");
  if (!inRotation(account)) lines.push("Hors rotation automatique");
  const u = account.usage;
  if (u) {
    const five = formatReset(u.fiveHour?.resetsAt, now);
    const week = formatReset(u.sevenDay?.resetsAt, now);
    lines.push(
      `5 h : ${formatPct(u.fiveHour)}${five ? ` (reset ${five})` : ""}`,
      `Semaine : ${formatPct(u.sevenDay)}${week ? ` (reset ${week})` : ""}`,
      `Mesuré ${formatAge(u.updatedAt, now.getTime())}`,
    );
  } else {
    lines.push("Usage pas encore mesuré");
  }
  return lines.join("\n");
}
