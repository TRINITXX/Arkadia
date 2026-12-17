import type { PaneBackgroundPayload } from "@/types";

export type AgentStateValue =
  | { kind: "none" }
  | { kind: "idle"; session_id: string }
  | {
      kind: "busy";
      tool?: string | null;
      artifactOpen?: boolean;
      questionPending?: boolean;
      visualPending?: boolean;
    }
  | {
      kind: "waiting";
      session_id: string;
      shellRunning?: boolean;
      artifactOpen?: boolean;
      questionPending?: boolean;
      /** A visual's choices (`ark-choice`) wait for the user: chat panes only. */
      visualPending?: boolean;
      /** Claude's last reply closed the session (🏁): it needs nothing more. */
      sessionDone?: boolean;
    };

export interface AgentEventPayload {
  session_id: string;
  cwd: string;
  state: AgentStateValue;
}

export function isActive(s: AgentStateValue): boolean {
  return s.kind === "busy" || s.kind === "waiting";
}

// Claude Code mirrors its live status into the terminal title: it prefixes the
// title with "✳ …" while waiting for a message, and with an animated spinner
// glyph while working (a single Braille dot that hops position frame to frame —
// what looks like a dot bouncing left/right). This is the real-time, per-pane
// truth.
export const WAITING_TITLE_CHAR = "✳"; // U+2733

// True if `ch` is a leading title status glyph Claude Code stamps in. Detection
// is glyph-agnostic on purpose: Claude Code's spinner cycles through characters
// (Braille U+2800–U+28FF, middots, asterisks…) we can't reliably enumerate, so
// instead of an allowlist we key off structure. A plain terminal title starts
// with an alphanumeric (a drive letter `C:\…`, a program name, a URL); Claude's
// status prefix is always a leading SYMBOL. So any single non-alphanumeric char
// is a status glyph. This survives Claude Code changing its exact spinner set.
export function isStatusGlyph(ch: string): boolean {
  return ch !== "" && !/[\p{L}\p{N}]/u.test(ch);
}

// Derive the agent state from a pane's terminal title, or null if the title
// carries no Claude marker (a plain shell / tool title → no badge): ✳ ⇒ waiting,
// any other leading symbol ⇒ busy (working spinner).
export function stateFromTitle(title: string): AgentStateValue | null {
  const first = title.trimStart().charAt(0);
  if (first === WAITING_TITLE_CHAR) return { kind: "waiting", session_id: "" };
  if (isStatusGlyph(first)) return { kind: "busy" };
  return null;
}

// The title flips to ✳ whenever Claude's own turn ends, even while background
// subagents or workflows run and it will resume on its own. The
// notify hook counts those tasks; while any remain, Claude isn't waiting on the
// user, so the pane reads as busy.
export function withBackgroundTasks(
  state: AgentStateValue,
  backgroundTasks: number,
): AgentStateValue {
  if (state.kind !== "waiting" || backgroundTasks <= 0) return state;
  return { kind: "busy", tool: "tâche de fond" };
}

// A background shell (a dev server, a long build) doesn't make Claude resume,
// so the pane stays waiting; the badge only gets a ring saying one is open.
export function withBackgroundShells(
  state: AgentStateValue,
  backgroundShells: number,
): AgentStateValue {
  if (state.kind !== "waiting" || backgroundShells <= 0) return state;
  return { ...state, shellRunning: true };
}

// The pane's tab shows the artifact panel: the badge gets a ring saying so,
// whether Claude works or waits.
export function withOpenArtifact(
  state: AgentStateValue,
  artifactOpen: boolean,
): AgentStateValue {
  if ((state.kind !== "busy" && state.kind !== "waiting") || !artifactOpen)
    return state;
  return { ...state, artifactOpen: true };
}

/** What the notify hook last said about a pane (see PaneBackgroundPayload). */
export interface PaneBackground {
  count: number;
  shells: number;
  question: boolean;
  /** A visual's choices wait for the user: chat panes only (`chatRing`). */
  visual?: boolean;
  /** Claude ended its last reply with 🏁: chat panes only (`chatRing`). */
  done?: boolean;
}

// A hook write that didn't recount (prompt submitted) or didn't check the
// question (an ask) keeps the last value of that field.
export function mergePaneBackground(
  last: PaneBackground | undefined,
  { count, shells, question }: Omit<PaneBackgroundPayload, "paneId">,
): PaneBackground {
  return {
    count: count ?? last?.count ?? 0,
    shells: count === null ? (last?.shells ?? 0) : shells,
    question: question ?? last?.question ?? false,
  };
}

// Claude asked questions (❓) the user hasn't answered yet: the badge gets a
// ring saying so, amber included, since Claude often asks while background
// work keeps it busy.
export function withPendingQuestion(
  state: AgentStateValue,
  questionPending: boolean,
): AgentStateValue {
  if ((state.kind !== "busy" && state.kind !== "waiting") || !questionPending)
    return state;
  return { ...state, questionPending: true };
}

// Claude showed a visual whose choices the user hasn't made yet: the badge
// gets a red ring, amber included (Alexis, 17/12/2026: he missed
// mockups waiting for his pick).
export function withPendingVisual(
  state: AgentStateValue,
  visualPending: boolean,
): AgentStateValue {
  if ((state.kind !== "busy" && state.kind !== "waiting") || !visualPending)
    return state;
  return { ...state, visualPending: true };
}

// Claude's last reply says the session is over (🏁 last line) and the user
// sent nothing since: the waiting badge turns into a checkered flag. Only a
// waiting pane: a busy one is at work again.
export function withSessionDone(
  state: AgentStateValue,
  sessionDone: boolean,
): AgentStateValue {
  if (state.kind !== "waiting" || !sessionDone) return state;
  return { ...state, sessionDone: true };
}

const hasShellRing = (s: AgentStateValue) =>
  s.kind === "waiting" && !!s.shellRunning;
const hasArtifactRing = (s: AgentStateValue) =>
  (s.kind === "busy" || s.kind === "waiting") && !!s.artifactOpen;
const hasQuestionRing = (s: AgentStateValue) =>
  (s.kind === "busy" || s.kind === "waiting") && !!s.questionPending;
const hasVisualRing = (s: AgentStateValue) =>
  (s.kind === "busy" || s.kind === "waiting") && !!s.visualPending;

/** Claude waits for the user's answer: a ❓ question or a visual's choices
 *  (green or red ring). The sidebar row turns orange (Alexis, 17/12/2026). */
export const awaitsAnswer = (s: AgentStateValue): boolean =>
  hasQuestionRing(s) || hasVisualRing(s);

export function aggregate(states: AgentStateValue[]): AgentStateValue {
  // waiting outranks busy because it requires user action (AskUserQuestion,
  // ExitPlanMode) — it must be surfaced even when other agents are working.
  // A finished session (🏁) waits for nothing: below busy, above idle, so
  // the checkered flag shows only when no pane works or waits on the user.
  const order: Record<AgentStateValue["kind"], number> = {
    waiting: 5,
    busy: 4,
    idle: 2,
    none: 1,
  };
  const level = (s: AgentStateValue) =>
    s.kind === "waiting" && s.sessionDone ? 3 : order[s.kind];
  // Between two panes of the same kind, the one with more rings (shell open,
  // artifact open, question or visual pending) wins.
  const rank = (s: AgentStateValue) =>
    level(s) * 5 +
    Number(hasShellRing(s)) +
    Number(hasArtifactRing(s)) +
    Number(hasQuestionRing(s)) +
    Number(hasVisualRing(s));
  const best = states.reduce<AgentStateValue>(
    (top, s) => (rank(s) > rank(top) ? s : top),
    { kind: "none" },
  );
  // Rings are independent: the badge carries every ring found among the panes
  // of its kind, even when no single pane has them all. A finished pane is
  // its own kind: best only when every waiting pane is finished.
  const peers = states.filter((s) => s.kind === best.kind);
  const shell = peers.some(hasShellRing);
  const artifact = peers.some(hasArtifactRing);
  const question = peers.some(hasQuestionRing);
  const visual = peers.some(hasVisualRing);
  if (
    shell === hasShellRing(best) &&
    artifact === hasArtifactRing(best) &&
    question === hasQuestionRing(best) &&
    visual === hasVisualRing(best)
  )
    return best;
  // Only a ring found sets its flag: a pane without any keeps its shape.
  const asked = {
    ...(question ? { questionPending: true } : {}),
    ...(visual ? { visualPending: true } : {}),
  };
  if (best.kind === "waiting")
    return { ...best, shellRunning: shell, artifactOpen: artifact, ...asked };
  if (best.kind === "busy")
    return { ...best, artifactOpen: artifact, ...asked };
  return best;
}
