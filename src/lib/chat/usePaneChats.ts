import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { invoke } from "@tauri-apps/api/core";
import {
  stateFromTitle,
  WAITING_TITLE_CHAR,
  type AgentStateValue,
} from "@/lib/agentState";
import {
  chatActivity,
  chatEventsReady,
  closeChat,
  chatReplaying,
  subscribeChatActivity,
  type ChatActivity,
} from "@/lib/chat/chatEvents";
import {
  paneAccountId,
  startedChatAccount,
  subscriptionAccount,
} from "@/lib/accounts";
import { isAntigravityAccount, isPseudoAccount } from "@/lib/pseudoAccounts";
import { folderOf } from "@/lib/chat/chatLabels";
import {
  dropLiveChat,
  liveSessionId,
  startChatOutOfSight,
  subscribeLiveSessions,
} from "@/lib/chat/chatLive";
import { answeredError } from "@/lib/hostTabs";
import { isRemote, paneInvoke } from "@/lib/paneTransport";
import {
  chatKeepAccountAction,
  chatToggleAction,
  peerRequest,
} from "@/lib/peerActions";
import { getFrame } from "@/lib/frameStore";
import { CLEAR_CHUNK_GAP_MS, clearPromptChunks } from "@/lib/promptClear";
import { isPromptField } from "@/lib/terminalChrome";
import type { PaneChat, PaneState, Tab } from "@/types";

/**
 * Claude Code takes this long at most to quit after `/exit`. With the keys
 * before it, under `TOGGLE_ANSWER_MS` (`peerActions.ts`): the other machine
 * or the phone that asked still reads the refusal.
 */
const EXIT_TIMEOUT_MS = 8000;
const EXIT_POLL_MS = 150;
/** Between keys typed into a Claude Code prompt (see "Rafale de touches"). */
const KEY_GAP_MS = 60;
/** Any leading symbol reads as busy (`stateFromTitle`). */
const BUSY_TITLE_CHAR = "·";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const bytes = (text: string) => Array.from(new TextEncoder().encode(text));

/** Why a switch between chat and terminal did not happen, and its toast's tone. */
interface Refusal {
  tone: "info" | "error";
  text: string;
}

/**
 * A toolbar command that starts Claude: Arkadia opens it as a chat instead.
 * `ccd` (and `cc`, `claude`) starts a new session, `ccdr` / `--continue`
 * the folder's latest, `--resume <id>` that one.
 */
export function chatForCommand(command: string, cwd: string): PaneChat | null {
  const trimmed = command.trim();
  if (!/^(ccd|ccdr|cc|claude)(\s|$)/.test(trimmed)) return null;
  const resume = /--resume\s+([0-9a-f-]{36})/.exec(trimmed)?.[1];
  if (resume) return { cwd, resume };
  if (/^ccdr\b/.test(trimmed) || /\s(--continue|-c)(\s|$)/.test(trimmed)) {
    return { cwd, continue: true };
  }
  return { cwd };
}

/**
 * A toolbar command that starts Antigravity (`agy`, `agy --continue` / `-c`,
 * `agy --resume <uuid>`): opens the chat view directly on the `antigravity`
 * account. Subcommands like `agy usage` or `agy update` stay in the terminal.
 */
export function antigravityChatForCommand(
  command: string,
  cwd: string,
): PaneChat | null {
  const trimmed = command.trim();
  if (trimmed === "agy") return { cwd };
  if (!/^agy\s+-/.test(trimmed)) return null;
  const resume = /--resume\s+([0-9a-f-]{36})/.exec(trimmed)?.[1];
  if (resume) return { cwd, resume };
  if (/\s(--continue|-c)(\s|$)/.test(trimmed)) {
    return { cwd, continue: true };
  }
  return { cwd };
}

/**
 * A toolbar command that starts the local Qwen model in Claude Code chat
 * (`qwen`, `qwenr`, `ccl`, `cclr`): opens the chat view directly on `local`.
 */
export function localChatForCommand(
  command: string,
  cwd: string,
): PaneChat | null {
  const trimmed = command.trim();
  if (!/^(qwen|qwenr|ccl|cclr)(\s|$)/.test(trimmed)) return null;
  const resume = /--resume\s+([0-9a-f-]{36})/.exec(trimmed)?.[1];
  if (resume) return { cwd, resume };
  if (
    /^(qwenr|cclr)\b/.test(trimmed) ||
    /\s(--continue|-c)(\s|$)/.test(trimmed)
  ) {
    return { cwd, continue: true };
  }
  return { cwd };
}

/**
 * A toolbar command a chat client opens as a chat (Claude, Antigravity or the
 * local model) rather than typing it into the pane's shell.
 */
export function opensChat(command: string): boolean {
  return (
    !!chatForCommand(command, "") ||
    !!antigravityChatForCommand(command, "") ||
    !!localChatForCommand(command, "")
  );
}

/**
 * The chat a pane restored from the last session reopens: on its own
 * session, or the folder's latest, never on a pane map's. The hook writes
 * none for a chat (`ARKADIA_CHAT`), and one left by the terminal before the
 * switch holds another conversation (or one /clear emptied).
 */
export function restoredChat(saved: PaneChat): PaneChat {
  // Its input's lock, whatever it reopens on.
  const keep = saved.keepAccount ? { keepAccount: saved.keepAccount } : {};
  return saved.resume
    ? { cwd: saved.cwd, resume: saved.resume, ...keep }
    : {
        cwd: saved.cwd,
        ...(saved.continue ? { continue: true } : {}),
        // Never typed in: it opens asleep again, no Claude Code started.
        ...(saved.asleep ? { asleep: true } : {}),
        ...keep,
      };
}

/**
 * What a pane that ran Claude reopens at a restore: its chat
 * (`restoredChat`), or in the terminal `ccd --resume` on its pane map's
 * session (a fresh `ccd` without one). A session an earlier pane of the same
 * restore took is never started twice (two snapshots merged, or a terminal
 * that ran it before a chat took it over): a chat reopens asleep without it,
 * its draft kept, a terminal as a bare shell. `taken` collects the sessions
 * as they go.
 */
export function restoredLaunch(
  saved: PaneChat | undefined,
  mapSession: string | null,
  taken: Set<string>,
): { chat?: PaneChat; init?: string } {
  const chat = saved ? restoredChat(saved) : undefined;
  const session = chat ? chat.resume : mapSession;
  if (session) {
    if (taken.has(session))
      return chat
        ? {
            chat: {
              cwd: chat.cwd,
              asleep: true,
              ...(chat.keepAccount ? { keepAccount: chat.keepAccount } : {}),
            },
          }
        : {};
    taken.add(session);
  }
  if (chat) return { chat };
  // `ccd` is the user's pwsh alias for Claude (skip-permissions + effort),
  // and it forwards @args — so --resume passes straight through. Plain
  // `claude` would drop those flags.
  return { init: session ? `ccd --resume ${session}` : "ccd" };
}

/**
 * A chat pane's tab title: the status glyph the sidebar badge reads
 * (`stateFromTitle`). Busy through background subagents too, as a terminal
 * pane is (`withBackgroundTasks`); a background shell leaves it waiting.
 * Waiting as soon as Claude asks something.
 */
export function chatTitle(activity: ChatActivity, label: string): string {
  const waiting =
    activity.pending > 0 || (!activity.busy && activity.tasks.length === 0);
  return `${waiting ? WAITING_TITLE_CHAR : BUSY_TITLE_CHAR} ${label}`;
}

/**
 * A chat pane's title: its status glyph, or none while it was never
 * started (opened asleep from the sidebar): no Claude runs there, so no
 * « Claude attend » badge (the user's ask of 01/11/2026).
 */
export function paneChatTitle(
  chat: PaneChat,
  activity: ChatActivity,
  label: string,
): string {
  return chat.asleep ? label : chatTitle(activity, label);
}

/** The label of a title `chatTitle` made, or null for any other title. */
export function chatLabelOf(title: string): string | null {
  const t = title.trimStart();
  const glyph = t.charAt(0);
  return glyph === WAITING_TITLE_CHAR || glyph === BUSY_TITLE_CHAR
    ? t.slice(1).trimStart()
    : null;
}

/**
 * Why a chat can't leave for the terminal now, or null: closing it stops its
 * Claude Code, and with it a turn, a request or anything running behind.
 */
export function chatBusyReason(
  activity: ChatActivity,
  replaying: boolean,
): string | null {
  if (replaying) return "Le chat se recharge : réessaie dans un instant";
  if (activity.pending > 0) return "Réponds d'abord à Claude, puis bascule";
  if (activity.busy) return "Claude travaille : bascule à la fin de son tour";
  // Its turn starts once the model is up: closing or relaunching the chat
  // meanwhile would cut it, or lose a message no input can take back.
  if (activity.waitsForModel)
    return "Un message attend le modèle local : bascule à la fin de son tour (Échap l'annule)";
  // Closing its Claude Code would kill the command, its output never Claude's.
  if (activity.bangs.length > 0)
    return "Une commande ! tourne : attends sa fin (Échap l'arrête)";
  if (activity.tasks.length > 0 || activity.shells.length > 0) {
    return "Des tâches tournent en fond : bascule quand elles ont fini";
  }
  return null;
}

/**
 * Why a chat at rest still can't leave for the terminal, or null: the
 * terminal resumes a whole session (`ccd --resume`), never at a /rewind's cut.
 */
export function terminalBlockReason(activity: ChatActivity): string | null {
  return activity.rewound
    ? "Envoie d'abord un message : le terminal reprendrait toute la conversation, sans le retour en arrière"
    : null;
}

/** `terminalBlockReason` of a chat, kept current (the toolbar's Terminal button). */
export function useTerminalBlock(chatId: string | null): string | null {
  const subscribe = useCallback(
    (cb: () => void) =>
      subscribeChatActivity((id) => {
        if (id === chatId) cb();
      }),
    [chatId],
  );
  return useSyncExternalStore(subscribe, () =>
    chatId ? terminalBlockReason(chatActivity(chatId)) : null,
  );
}

/**
 * Whether a chat the usage limit stopped still waits before it moves to
 * another account: for its turn, or a question to Claude, never for what
 * runs behind. A background shell (a dev server) never ends, and the quota
 * is gone anyway (« s'il y a plus de quota, il faut quoi qu'il arrive
 * changer de compte », 02/11/2026). A message held for the local model is
 * a turn about to start (`waitsForModel`).
 */
export function chatTurnHolds(
  activity: ChatActivity,
  replaying: boolean,
): boolean {
  return (
    replaying ||
    activity.busy ||
    activity.pending > 0 ||
    activity.waitsForModel === true
  );
}

/**
 * Why a terminal Claude can't leave for the chat now, or null: only one
 * resting at its plain input box quits cleanly. A menu on screen (a question,
 * a plan, a permission) would take `/exit`'s Enter as an answer, and a
 * background task or shell would die with it.
 */
export function terminalBusyReason(
  state: AgentStateValue | undefined,
  promptShown: boolean,
): string | null {
  if (state?.kind !== "waiting")
    return "Claude travaille : bascule à la fin de son tour";
  if (state.shellRunning)
    return "Une commande tourne en fond : bascule quand elle a fini";
  if (!promptShown)
    return "Réponds d'abord à Claude dans le terminal, puis bascule";
  return null;
}

const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));

function findPane(tabs: Tab[], paneId: string): PaneState | undefined {
  for (const tab of tabs) if (tab.panes[paneId]) return tab.panes[paneId];
  return undefined;
}

/**
 * Chat panes: starting one, keeping its session and title, and
 * switching a pane between chat and terminal on the same conversation. Never
 * two Claude Code on one session: the side being left is closed first, and
 * only while Claude rests (a switch mid-turn would cut its work).
 */
export function usePaneChats({
  setTabs,
  tabsRef,
  projectPathOf,
  paneState,
  onToast,
}: {
  setTabs: React.Dispatch<React.SetStateAction<Tab[]>>;
  tabsRef: React.RefObject<Tab[]>;
  /** The project folder of the pane's tab, when the pane never reported one. */
  projectPathOf: (paneId: string) => string | null;
  /** A terminal pane's Claude state, as its badge shows it. */
  paneState: (paneId: string) => AgentStateValue | undefined;
  onToast: (level: "info" | "error", message: string) => void;
}) {
  const [switching, setSwitching] = useState<ReadonlySet<string>>(new Set());
  const switchingRef = useRef(new Set<string>());
  /** Each chat pane's title text, without its glyph (`ChatPane` sets it). */
  const labelsRef = useRef(new Map<string, string>());

  const patchPane = useCallback(
    (paneId: string, patch: (pane: PaneState) => PaneState) =>
      setTabs((prev) => {
        let changed = false;
        const next = prev.map((tab) => {
          const pane = tab.panes[paneId];
          if (!pane) return tab;
          const patched = patch(pane);
          if (patched === pane) return tab;
          changed = true;
          return { ...tab, panes: { ...tab.panes, [paneId]: patched } };
        });
        return changed ? next : prev;
      }),
    [setTabs],
  );

  const retitle = useCallback(
    (paneId: string) =>
      patchPane(paneId, (pane) => {
        if (!pane.chat) return pane;
        // Before its pane reports a label (not mounted since a reload), the
        // title keeps its own text: the session's name, not the folder's.
        const label =
          labelsRef.current.get(paneId) ||
          chatLabelOf(pane.title) ||
          folderOf(pane.chat.cwd);
        const title = paneChatTitle(pane.chat, chatActivity(paneId), label);
        return pane.title === title ? pane : { ...pane, title };
      }),
    [patchPane],
  );

  // Every chat's activity, its pane shown or not (another project's tab is
  // not mounted): the badge follows it all the same.
  useEffect(() => {
    void chatEventsReady();
    return subscribeChatActivity((chatId) => retitle(chatId));
  }, [retitle]);

  /**
   * A pane turns into a chat. `accountId`, an account's id: the one a new
   * tab's chat runs on (`newTabAccounts`), the local model maybe; without
   * it, the one its terminal ran on (`startedChatAccount`).
   */
  const startChat = useCallback(
    (paneId: string, chat: PaneChat, accountId?: string) =>
      patchPane(paneId, (pane) => ({
        ...pane,
        accountId: startedChatAccount(pane.accountId, accountId),
        chat,
        title: paneChatTitle(chat, chatActivity(paneId), folderOf(chat.cwd)),
      })),
    [patchPane],
  );

  const onSession = useCallback(
    (paneId: string, sessionId: string) =>
      patchPane(paneId, (pane) =>
        pane.chat && pane.chat.resume !== sessionId
          ? {
              ...pane,
              chat: {
                ...pane.chat,
                resume: sessionId,
                continue: undefined,
                // Woken: a restore goes on with its session, awake.
                asleep: undefined,
              },
              // Woken, its title gets its status glyph back at once.
              ...(pane.chat.asleep
                ? { title: chatTitle(chatActivity(paneId), pane.title) }
                : {}),
            }
          : pane,
      ),
    [patchPane],
  );

  // Its session into the pane as soon as the chat knows it, mounted or not;
  // none after /clear, so a relaunch (account, restore) starts fresh.
  useEffect(
    () =>
      subscribeLiveSessions((paneId, sessionId) => {
        if (sessionId) onSession(paneId, sessionId);
        else
          patchPane(paneId, (pane) =>
            pane.chat && (pane.chat.resume || pane.chat.continue)
              ? {
                  ...pane,
                  // A new conversation keeps the pane's lock.
                  chat: {
                    cwd: pane.chat.cwd,
                    ...(pane.chat.keepAccount
                      ? { keepAccount: pane.chat.keepAccount }
                      : {}),
                  },
                }
              : pane,
          );
      }),
    [onSession, patchPane],
  );

  /**
   * The input's lock (the user's pick of 26/11/2026): on, the chat keeps the
   * account it runs on at the usage limit (`useChatLimitSwitch`). On a
   * pseudo-account (the API credits, the local model) it only turns off:
   * none to keep there.
   */
  const onKeepAccount = useCallback(
    (paneId: string, on: boolean) => {
      // A chat of the other machine: its lock is set there, and comes back
      // with its next snapshot.
      if (isRemote(paneId)) {
        peerRequest(
          chatKeepAccountAction(paneId, on),
          "Verrou du compte impossible",
        ).then(
          (answer) => {
            const why = answeredError(answer);
            if (why) onToast("error", why);
          },
          (e: unknown) => onToast("error", errorText(e)),
        );
        return;
      }
      patchPane(paneId, (pane) => {
        if (!pane.chat || !!pane.chat.keepAccount === on) return pane;
        const account = paneAccountId(pane.accountId);
        if (on && isPseudoAccount(account)) return pane;
        const chat = { ...pane.chat };
        if (on) chat.keepAccount = account;
        else delete chat.keepAccount;
        return { ...pane, chat };
      });
    },
    [patchPane, onToast],
  );

  const onLabel = useCallback(
    (paneId: string, label: string) => {
      labelsRef.current.set(paneId, label);
      retitle(paneId);
    },
    [retitle],
  );

  const mark = (paneId: string, on: boolean) => {
    if (on) switchingRef.current.add(paneId);
    else switchingRef.current.delete(paneId);
    setSwitching(new Set(switchingRef.current));
  };

  /** Chat → terminal: the chat ends, the pane's shell resumes its session. */
  const toTerminal = useCallback(
    async (pane: PaneState, chat: PaneChat): Promise<Refusal | null> => {
      if (isAntigravityAccount(pane.accountId)) {
        return {
          tone: "info",
          text: "Un chat Antigravity ne peut pas passer en terminal Claude.",
        };
      }
      const busy = chatBusyReason(
        chatActivity(pane.id),
        chatReplaying(pane.id),
      );
      if (busy) return { tone: "info", text: busy };
      const blocked = terminalBlockReason(chatActivity(pane.id));
      if (blocked) return { tone: "info", text: blocked };
      await closeChat(pane.accountId, pane.id);
      labelsRef.current.delete(pane.id);
      // The full path, as a shell titles itself: a folder named `.claude`
      // would read as a busy Claude's glyph (`stateFromTitle`).
      // Its shell runs on a subscription: off the credits, the main account.
      patchPane(pane.id, (p) => ({
        ...p,
        chat: undefined,
        title: chat.cwd,
        accountId: subscriptionAccount(p.accountId),
      }));
      // Its column is over: a later switch back starts a new one.
      dropLiveChat(pane.id);
      // `ccd` is the user's pwsh alias for Claude; it forwards --resume.
      const launch = chat.resume ? `ccd --resume ${chat.resume}` : "ccd";
      await paneInvoke(pane.id, "send_input", {
        sessionId: pane.id,
        bytes: bytes(`${launch}\r`),
      });
      return null;
    },
    [patchPane],
  );

  /**
   * Terminal → chat: a Claude Code resting at its prompt quits (`/exit`, the
   * prompt emptied first so no draft is sent), and the chat resumes its
   * session; a bare shell gets a new chat. `asked`: by a phone or the other
   * machine, the pane maybe in a project not on screen here, whose panes
   * never mount: the chat starts now (`startChatOutOfSight`), or the asker's
   * column ends « Conversation arrêtée ».
   */
  const toChat = useCallback(
    async (pane: PaneState, asked: boolean): Promise<Refusal | null> => {
      const cwd = pane.cwd ?? projectPathOf(pane.id);
      if (!cwd) return { tone: "error", text: "Dossier du volet inconnu" };
      const open = (chat: PaneChat) => {
        startChat(pane.id, chat);
        // Read again after Claude's /exit: a pane closed meanwhile has had
        // its chat closed already, and a start now would leave a Claude
        // Code running for no pane.
        const now = findPane(tabsRef.current ?? [], pane.id);
        if (asked && now)
          void startChatOutOfSight(
            pane.id,
            startedChatAccount(now.accountId, undefined),
            chat,
          );
      };
      if (!stateFromTitle(pane.title)) {
        open({ cwd });
        return null;
      }
      const busy = terminalBusyReason(
        paneState(pane.id),
        isPromptField(getFrame(pane.id)),
      );
      if (busy) return { tone: "info", text: busy };
      const sessionId = await invoke<string | null>("pane_session_id", {
        paneId: pane.id,
      }).catch(() => null);
      for (const chunk of clearPromptChunks()) {
        await paneInvoke(pane.id, "send_input", {
          sessionId: pane.id,
          bytes: chunk,
        });
        await sleep(CLEAR_CHUNK_GAP_MS);
      }
      await paneInvoke(pane.id, "send_input", {
        sessionId: pane.id,
        bytes: bytes("/exit"),
      });
      await sleep(KEY_GAP_MS);
      await paneInvoke(pane.id, "send_input", {
        sessionId: pane.id,
        bytes: [0x0d],
      });
      const deadline = Date.now() + EXIT_TIMEOUT_MS;
      while (Date.now() < deadline) {
        await sleep(EXIT_POLL_MS);
        const now = findPane(tabsRef.current ?? [], pane.id);
        if (!now || !stateFromTitle(now.title)) break;
      }
      const still = findPane(tabsRef.current ?? [], pane.id);
      if (still && stateFromTitle(still.title))
        return {
          tone: "error",
          text: "Claude n'a pas quitté le terminal : bascule annulée",
        };
      open(sessionId ? { cwd, resume: sessionId } : { cwd });
      return null;
    },
    [projectPathOf, paneState, startChat, tabsRef],
  );

  /**
   * Chat ⇄ terminal. A refusal is said on the PC and given back: the phone
   * that asked (`chatToggle`) says it too. `asked`: by a phone or the other
   * machine (`toChat`).
   */
  const onToggle = useCallback(
    async (paneId: string, asked = false): Promise<string | null> => {
      if (switchingRef.current.has(paneId)) return "Bascule déjà en cours";
      // A pane of the other machine: switched there, by its rules (Claude at
      // rest, its prompt on screen), the button waiting for its answer.
      if (isRemote(paneId)) {
        mark(paneId, true);
        try {
          const why =
            answeredError(
              await peerRequest(chatToggleAction(paneId), "Bascule impossible"),
            ) ?? null;
          if (why) onToast("info", why);
          return why;
        } catch (e) {
          const text = errorText(e);
          onToast("error", text);
          return text;
        } finally {
          mark(paneId, false);
        }
      }
      const pane = findPane(tabsRef.current ?? [], paneId);
      if (!pane) return "Volet introuvable";
      mark(paneId, true);
      try {
        const refused = await (pane.chat
          ? toTerminal(pane, pane.chat)
          : toChat(pane, asked));
        if (refused) onToast(refused.tone, refused.text);
        return refused?.text ?? null;
      } catch (e) {
        onToast("error", String(e));
        return String(e);
      } finally {
        mark(paneId, false);
      }
    },
    [tabsRef, toTerminal, toChat, onToast],
  );

  /**
   * The sessions a Claude Code runs in now, in every pane but `exceptPaneId`:
   * a chat's own, a terminal's from the pane map while Claude is up in it (a
   * bare shell's entry is a session long gone). /resume leaves them alone.
   */
  const liveSessions = useCallback(
    async (exceptPaneId: string): Promise<Set<string>> => {
      const panes = (tabsRef.current ?? [])
        .flatMap((t) => Object.values(t.panes))
        .filter((p) => p.id !== exceptPaneId);
      const ids = await Promise.all(
        panes.map((p) => {
          if (p.chat) return liveSessionId(p.id) ?? p.chat.resume ?? null;
          if (!stateFromTitle(p.title)) return null;
          return invoke<string | null>("pane_session_id", {
            paneId: p.id,
          }).catch(() => null);
        }),
      );
      return new Set(ids.filter((id): id is string => !!id));
    },
    [tabsRef],
  );

  /**
   * The pane where a Claude Code runs `sessionId` now, if any: a chat on it,
   * or a terminal with Claude up whose pane map names it. Resuming it a
   * second time would put two Claude Code on one transcript.
   */
  const paneHolding = useCallback(
    async (sessionId: string): Promise<string | null> => {
      const panes = (tabsRef.current ?? []).flatMap((t) =>
        Object.values(t.panes),
      );
      const chat = panes.find(
        (p) => p.chat && (liveSessionId(p.id) ?? p.chat.resume) === sessionId,
      );
      if (chat) return chat.id;
      const terminals = panes.filter((p) => !p.chat && stateFromTitle(p.title));
      const ids = await Promise.all(
        terminals.map((p) =>
          invoke<string | null>("pane_session_id", { paneId: p.id }).catch(
            () => null,
          ),
        ),
      );
      return terminals[ids.indexOf(sessionId)]?.id ?? null;
    },
    [tabsRef],
  );

  const handlers = useMemo(
    () => ({
      switching,
      onToggle,
      onSession,
      onLabel,
      onKeepAccount,
      liveSessions,
    }),
    [switching, onToggle, onSession, onLabel, onKeepAccount, liveSessions],
  );
  return { handlers, startChat, paneHolding };
}
