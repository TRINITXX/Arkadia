import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { ask } from "@tauri-apps/plugin-dialog";
import { arrayMove } from "@dnd-kit/sortable";
import { TabBar } from "@/components/TabBar";
import { Sidepanel } from "@/components/Sidepanel";
import { Toolbar } from "@/components/Toolbar";
import { ChatModeToggle } from "@/components/chat/chat-mode-toggle";
import { AccountsPanel } from "@/components/AccountsPanel";
import { RemindersButton } from "@/components/RemindersButton";
import { RemindersDot } from "@/components/RemindersDot";
import { dropPoint, isMacOS, primaryShortcut } from "@/lib/platform";
import { hostName } from "@/lib/hostUi";
import { localHost, otherHost } from "@/lib/remoteTabs";
import {
  answeredError,
  awayMessage,
  buttonPlace,
  effectiveNewTabHost,
  isRemoteHost,
  isTabAway,
  localSelection,
  mergeTabs,
  newTabPlace,
  peerProjectIds,
  remoteTabOfPane,
  shownTabId,
  sidebarProjects,
  splitByRoute,
  withFocusedPanes,
  withRemoteActive,
} from "@/lib/hostTabs";
import {
  answerInTime,
  authOpensOnOwner,
  clampRatio,
  closeRemoteTabs,
  isSplitPath,
  leadsToSplit,
  peerRequest,
  reminderLaunchAction,
  runButtonAction,
  tabAccountAction,
  TOGGLE_ANSWER_MS,
} from "@/lib/peerActions";
import type { LaunchOnBrain } from "@/lib/useReminderLauncher";
import { useRemoteHost } from "@/lib/useRemoteHost";
import { useRemoteNewTab } from "@/lib/useRemoteNewTab";
import { useRemotePaneLayout } from "@/lib/useRemotePaneLayout";
import { newTabId } from "@/lib/tabId";
import { pathRoot } from "@/lib/paths";
import { startReminderPolling } from "@/lib/reminderStore";
import { AccountChip } from "@/components/AccountChip";
import { useAccounts } from "@/lib/useAccounts";
import { useCreditsPoll } from "@/lib/credits";
import { useLocalModelFeed } from "@/lib/localModel";
import {
  ANTIGRAVITY_ACCOUNT_ID,
  isAntigravityAccount,
  isPseudoAccount,
  LOCAL_ACCOUNT_ID,
} from "@/lib/pseudoAccounts";
import { publishAccountQuota } from "@/lib/accountQuota";
import {
  isModelLimit,
  limitUntil,
  LONGEST_BLOCK_MS,
  modelLimitUntil,
} from "@/lib/chat/chatLimit";
import {
  MAIN_ACCOUNT_ID,
  accountBlocks,
  autoSwitchRuns,
  claudeChatAccount,
  claudePanesToSwitch,
  formatReset,
  newTabAccounts,
  paneAccountId,
  paneRunAccount,
  planAutoSwitch,
  remoteTabAccountMenu,
  startedChatAccount,
  subscriptionAccount,
  tabAccountMarks,
  tabAccountRefusal,
  type BlockedUntil,
} from "@/lib/accounts";
import { FloatingPromptBar } from "@/components/PromptBar";
import { PaneTreeView } from "@/components/PaneTreeView";
import { AddProjectDialog } from "@/components/AddProjectDialog";
import { ProjectContextMenu } from "@/components/ProjectContextMenu";
import { PaneContextMenu } from "@/components/PaneContextMenu";
import { TabContextMenu } from "@/components/TabContextMenu";
import { SidebarTabContextMenu } from "@/components/SidebarTabContextMenu";
import { RenameDialog } from "@/components/RenameDialog";
import { ColorPickerDialog } from "@/components/ColorPickerDialog";
import { SettingsDialog } from "@/components/SettingsDialog";
import { ArtifactPanel, type ChromeShown } from "@/components/ArtifactPanel";
import {
  artifactPageUrl,
  isRepublish,
  setArtifactOpener,
} from "@/lib/openLink";
import { useAnyOverlayOpen } from "@/lib/overlays";
import {
  chromeKey,
  closeArtifact,
  closeArtifactByKey,
  closePanel,
  closesLastSimulator,
  dropTab,
  shownArtifact,
  hasPages,
  hasPanel,
  chromeBrowserMark,
  isChrome,
  isChromeDevice,
  openArtifact,
  selectArtifact,
  setArtifactTitle,
  setChromeMac,
  showChrome,
  updateChrome,
  type ArtifactChange,
  type OpenSource,
  type ArtifactsByTab,
} from "@/lib/artifactTabs";
import { artifactId, rememberArtifactTitle } from "@/lib/artifactTitles";

/** Said above a pane's Chrome window when Arkadia could not steer Claude in
 *  Chrome to it (Arkadia was not in front, Alexis had used that profile). */
const CHROME_ELSEWHERE =
  "Claude travaille peut-être dans une autre fenêtre Chrome de ce compte : Arkadia n'était pas devant quand il a ouvert son navigateur.";
import { snipTarget } from "@/lib/artifactSnip";
import { SessionsOverlay } from "@/components/sessions/sessions-overlay";
import { Toaster, useToasts } from "@/components/Toaster";
import {
  DEFAULT_CONV_FILTERS,
  ModernConversationView,
  type ConvFilters,
} from "@/components/ModernConversationView";
import {
  LIMIT_STATE_VERSION,
  loadLimitState,
  loadState,
  saveLimitState,
  saveState,
  newProjectId,
  newWorkspaceId,
  type LimitState,
} from "@/store";
import { applyActiveReorder } from "@/lib/activeOrder";
import { closeConfirmMessage } from "@/lib/closeConfirm";
import {
  REVEAL_ON_WAITING_MS,
  visibleActiveProjectIds,
  waitingTransitions,
} from "@/lib/sidebarHidden";
import { WorkspaceContextMenu } from "@/components/WorkspaceContextMenu";
import { WorkspaceDialog } from "@/components/WorkspaceDialog";
import {
  collectPaneIds,
  firstPaneId,
  removePaneFromTree,
  replacePaneInTree,
  splitTreeAt,
  updateTreeRatio,
} from "@/lib/paneTree";
import { measureCellSize } from "@/lib/cellSize";
import { focusPaneElement, refocusPaneElement } from "@/lib/paneFocus";
import { focusIsFree, focusOf } from "@/lib/chat/chatFocus";
import {
  pasteClipboardImage,
  sendToPaneOwner,
  sourcesOfPaths,
  typePathsInPane,
} from "@/lib/sendToPaneOwner";
import { DEFAULT_CUSTOM_PALETTE, resolveActivePalette } from "@/lib/palettes";
import { resolveBackground } from "@/lib/backgrounds";
import {
  stateFromTitle,
  mergePaneBackground,
  withBackgroundShells,
  withBackgroundTasks,
  withOpenArtifact,
  withPendingQuestion,
  withPendingVisual,
  withSessionDone,
  type AgentStateValue,
  type PaneBackground,
} from "@/lib/agentState";
import {
  bringMainForward,
  findProjectsByPath,
  parentOf,
} from "@/lib/externalAction";
import { resolveProjectTarget, type ClaudeSession } from "@/lib/sessionsIndex";
import { subscribeStable } from "@/lib/tauriEvents";
import {
  isRemote,
  paneInvoke,
  quietWhenRemote,
  subscribePeerEvent,
  usePeerState,
} from "@/lib/paneTransport";
import { useReclaimSize } from "@/lib/useReclaimSize";
import {
  setChromePane,
  setChromePaneState,
  setChromePaneWhere,
  setChromeToggler,
  type ChromeTarget,
} from "@/lib/chromePanes";
import { useOpenCliPanel } from "@/lib/useOpenCliPanel";
import { usePc1ChromeTabs } from "@/lib/usePc1ChromeTabs";
import { useSimulatorPanel } from "@/lib/useSimulatorPanel";
import {
  dropFrame,
  getFrame,
  isAdoptedPane,
  publishFrame,
  sizeToReclaim,
} from "@/lib/frameStore";
import { forgetDictationPane } from "@/lib/dictationMute";
import { useRemoteSnapshot } from "@/lib/useRemoteSnapshot";
import { useSharedSettings } from "@/lib/useSharedSettings";
import { useSharedProjects } from "@/lib/useSharedProjects";
import { hasFolderHere } from "@/lib/sharedProjects";
import { useSleepAfter } from "@/lib/chat/chatSleep";
import { seedFirstSync } from "@/lib/sharedSettings";
import { useRemoteActions } from "@/lib/useRemoteActions";
import { useUpdateReady } from "@/lib/useUpdateReady";
import {
  runReminderAction,
  useRemindersSignal,
} from "@/lib/useRemoteReminders";
import {
  actionButton,
  type RemoteAction,
  type RemoteActionResult,
} from "@/lib/remoteActions";
import { dropHeldConv } from "@/lib/convStore";
import { isBlankShell } from "@/lib/blankShell";
import {
  chatActivity,
  chatCommand,
  chatCommandFor,
  chatReplaying,
  chatServerLive,
  closeChat,
  IDLE_CHAT,
  stopAndCloseChat,
  subscribeEveryChat,
} from "@/lib/chat/chatEvents";
import { publishedArtifact } from "@/lib/chat/chatArtifactOpen";
import { isLiveEvent } from "@/lib/chat/chatNotify";
import { sentUuid } from "@/lib/chat/phoneFeed";
import { dropDraft, getDraft, moveDraft } from "@/lib/chat/chatDrafts";
import { chatHolds } from "@/lib/chat/chatHeld";
import {
  attachLiveChat,
  dropLiveChat,
  liveChatState,
  liveSessionId,
  markPhoneWithdrawal,
  runOrHold,
  startChatOutOfSight,
  startLiveChat,
} from "@/lib/chat/chatLive";
import {
  phoneChatCommand,
  phonePromptButton,
  phoneTarget,
} from "@/lib/chat/phoneChat";
import { isListed } from "@/lib/chat/chatSlash";
import { mcpAction } from "@/lib/chat/useChatSdkActions";
import { slashActions } from "@/lib/chat/useSlashActions";
import { openUrl } from "@/lib/bridge";
import { dropSheet, openRoundSheet } from "@/lib/chat/chatSheetAnswers";
import {
  useChatLimitSwitch,
  type RelaunchOptions,
} from "@/lib/chat/useChatLimitSwitch";
import { PromptButtonsContext } from "@/lib/chat/promptButtonsContext";
import { useChatNotify } from "@/lib/chat/useChatNotify";
import { useVisualProbe } from "@/lib/chat/useVisualProbe";
import { dropPathsInChat } from "@/lib/chat/chatDrop";
import {
  antigravityChatForCommand,
  chatBusyReason,
  chatForCommand,
  chatLabelOf,
  localChatForCommand,
  opensChat,
  paneChatTitle,
  restoredLaunch,
  usePaneChats,
  useTerminalBlock,
} from "@/lib/chat/usePaneChats";
import {
  buildSessionSnapshot,
  materializeTree,
  type SessionSnapshot,
} from "@/lib/sessionSnapshot";
import { chatTrace, traceSession } from "@/lib/sessionTrace";
import { shouldOpenFirstTab } from "@/lib/firstTab";
import { planReattach } from "@/lib/paneReattach";
import { quotePathsForShell, refusedPathsNotice } from "@/lib/shellQuote";
import {
  DEFAULT_BACKGROUND_ID,
  DEFAULT_EDITOR_PROTOCOL,
  DEFAULT_NOTIF_STYLE,
  DEFAULT_NOTIF_WIDTH,
  DEFAULT_PALETTE_ID,
  DEFAULT_TERMINAL_FONT,
  DEFAULT_TOOL_DENSITY,
  SCROLLBACK_LINES_DEFAULT,
  type ActionButton,
  type BackgroundId,
  type BellPayload,
  type ClosedPayload,
  type CustomPalette,
  type CwdPayload,
  type EditorProtocol,
  type ExternalAction,
  type Host,
  type NotifStyle,
  type PaneBackgroundPayload,
  type PaletteId,
  type PaneChat,
  type PaneState,
  type Project,
  type RenderPayload,
  type SplitDirection,
  type Tab,
  type TerminalFont,
  type ToolbarButton,
  type ToolDensity,
  type Workspace,
} from "@/types";

/** The machine this page runs on; the other one's tabs are merged in. */
const LOCAL_HOST = localHost();

/**
 * The tab menu's warning before a switch of account that stops Claude's
 * work, a tab of the other machine's too: true to go on.
 */
function confirmBusyAccountSwitch(): Promise<boolean> {
  return ask(
    "Claude travaille encore dans cet onglet, ou des tâches y tournent en fond. Changer de compte les arrête.",
    {
      title: "Changer de compte",
      kind: "warning",
      okLabel: "Changer",
      cancelLabel: "Annuler",
    },
  );
}

const COLS = 120;
const ROWS = 30;
const TOOLBAR_RUN_DELAY_MS = 600;

/**
 * Claude session id → the pane of `tabs` already running it (the sessions
 * overlay's « go to the tab », and « Ouvrir » on a launched reminder). Read
 * when needed: the hook-written pane map is the only place the pane → session
 * mapping lives, and panes come and go.
 */
async function livePanesBySession(
  tabs: readonly Tab[],
): Promise<Record<string, string>> {
  const paneIds = tabs.flatMap((t) => Object.keys(t.panes));
  const pairs = await Promise.all(
    paneIds.map(async (paneId) => {
      // A chat's session is its own, never its pane map's (a terminal
      // session may have run there before the chat).
      const chat = tabs.find((t) => t.panes[paneId])?.panes[paneId]?.chat;
      const sid = chat
        ? (liveSessionId(paneId) ?? chat.resume ?? null)
        : await invoke<string | null>("pane_session_id", {
            paneId,
          }).catch(() => null);
      return sid ? ([sid, paneId] as const) : null;
    }),
  );
  return Object.fromEntries(pairs.filter((p) => p !== null));
}

interface ProjectMenuState {
  project: Project;
  x: number;
  y: number;
  /** Single-tab row of the sidebar "Active" list: the tab the menu can hide. */
  hideTabId?: string;
}

interface WorkspaceMenuState {
  workspace: Workspace;
  x: number;
  y: number;
}

interface PaneMenuState {
  tabId: string;
  paneId: string;
  x: number;
  y: number;
  /** A pane of the other machine: split and closed there, over the link. */
  remote: boolean;
}

/** `claude-quota-hit` (Rust transcript watcher). */
interface QuotaHitPayload {
  sessionId: string;
  limitType: string;
  /** Unix seconds. */
  resetsAt: number;
}

interface TabMenuState {
  tabId: string;
  x: number;
  y: number;
}

export function App() {
  const [loaded, setLoaded] = useState(false);
  // The list common to pc1 and the Mac (`sharedProjects.ts`): a project
  // without a folder on this machine lives on the other one.
  const [projectList, setProjects] = useState<Project[]>([]);
  // This machine's projects: those of the list with a folder here. What
  // opens a tab, the phone's snapshot and the saved selection read these.
  const projects = useMemo(
    () => projectList.filter(hasFolderHere),
    [projectList],
  );
  const [workspaces, setWorkspaces] = useState<Workspace[]>([]);
  const [activeProjectId, setActiveProjectId] = useState<string | null>(null);
  const { toasts, pushToast } = useToasts();
  const [toolbarButtons, setToolbarButtons] = useState<ToolbarButton[]>([]);
  const [promptButtons, setPromptButtons] = useState<ToolbarButton[]>([]);
  const [promptBarEnabled, setPromptBarEnabled] = useState(true);
  const [font, setFont] = useState<TerminalFont>(DEFAULT_TERMINAL_FONT);
  const [paletteId, setPaletteId] = useState<PaletteId>(DEFAULT_PALETTE_ID);
  const [backgroundId, setBackgroundId] = useState<BackgroundId>(
    DEFAULT_BACKGROUND_ID,
  );
  const [useWebGPU, setUseWebGPU] = useState<boolean>(false);
  const [customPalette, setCustomPalette] = useState<CustomPalette>(
    DEFAULT_CUSTOM_PALETTE,
  );
  const [editorProtocol, setEditorProtocol] = useState<EditorProtocol>(
    DEFAULT_EDITOR_PROTOCOL,
  );
  const [notifStyle, setNotifStyle] = useState<NotifStyle>(DEFAULT_NOTIF_STYLE);
  const [notifFullscreen, setNotifFullscreen] = useState(false);
  const [notifWidth, setNotifWidth] = useState(DEFAULT_NOTIF_WIDTH);
  const [navRailEnabled, setNavRailEnabled] = useState(true);
  const [messageFramesEnabled, setMessageFramesEnabled] = useState(true);
  const [autoScrollReplyEnabled, setAutoScrollReplyEnabled] = useState(true);
  const [toolDensity, setToolDensity] =
    useState<ToolDensity>(DEFAULT_TOOL_DENSITY);
  // Show the project sidepanel (toggled from the toolbar, persisted).
  const [sidepanelOpen, setSidepanelOpen] = useState(true);
  // Per-pane scrollback line cap, mirrored to the Rust backend.
  const [scrollbackLines, setScrollbackLines] = useState(
    SCROLLBACK_LINES_DEFAULT,
  );
  // The PREVIOUS session's tab snapshot, frozen at load: the on-demand
  // "restore previous session" target. Cleared once restored (one-shot).
  const [lastSession, setLastSession] = useState<SessionSnapshot | null>(null);
  // Restore that snapshot by itself at launch instead of waiting for the button.
  const [autoRestoreSession, setAutoRestoreSession] = useState(false);
  const [autoSwitchOnLimit, setAutoSwitchOnLimit] = useState(true);
  // Which machine new tabs open on (the sidebar's two-logo switch).
  const [newTabHost, setNewTabHost] = useState<Host>(LOCAL_HOST);
  // The pane the user focused inside each of the other machine's tabs (its
  // snapshot names its own): tab id → pane id.
  const [remoteFocus, setRemoteFocus] = useState<Record<string, string>>({});
  // Set at load when this launch should auto-restore; consumed once.
  const autoRestorePending = useRef(false);
  // Projects the launch-time restore is rebuilding: the empty-project
  // auto-spawn must not add a blank tab next to them. Cleared once it settles.
  const autoRestoringProjectIds = useRef<Set<string>>(new Set());
  // Modern-view message-type filters (session-only; default all visible).
  const [convFilters, setConvFilters] =
    useState<ConvFilters>(DEFAULT_CONV_FILTERS);
  const palette = useMemo(
    () => resolveActivePalette(paletteId, customPalette),
    [paletteId, customPalette],
  );
  const background = useMemo(
    () => resolveBackground(backgroundId),
    [backgroundId],
  );

  const [tabs, setTabs] = useState<Tab[]>([]);
  const [activeTabIdByProject, setActiveTabIdByProject] = useState<
    Record<string, string>
  >({});
  /** tabIds that have a pending bell. Cleared when the tab is activated. */
  const [bellTabs, setBellTabs] = useState<Record<string, true>>({});
  // Badge state is derived PURELY from each pane's own terminal title. Claude
  // Code stamps a status marker into the title (✳ = waiting for a message, a
  // spinner dot = working); a plain shell (or any non-Claude pane) has neither.
  // We deliberately do NOT use the backend cwd-watcher here: it maps state by
  // working directory (many-to-one), so a non-Claude terminal that merely
  // shares a folder with a Claude session inherited its state and showed a
  // phantom badge. The title is the only reliable per-pane signal, refined by
  // the hook's per-pane count of background tasks (keyed by the same pane id).
  const [backgroundTasks, setBackgroundTasks] = useState<
    Record<string, PaneBackground>
  >({});
  // A chat pane's rings come from its chat (the hook skips chat panes): a
  // pane map left by its terminal before the switch must not ring it.
  const chatRings = useChatNotify(tabs);
  // Claude's visuals are checked offscreen as they come, tab shown or not.
  useVisualProbe();
  const effectivePaneStates = useMemo(() => {
    const merged: Record<string, AgentStateValue> = {};
    for (const tab of tabs) {
      for (const [paneId, pane] of Object.entries(tab.panes)) {
        const fromTitle = stateFromTitle(pane.title);
        if (fromTitle) {
          const bg = pane.chat ? chatRings[paneId] : backgroundTasks[paneId];
          merged[paneId] = withSessionDone(
            withPendingVisual(
              withPendingQuestion(
                withBackgroundShells(
                  withBackgroundTasks(fromTitle, bg?.count ?? 0),
                  bg?.shells ?? 0,
                ),
                bg?.question ?? false,
              ),
              bg?.visual ?? false,
            ),
            bg?.done ?? false,
          );
        }
      }
    }
    return merged;
  }, [tabs, backgroundTasks, chatRings]);
  // The sidebar's « Mettre à jour »: a newer build is ready, and the sessions
  // a restart would cut off (this machine's tabs only).
  const updateReady = useUpdateReady(tabs, effectivePaneStates);
  // Sticky set of panes that have ever looked like a Claude Code session (a
  // status glyph in the terminal title — ✳ waiting, or a busy spinner). Once a
  // pane qualifies it stays flagged for the app session, so the bottom prompt
  // bar keeps showing even when Claude goes idle and the glyph disappears.
  // In-memory only (resets each launch; launching claude re-stamps a glyph).
  const [claudePaneIds, setClaudePaneIds] = useState<Set<string>>(
    () => new Set(),
  );
  useEffect(() => {
    setClaudePaneIds((prev) => {
      let next: Set<string> | null = null;
      for (const tab of tabs) {
        for (const [paneId, pane] of Object.entries(tab.panes)) {
          // A chat pane's glyph is its own: nothing may type into its shell,
          // even one that ran Claude in its terminal before the switch.
          if (pane.chat) {
            if (prev.has(paneId)) {
              if (!next) next = new Set(prev);
              next.delete(paneId);
            }
          } else if (!prev.has(paneId) && stateFromTitle(pane.title) !== null) {
            if (!next) next = new Set(prev);
            next.add(paneId);
          }
        }
      }
      return next ?? prev;
    });
  }, [tabs]);
  const [error, setError] = useState<string | null>(null);
  const [addOpen, setAddOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [projectMenu, setProjectMenu] = useState<ProjectMenuState | null>(null);
  const [workspaceMenu, setWorkspaceMenu] = useState<WorkspaceMenuState | null>(
    null,
  );
  const [paneMenu, setPaneMenu] = useState<PaneMenuState | null>(null);
  const [tabMenu, setTabMenu] = useState<TabMenuState | null>(null);
  const [sidebarTabMenu, setSidebarTabMenu] = useState<TabMenuState | null>(
    null,
  );
  const [renameTarget, setRenameTarget] = useState<Project | null>(null);
  const [colorTarget, setColorTarget] = useState<Project | null>(null);
  const [workspaceDialog, setWorkspaceDialog] = useState<
    { mode: "create" } | { mode: "rename"; workspace: Workspace } | null
  >(null);
  /** projectIds that have received real keyboard/paste input this app session.
   *  In-memory only (resets each launch). Drives the sidebar "Active" tab.
   *  Cleared for a project when its last tab closes (see closeTab). */
  const [activeInputProjectIds, setActiveInputProjectIds] = useState<
    Set<string>
  >(() => new Set());

  // paneId (= backend session_id) → tabId for fast routing of render/closed events.
  const paneToTab = useRef<Map<string, string>>(new Map());
  // paneId → when this webview spawned it (absent for panes reattached after
  // a reload). Read by the automatic switch on a usage limit.
  const paneBornAt = useRef<Map<string, number>>(new Map());
  // The open-chat listener below is subscribed once: it reads the projects
  // here, for a pane whose shell has not reported its folder yet.
  const projectsRef = useRef(projects);
  useEffect(() => {
    projectsRef.current = projects;
  }, [projects]);

  // Wrapper around the visible PaneTreeView. We measure it before spawning a
  // PTY so PowerShell starts at the right size — otherwise it boots at 120×30
  // and the first render lands on the wrong grid (visible only after the
  // ResizeObserver fires ~50ms later).
  const paneHostRef = useRef<HTMLDivElement>(null);

  const activeProject = useMemo(
    () => projects.find((p) => p.id === activeProjectId) ?? null,
    [projects, activeProjectId],
  );

  // ─── Claude accounts ───────────────────────────────────────────

  const accounts = useAccounts();
  // The API credits (key, Console balance) for the menu, a chat's banner
  // and its status bar.
  useCreditsPoll();
  // The local model's state for the menu, the toolbar's chip and a local
  // chat's lines.
  useLocalModelFeed();
  // Read at spawn time through a ref: the 15 s state refresh must not churn
  // the identity of every spawn callback.
  const currentAccountRef = useRef(MAIN_ACCOUNT_ID);
  const currentAccountId = accounts.state?.current ?? MAIN_ACCOUNT_ID;
  useEffect(() => {
    currentAccountRef.current = currentAccountId;
  }, [currentAccountId]);
  const accountMarks = useMemo(
    () => tabAccountMarks(tabs, accounts.state),
    [tabs, accounts.state],
  );

  // Mark a project as having received real user input this session. Called from
  // the terminal keydown/paste handlers via PaneTreeView's onUserInput.
  const markProjectInput = useCallback((projectId: string) => {
    setActiveInputProjectIds((prev) => {
      if (prev.has(projectId)) return prev;
      const next = new Set(prev);
      next.add(projectId);
      return next;
    });
  }, []);

  // Drag-reorder of the sidebar "Active" list: persist the new manual order
  // (`activeOrder`) for the reordered projects; saveState picks it up.
  const onReorderActive = useCallback((orderedIds: string[]) => {
    setProjects((prev) => applyActiveReorder(prev, orderedIds));
  }, []);

  // Tabs hidden from the sidebar "Active" list until the next launch (tab
  // right-click menu). In-memory only, like activeInputProjectIds.
  const [hiddenSidebarTabIds, setHiddenSidebarTabIds] = useState<
    ReadonlySet<string>
  >(() => new Set());
  // paneId → pending reveal of its tab, armed when its Claude starts waiting.
  const revealTimers = useRef<
    Map<string, { tabId: string; timer: ReturnType<typeof setTimeout> }>
  >(new Map());
  const hideSidebarTab = useCallback((tabId: string) => {
    // A turn that ended just before hiding must not bring the tab back.
    for (const [paneId, pending] of revealTimers.current) {
      if (pending.tabId !== tabId) continue;
      clearTimeout(pending.timer);
      revealTimers.current.delete(paneId);
    }
    setHiddenSidebarTabIds((prev) => new Set(prev).add(tabId));
  }, []);
  // Typing in a hidden tab lists it again.
  const revealSidebarTab = useCallback((tabId: string) => {
    setHiddenSidebarTabIds((prev) => {
      if (!prev.has(tabId)) return prev;
      const next = new Set(prev);
      next.delete(tabId);
      return next;
    });
  }, []);
  // (Claude finishing a turn in it does too: the effect after `displayPaneStates`.)
  useEffect(() => {
    const timers = revealTimers.current;
    return () => {
      for (const { timer } of timers.values()) clearTimeout(timer);
    };
  }, []);
  // Projects shown under the sidebar "Active" tab: received input this session
  // AND still have at least one open tab.
  const activeProjectIds = useMemo(
    () =>
      new Set(
        projects
          .filter(
            (p) =>
              activeInputProjectIds.has(p.id) &&
              tabs.some((t) => t.projectId === p.id),
          )
          .map((p) => p.id),
      ),
    [projects, activeInputProjectIds, tabs],
  );
  // Minus those whose tabs are all hidden: back under "Inactive".
  const sidebarActiveProjectIds = useMemo(
    () => visibleActiveProjectIds(activeProjectIds, tabs, hiddenSidebarTabIds),
    [activeProjectIds, tabs, hiddenSidebarTabIds],
  );

  // The other machine's tabs and projects, merged in for what is drawn
  // (sidebar, tab bar, panes). `tabs` stays this machine's own: the phone's
  // snapshot, the session save, the chats and the artifacts read it.
  const remote = useRemoteHost(projects);
  // Read by `focusPane` and `openPane`: `remote.tabs` is a new array at each
  // snapshot of the other machine, and the `focus-pane` listener must not
  // resubscribe at each (a popup's click would land in the gap).
  const remoteTabsRef = useRef(remote.tabs);
  useEffect(() => {
    remoteTabsRef.current = remote.tabs;
  }, [remote.tabs]);
  const peerState = usePeerState().state;
  // The other machine's tabs split, closed and resized from here; a split
  // dragged shows at once, the rest by that machine's next snapshot.
  const remoteLayout = useRemotePaneLayout(remote.tabs, pushToast);
  // What the sidebar and tab bar chip: this machine's tabs and the other's.
  const displayAccountMarks = useMemo(
    () =>
      Object.keys(remote.accountMarks).length === 0
        ? accountMarks
        : { ...remote.accountMarks, ...accountMarks },
    [remote.accountMarks, accountMarks],
  );
  // The panes the prompt bar shows for: this machine's and the other's.
  const displayClaudePaneIds = useMemo(
    () =>
      remote.claudePaneIds.size === 0
        ? claudePaneIds
        : new Set([...remote.claudePaneIds, ...claudePaneIds]),
    [remote.claudePaneIds, claudePaneIds],
  );

  // Alexis's tastes follow him from one machine to the other: each is declared
  // here once (its value and its setter, the page's own, so its effects run);
  // the user's changes are dated, and the other machine's newer ones come in
  // through the same setters, without a date of their own (`useSharedSettings`).
  // A new one also needs its validator (`validateSharedSetting`, src/store.ts).
  const [sleepAfterMs, changeSleepAfter] = useSleepAfter();
  const shared = useSharedSettings({
    loaded,
    peer: peerState,
    settings: {
      autoRestoreSession: {
        value: autoRestoreSession,
        set: setAutoRestoreSession,
      },
      autoScrollReplyEnabled: {
        value: autoScrollReplyEnabled,
        set: setAutoScrollReplyEnabled,
      },
      backgroundId: { value: backgroundId, set: setBackgroundId },
      customPalette: { value: customPalette, set: setCustomPalette },
      editorProtocol: { value: editorProtocol, set: setEditorProtocol },
      messageFramesEnabled: {
        value: messageFramesEnabled,
        set: setMessageFramesEnabled,
      },
      navRailEnabled: { value: navRailEnabled, set: setNavRailEnabled },
      notifFullscreen: { value: notifFullscreen, set: setNotifFullscreen },
      notifStyle: { value: notifStyle, set: setNotifStyle },
      notifWidth: { value: notifWidth, set: setNotifWidth },
      paletteId: { value: paletteId, set: setPaletteId },
      promptBarEnabled: { value: promptBarEnabled, set: setPromptBarEnabled },
      promptButtons: { value: promptButtons, set: setPromptButtons },
      scrollbackLines: { value: scrollbackLines, set: setScrollbackLines },
      sleepAfterMs: { value: sleepAfterMs, set: changeSleepAfter },
      toolDensity: { value: toolDensity, set: setToolDensity },
      toolbarButtons: { value: toolbarButtons, set: setToolbarButtons },
    },
  });
  const sharedDates = shared.dates;
  // The list of projects and workspaces, common to both machines. A project
  // the other machine deleted stays while a tab here needs it: open, or in
  // the session left to restore (one being opened holds it with `hold`).
  const keepProjectIds = useMemo(
    () =>
      new Set([
        ...tabs.map((t) => t.projectId),
        ...(lastSession?.tabs.map((t) => t.projectId) ?? []),
      ]),
    [tabs, lastSession],
  );
  const sharedProjects = useSharedProjects({
    loaded,
    projects: projectList,
    workspaces,
    setProjects,
    setWorkspaces,
    keepProjectIds,
    peer: peerState,
  });
  const loadProjectSync = sharedProjects.load;
  const removeShared = sharedProjects.remove;
  const holdProjects = sharedProjects.hold;
  const loadSettingDates = shared.loadDates;
  // What the settings dialog calls: the page's setter, then the date.
  const changeShared = shared.change;
  const sharedStamp = shared.stamp;
  // A button edit typed in the editor is applied at once here but dated only
  // when it ends (`final`), so the other machine never gets half a command.
  const changeToolbarButtons = useCallback(
    (next: ToolbarButton[], final = true) => {
      if (final) changeShared.toolbarButtons(next);
      else shared.draft.toolbarButtons(next);
    },
    [changeShared, shared.draft],
  );
  const changePromptButtons = useCallback(
    (next: ToolbarButton[], final = true) => {
      if (final) changeShared.promptButtons(next);
      else shared.draft.promptButtons(next);
    },
    [changeShared, shared.draft],
  );
  const settleToolbarButtons = useCallback(
    () => sharedStamp("toolbarButtons"),
    [sharedStamp],
  );
  const settlePromptButtons = useCallback(
    () => sharedStamp("promptButtons"),
    [sharedStamp],
  );
  const displayTabs = useMemo(
    () =>
      withFocusedPanes(
        mergeTabs(tabs, remoteLayout.tabs),
        remoteFocus,
        LOCAL_HOST,
      ),
    [tabs, remoteLayout.tabs, remoteFocus],
  );
  const allProjects = useMemo(
    () => sidebarProjects(projectList, remote.projects, LOCAL_HOST),
    [projectList, remote.projects],
  );
  const remoteProjectIds = useMemo(
    () => peerProjectIds(peerState),
    [peerState],
  );
  // The project on screen, one of the other machine's included.
  const shownProject = useMemo(
    () => allProjects.find((p) => p.id === activeProjectId) ?? null,
    [allProjects, activeProjectId],
  );
  const displayActiveProjectIds = useMemo(
    () =>
      remote.tabs.length === 0
        ? sidebarActiveProjectIds
        : visibleActiveProjectIds(
            withRemoteActive(activeProjectIds, remote.tabs),
            displayTabs,
            hiddenSidebarTabIds,
          ),
    [
      remote.tabs,
      sidebarActiveProjectIds,
      activeProjectIds,
      displayTabs,
      hiddenSidebarTabIds,
    ],
  );
  const visibleTabs = useMemo(
    () =>
      activeProjectId
        ? displayTabs.filter((t) => t.projectId === activeProjectId)
        : [],
    [displayTabs, activeProjectId],
  );
  // A greyed tab of the other machine is never the one shown.
  const activeTabId = activeProjectId
    ? shownTabId(
        visibleTabs,
        activeTabIdByProject[activeProjectId],
        remote.connected,
        LOCAL_HOST,
      )
    : null;
  const activePaneIdOfActiveTab = useMemo(() => {
    if (!activeTabId) return null;
    return displayTabs.find((t) => t.id === activeTabId)?.activePaneId ?? null;
  }, [displayTabs, activeTabId]);
  // The pane the toolbar's Chat / Terminal switches: the other machine's
  // too, switched over there (`onToggle`).
  const activeModePane = useMemo(() => {
    if (!activePaneIdOfActiveTab) return null;
    const tab = displayTabs.find((t) => t.id === activeTabId);
    return tab?.panes[activePaneIdOfActiveTab] ?? null;
  }, [displayTabs, activeTabId, activePaneIdOfActiveTab]);
  const terminalBlock = useTerminalBlock(
    activeModePane?.chat ? activeModePane.id : null,
  );
  // The bottom prompt bar only shows when the active pane is a (sticky) Claude
  // session — see `claudePaneIds`.
  const activePaneIsClaude =
    !!activePaneIdOfActiveTab &&
    displayClaudePaneIds.has(activePaneIdOfActiveTab);

  // A phone watching a pane resizes it to its own screen. Any click or key in
  // this window gives the desktop's size back: to the pane under the pointer,
  // else to the active one (the prompt bar and rail type there).
  const activePaneIdRef = useRef(activePaneIdOfActiveTab);
  useEffect(() => {
    activePaneIdRef.current = activePaneIdOfActiveTab;
  }, [activePaneIdOfActiveTab]);

  // claude.ai artifacts open in the panel of the tab whose pane printed the
  // link, or opened it through the pane's BROWSER (Claude Code publishing),
  // signed in to that pane's account. A link from an unknown pane
  // (conversation views) goes to the active tab and its active pane. Each
  // tab keeps its own artifacts until it closes or Arkadia restarts.
  const [artifacts, setArtifacts] = useState<ArtifactsByTab>({});
  const [artifactWidth, setArtifactWidth] = useState(0);
  // Source of truth for the handlers below, which outlive any render.
  const artifactsRef = useRef<ArtifactsByTab>({});
  // The sidebar and the phone ring the Claude panes of a tab whose artifact
  // panel is open.
  const badgePaneStates = useMemo(() => {
    let merged: Record<string, AgentStateValue> | null = null;
    for (const tab of tabs) {
      // A pane's Chrome alone is no artifact to look at.
      if (!hasPages(artifacts[tab.id])) continue;
      for (const paneId of Object.keys(tab.panes)) {
        const state = effectivePaneStates[paneId];
        if (!state) continue;
        merged ??= { ...effectivePaneStates };
        merged[paneId] = withOpenArtifact(state, true);
      }
    }
    return merged ?? effectivePaneStates;
  }, [tabs, artifacts, effectivePaneStates]);

  // What the sidebar rings: this machine's panes and the other's.
  const displayPaneStates = useMemo(
    () =>
      Object.keys(remote.paneAgentStates).length === 0
        ? badgePaneStates
        : { ...remote.paneAgentStates, ...badgePaneStates },
    [remote.paneAgentStates, badgePaneStates],
  );
  // A tab hidden from the sidebar « Actifs » list lists again when Claude
  // finishes a turn in it, once it has kept waiting for REVEAL_ON_WAITING_MS:
  // the other machine's tabs too, whose panes `paneToTab` does not hold.
  const prevPaneStatesRef = useRef(displayPaneStates);
  useEffect(() => {
    const prev = prevPaneStatesRef.current;
    prevPaneStatesRef.current = displayPaneStates;
    const timers = revealTimers.current;
    const { entered, left } = waitingTransitions(prev, displayPaneStates);
    for (const paneId of left) {
      clearTimeout(timers.get(paneId)?.timer);
      timers.delete(paneId);
    }
    for (const paneId of entered) {
      const tabId =
        paneToTab.current.get(paneId) ??
        remoteTabOfPane(remoteTabsRef.current, paneId)?.id;
      if (!tabId) continue;
      const timer = setTimeout(() => {
        timers.delete(paneId);
        revealSidebarTab(tabId);
      }, REVEAL_ON_WAITING_MS);
      timers.set(paneId, { tabId, timer });
    }
  }, [displayPaneStates, revealSidebarTab]);

  // The « Rappels » tab's badge and stamp: a new object only when the menu
  // would show something else, not every minute.
  const remindersSignal = useRemindersSignal(projects);

  // What the phone and the saved state know of the selection: this machine's.
  const selection = useMemo(
    () => localSelection(activeProjectId, activeTabIdByProject, projects, tabs),
    [activeProjectId, activeTabIdByProject, projects, tabs],
  );

  // Phone companion: the Rust server relays this picture of the desktop.
  const remoteSnapshotInput = useMemo(
    () => ({
      projects,
      workspaces,
      tabs,
      paneStates: badgePaneStates,
      activeProjectIds: sidebarActiveProjectIds,
      palette,
      toolbarButtons,
      promptButtons,
      promptBarEnabled,
      claudePaneIds,
      accountMarks,
      accounts: accounts.state,
      autoSwitch: autoSwitchOnLimit,
      toolDensity,
      activeProjectId: selection.activeProjectId,
      activeTabIdByProject: selection.activeTabIdByProject,
      reminders: remindersSignal,
      artifacts,
      sharedSettings: shared.payload,
      sharedProjects: sharedProjects.payload,
    }),
    [
      projects,
      workspaces,
      tabs,
      badgePaneStates,
      sidebarActiveProjectIds,
      palette,
      toolbarButtons,
      promptButtons,
      promptBarEnabled,
      claudePaneIds,
      accountMarks,
      accounts.state,
      autoSwitchOnLimit,
      toolDensity,
      selection,
      remindersSignal,
      artifacts,
      shared.payload,
      sharedProjects.payload,
    ],
  );
  useRemoteSnapshot(loaded, remoteSnapshotInput);

  const artifactSeq = useRef(0);
  const artifactTabsRef = useRef(tabs);
  const activeTabIdRef = useRef(activeTabId);
  useEffect(() => {
    artifactTabsRef.current = tabs;
    activeTabIdRef.current = activeTabId;
  }, [tabs, activeTabId]);
  // Applies a change and closes the native windows it dropped.
  const changeArtifacts = useCallback(
    (change: (state: ArtifactsByTab) => ArtifactChange) => {
      const result = change(artifactsRef.current);
      const { state, closed } = result;
      artifactsRef.current = state;
      setArtifacts(state);
      for (const key of closed) {
        void invoke("artifact_view_close", { key }).catch(() => {});
      }
      // The last iPhone tab gone (its cross, the panel's, its pane's or its
      // tab's close, here or on the Mac page): the simulator shuts down.
      if (closesLastSimulator(result)) {
        void invoke("simulator_shutdown").catch(() => {});
      }
    },
    [],
  );
  // A region of the artifact is on the clipboard: Alt+V (ESC v) pastes it in
  // the tab's Claude, as after Windows' snipping tool, and the cursor waits
  // there for the prompt.
  const pasteSnipInClaude = useCallback(() => {
    const local = artifactTabsRef.current.find(
      (t) => t.id === activeTabIdRef.current,
    );
    const tab =
      local ??
      remoteTabsRef.current.find((t) => t.id === activeTabIdRef.current);
    if (!tab) return;
    const paneId = snipTarget(
      tab.activePaneId,
      collectPaneIds(tab.tree),
      displayClaudePaneIds,
    );
    if (!paneId) {
      pushToast("info", "Capture copiée : aucun Claude dans cet onglet");
      return;
    }
    // Alt+V pastes the clipboard of the machine Claude runs on: the capture
    // is on this one. For the other machine's Claude it goes over, and its
    // path there is typed in.
    if (!local) {
      // The send may take a while: the keyboard goes to the pane only if
      // the tab and its active pane are still the ones shown and the user
      // did not go elsewhere meanwhile.
      const tabId = tab.id;
      const activeAtStart = activePaneIdRef.current;
      void pasteClipboardImage(paneId, pushToast).then((sent) => {
        if (!sent) {
          pushToast("error", "Aucune image dans le presse-papiers");
          return;
        }
        refocusPaneElement(
          paneId,
          () =>
            activeTabIdRef.current === tabId &&
            activePaneIdRef.current === activeAtStart,
        );
      });
      return;
    }
    focusPaneElement(paneId);
    void paneInvoke(paneId, "send_input", {
      sessionId: paneId,
      bytes: [0x1b, 0x76],
    }).catch(() => {});
  }, [displayClaudePaneIds, pushToast]);
  const onSnipFailed = useCallback(
    (message: string) => pushToast("error", `Capture impossible : ${message}`),
    [pushToast],
  );
  // A click only brings the artifact forward as it is; Claude publishing it
  // (BROWSER relay) reloads it (see `openArtifact`).
  const openArtifactFor = useCallback(
    (url: string, paneId: string | null, source: OpenSource = "click") => {
      const all = artifactTabsRef.current;
      const tab =
        (paneId
          ? all.find((t) =>
              Object.prototype.hasOwnProperty.call(t.panes, paneId),
            )
          : undefined) ?? all.find((t) => t.id === activeTabIdRef.current);
      if (!tab) return;
      const pane =
        tab.panes[
          paneId && Object.prototype.hasOwnProperty.call(tab.panes, paneId)
            ? paneId
            : tab.activePaneId
        ];
      changeArtifacts((state) =>
        openArtifact(
          state,
          tab.id,
          artifactPageUrl(url),
          // claude.ai's sign-in: a chat on the credits has none of its own.
          paneAccountId(subscriptionAccount(pane?.accountId)),
          () => {
            artifactSeq.current += 1;
            return `artifact-${artifactSeq.current}`;
          },
          source,
          pane?.id,
        ),
      );
    },
    [changeArtifacts],
  );
  // A reply sent from an artifact's page reaches Claude through a watcher
  // of its Claude Code: a chat asleep, or woken since, has none. Its server
  // is told, and says the reply to Claude itself when no one listens
  // (`chat-server/artifactWatch.ts`). A terminal's Claude keeps its own.
  // Once per opening: the signal is the page's to send as it pleases, and
  // the page it closes stays loaded (`shownArtifact`).
  const relayArtifactReply = useCallback((key: string) => {
    const item = shownArtifact(artifactsRef.current, key);
    const paneId = item?.fromPaneId;
    if (!item || !paneId || !chatServerLive(paneId)) return;
    const pane = artifactTabsRef.current.find((t) =>
      Object.prototype.hasOwnProperty.call(t.panes, paneId),
    )?.panes[paneId];
    if (!pane?.chat) return;
    void chatCommandFor(paneId, {
      type: "artifact_reply",
      chatId: paneId,
      url: item.url,
    }).catch(() => {});
  }, []);
  // A reload of this page forgets the panel: drop windows left from before.
  useEffect(() => {
    void invoke("artifact_view_close_all").catch(() => {});
  }, []);
  // A layer over the panel (dialog, menu, image viewer) hides the
  // artifact on screen. Tracked here, not in the panel, so it stays right
  // while a tab without artifacts is shown.
  const overlayOpen = useAnyOverlayOpen();
  useEffect(() => {
    void invoke("artifact_view_set_hidden", { hidden: overlayOpen }).catch(
      () => {},
    );
    void invoke("chrome_view_set_hidden", { hidden: overlayOpen }).catch(
      () => {},
    );
  }, [overlayOpen]);

  // A pane's Chrome window in the panel (`chrome_view.rs`). Claude in Chrome
  // asks for it before its tool calls (`chrome-request`, answered once the
  // window is ready); the globe asks for it too. Its tab comes forward by
  // itself once a tab of Claude's is in it (`chrome-ready`), never on its
  // launch page alone (12/11/2026), and the first time only: later calls
  // never take the panel back from what Alexis chose. Panes that got a
  // window: it closes with them.
  const chromePanes = useRef(new Set<string>());
  // Panes whose Chrome tab came forward by itself since this page loaded.
  const chromeShownOnce = useRef(new Set<string>());
  // Panes whose window holds a tab of Claude's (`chrome-ready`): no note
  // says Claude may work elsewhere, whatever a later steer found.
  const chromeReady = useRef(new Set<string>());
  // Panes whose Claude in Chrome drives the Mac's Chrome (lot 9d): that
  // browser's id. Their Chrome tab says so, pc1 shows no window for them.
  const chromeMac = useRef(new Map<string, string>());
  // Each pane's Chrome profile, as Arkadia's last answer named it: the
  // title of a tab on the Mac's Chrome, as pc1's window gives its own.
  const chromeProfiles = useRef(new Map<string, string>());
  // Bumped once the windows of before a page reload are known again.
  const [chromeKnown, setChromeKnown] = useState(0);
  // A reload of this page (watchdog repair) forgets the panel, not Rust:
  // nothing stays on screen, and the windows of before still close with
  // their pane.
  useEffect(() => {
    void invoke("chrome_view_hide").catch(() => {});
    invoke<string[]>("chrome_view_keys")
      .then((keys) => {
        for (const key of keys) {
          if (key.startsWith("chrome:")) {
            chromePanes.current.add(key.slice(7));
            setChromePane(key.slice(7), true);
          }
        }
        setChromeKnown((n) => n + 1);
      })
      .catch(() => {});
  }, []);
  const pushToastRef = useRef(pushToast);
  useEffect(() => {
    pushToastRef.current = pushToast;
  }, [pushToast]);
  const onChromeShown = useCallback(
    (key: string, shown: ChromeShown) =>
      changeArtifacts((state) => ({
        state: updateChrome(state, key, {
          title: `Chrome, ${shown.profile}`,
          ...(shown.steered || chromeReady.current.has(key.slice(7))
            ? {}
            : { note: CHROME_ELSEWHERE }),
        }),
        closed: [],
      })),
    [changeArtifacts],
  );
  useEffect(() => {
    const comeForwardOnce = (paneId: string) => {
      if (chromeShownOnce.current.has(paneId)) return;
      const owner = artifactTabsRef.current.find((t) =>
        Object.prototype.hasOwnProperty.call(t.panes, paneId),
      );
      if (!owner) return;
      chromeShownOnce.current.add(paneId);
      const accountId = paneAccountId(
        subscriptionAccount(owner.panes[paneId]?.accountId),
      );
      const macDevice = chromeMac.current.get(paneId);
      changeArtifacts((state) => ({
        state: showChrome(state, owner.id, paneId, accountId, macDevice),
        closed: [],
      }));
    };
    // Pane `paneId`'s Claude browses in the Mac's Chrome, browser `device`,
    // or back on pc1 (null): its tab says so, comes forward the first time
    // when `forward` (a live event, never a replayed one), and pc1's window
    // shows again once back. Another Arkadia's pane: nothing.
    const markChromeMac = (
      paneId: string,
      device: string | null,
      forward: boolean,
    ) => {
      // Unchanged: a terminal on the Mac says so at each Chrome call.
      if ((chromeMac.current.get(paneId) ?? null) === device) {
        if (device && forward) comeForwardOnce(paneId);
        return;
      }
      const owner = artifactTabsRef.current.find((t) =>
        Object.prototype.hasOwnProperty.call(t.panes, paneId),
      );
      if (!owner) return;
      if (device) chromeMac.current.set(paneId, device);
      else chromeMac.current.delete(paneId);
      chromePanes.current.add(paneId);
      if (device && forward) comeForwardOnce(paneId);
      const profile = chromeProfiles.current.get(paneId);
      changeArtifacts((state) => {
        const marked = setChromeMac(state, paneId, device);
        return {
          state:
            device && profile
              ? updateChrome(marked, chromeKey(paneId), {
                  title: `Chrome, ${profile}`,
                })
              : marked,
          closed: [],
        };
      });
    };
    const stops = [
      // `engaged`: a chat busy in Chrome keeps that machine's browser for
      // this call (its server says so, 15/12/2026); Rust prepares that one.
      subscribeStable<{ id: string; paneId: string; engaged?: ChromeTarget }>(
        listen,
        "chrome-request",
        ({ id, paneId, engaged }) => {
          const tab = artifactTabsRef.current.find((t) =>
            Object.prototype.hasOwnProperty.call(t.panes, paneId),
          );
          // Another Arkadia's pane (`tauri dev` shares the folder): its
          // own instance answers.
          if (!tab) return;
          const accountId = paneAccountId(
            subscriptionAccount(tab.panes[paneId]?.accountId),
          );
          const key = chromeKey(paneId);
          chromePanes.current.add(paneId);
          invoke<ChromeShown & { target?: ChromeTarget; macDeviceId?: string }>(
            "chrome_view_prepare",
            {
              id,
              key,
              account: accountId,
              engaged,
            },
          )
            .then((shown) => {
              chromeProfiles.current.set(paneId, shown.profile);
              const chat = Boolean(tab.panes[paneId]?.chat);
              // The Mac's Chrome (15/12/2026): no pc1 window opened. Since
              // 16/12/2026 this is a session of the Mac, on the Mac (or its
              // relay to pc1), or a pc1 session still engaged there; on
              // pc1 `deviceId` names pc1's browser only. The chip is not set
              // from here: a chat's server says where its session really is
              // (`chrome_browser`), its tab with it; a terminal has no chip,
              // its tab says « Mac » from Arkadia's answer, `macDeviceId`
              // (lot 9d).
              if (shown.target === "mac") {
                if (!chat && isChromeDevice(shown.macDeviceId)) {
                  markChromeMac(paneId, shown.macDeviceId, true);
                }
                return;
              }
              // A terminal back on pc1: its tab shows pc1's window again.
              if (!chat && chromeMac.current.has(paneId)) {
                markChromeMac(paneId, null, false);
              }
              // Not steered, Claude's tabs may land in another window: the
              // panel comes forward at once, its note says so. A chip on
              // « Chrome du Mac » stays until the chat's server says pc1.
              if (!shown.steered) {
                setChromePane(paneId, true);
                comeForwardOnce(paneId);
              }
              changeArtifacts((state) => ({
                state: updateChrome(state, key, {
                  title: `Chrome, ${shown.profile}`,
                  // Claude's group already in this window stays there.
                  ...(shown.steered || chromeReady.current.has(paneId)
                    ? {}
                    : { note: CHROME_ELSEWHERE }),
                }),
                closed: [],
              }));
            })
            .catch((e) =>
              pushToastRef.current("error", `Chrome : ${String(e)}`),
            );
        },
      ),
      // A tab of Claude's is in the pane's window, its launch tab gone.
      subscribeStable<{ key: string }>(listen, "chrome-ready", ({ key }) => {
        if (!key.startsWith("chrome:")) return;
        const paneId = key.slice(7);
        chromeReady.current.add(paneId);
        setChromePane(paneId, true);
        comeForwardOnce(paneId);
        changeArtifacts((state) => ({
          state: updateChrome(state, key, { note: null }),
          closed: [],
        }));
      }),
      // Closed in Chrome itself (Claude closed its last tab, Ctrl+Shift+W):
      // its tab leaves the panel, which closes when it held nothing else.
      // Still in the panel then, the pane's next window comes forward by
      // itself again, as the first one did.
      subscribeStable<{ key: string }>(listen, "chrome-closed", ({ key }) => {
        if (!key.startsWith("chrome:")) return;
        const paneId = key.slice(7);
        chromeReady.current.delete(paneId);
        setChromePane(paneId, false);
        // Its tab shows the Mac's Chrome: pc1's window closing leaves it.
        if (chromeMac.current.has(paneId)) return;
        const inPanel = Object.values(artifactsRef.current).some((t) =>
          t.items.some((i) => i.key === key),
        );
        if (inPanel) chromeShownOnce.current.delete(paneId);
        changeArtifacts((state) => closeArtifactByKey(state, key));
      }),
      // Where a chat's session really browses (a chat's id is its pane's):
      // its chip says « Chrome du Mac » from this alone. A replay sends the
      // latest only, after the chat's log, before `replayed`
      // (`chatReplaying`): it marks the tab, never brings it forward.
      subscribeEveryChat((event) => {
        if (event.type !== "chrome_browser") return;
        setChromePaneWhere(
          event.chatId,
          event.where,
          chromeReady.current.has(event.chatId),
        );
        // Its Chrome tab follows: on the Mac, marked with its browser (the
        // one known when the server named none); back on pc1, unmarked.
        const mark = chromeBrowserMark(
          event.where,
          event.deviceId,
          chromeMac.current.get(event.chatId),
          chatReplaying(event.chatId),
        );
        if (mark) markChromeMac(event.chatId, mark.device, mark.forward);
      }),
    ];
    return () => stops.forEach((stop) => stop());
  }, [changeArtifacts]);
  // macOS: pc1's sessions' Chrome windows, filmed in « Chrome de pc1 » tabs
  // of pc1's tabs (lot 10).
  const onPc1WindowRefused = useCallback(
    (message: string) => pushToastRef.current("error", message),
    [],
  );
  const togglePc1Chrome = usePc1ChromeTabs({
    enabled: isMacOS,
    remoteTabs: remote.tabs,
    artifactsRef,
    changeArtifacts,
    onRefused: onPc1WindowRefused,
  });
  // pc1: the Mac's globe on one of pc1's panes with no window
  // (`chrome_mirror_window`). Its window opens parked, never on this panel
  // nor in front: the Mac's « Chrome de pc1 » tab films it. A pane of
  // another Arkadia's, or gone: nothing.
  useEffect(() => {
    if (isMacOS) return;
    return subscribeStable<{ paneId: string }>(
      listen,
      "chrome-mirror-window",
      ({ paneId }) => {
        const tab = artifactTabsRef.current.find((t) =>
          Object.prototype.hasOwnProperty.call(t.panes, paneId),
        );
        if (!tab) return;
        const accountId = paneAccountId(
          subscriptionAccount(tab.panes[paneId]?.accountId),
        );
        // Closed with its pane, as the panel's.
        chromePanes.current.add(paneId);
        void invoke("chrome_view_open_parked", {
          key: chromeKey(paneId),
          account: accountId,
        }).catch(() => {});
      },
    );
  }, []);
  // Whatever closed a pane (its own close, its tab's, its project's), it
  // leaves `tabs`: its Chrome window closes then.
  useEffect(() => {
    // Before the saved tabs are back, every pane looks gone.
    if (!loaded || chromePanes.current.size === 0) return;
    const live = new Set(tabs.flatMap((t) => Object.keys(t.panes)));
    for (const paneId of [...chromePanes.current]) {
      if (live.has(paneId)) continue;
      chromePanes.current.delete(paneId);
      chromeReady.current.delete(paneId);
      chromeMac.current.delete(paneId);
      chromeProfiles.current.delete(paneId);
      setChromePaneState(paneId, "off");
      void invoke("chrome_view_close", { key: chromeKey(paneId) }).catch(
        () => {},
      );
      changeArtifacts((state) => closeArtifactByKey(state, chromeKey(paneId)));
    }
  }, [tabs, loaded, chromeKnown, changeArtifacts]);
  // The globe of the toolbar: the active pane's Chrome comes forward in the
  // panel (an empty window of its account when it has none), or leaves it.
  const toggleChromeOfPane = useCallback(
    (asked?: string) => {
      const all = artifactTabsRef.current;
      const tab = asked
        ? all.find((t) => Object.prototype.hasOwnProperty.call(t.panes, asked))
        : all.find((t) => t.id === activeTabIdRef.current);
      if (!tab) {
        // On the Mac, a pane of pc1's: its « Chrome de pc1 » tab (lot 10).
        const paneId = asked ?? activePaneIdRef.current;
        const owner = paneId
          ? remoteTabOfPane(remoteTabsRef.current, paneId)
          : null;
        if (owner && paneId) togglePc1Chrome(owner.id, paneId);
        return;
      }
      const paneId = asked ?? tab.activePaneId;
      const key = chromeKey(paneId);
      const current = artifactsRef.current[tab.id];
      const shown = current?.items.find((i) => i.key === key);
      // On screen: the globe hides it.
      if (current?.activeKey === key && shown && isChrome(shown)) {
        changeArtifacts((state) => closeArtifact(state, tab.id, key));
        return;
      }
      chromePanes.current.add(paneId);
      const accountId = paneAccountId(
        subscriptionAccount(tab.panes[paneId]?.accountId),
      );
      const macDevice = chromeMac.current.get(paneId);
      const profile = chromeProfiles.current.get(paneId);
      changeArtifacts((state) => {
        const added = showChrome(state, tab.id, paneId, accountId, macDevice);
        // No pc1 window names its profile: the tab is titled from here.
        return {
          state:
            macDevice && profile
              ? updateChrome(added, key, { title: `Chrome, ${profile}` })
              : added,
          closed: [],
        };
      });
    },
    [changeArtifacts, togglePc1Chrome],
  );
  const toggleChromePanel = useCallback(
    () => toggleChromeOfPane(),
    [toggleChromeOfPane],
  );
  // The « Chrome » chip under a chat's input (`chat-chrome-chip.tsx`).
  useEffect(() => {
    setChromeToggler(toggleChromeOfPane);
    return () => setChromeToggler(null);
  }, [toggleChromeOfPane]);
  // OpenCLI's window (X and Reddit) in an « X / Reddit » tab of the panel.
  const onOpenCliError = useCallback(
    (message: string) => pushToastRef.current("error", message),
    [],
  );
  const opencliOwner = useOpenCliPanel(
    tabs,
    loaded,
    artifactTabsRef,
    changeArtifacts,
    onOpenCliError,
  );
  // The Mac's iOS simulator in an « iPhone » tab of the panel.
  useSimulatorPanel(tabs, loaded, artifactTabsRef, changeArtifacts);
  useEffect(() => {
    setArtifactOpener(openArtifactFor);
    return () => setArtifactOpener(null);
  }, [openArtifactFor]);
  useEffect(() => {
    let cancelled = false;
    const unlisteners: UnlistenFn[] = [];
    const keep = (fn: UnlistenFn) => {
      if (cancelled) fn();
      else unlisteners.push(fn);
    };
    void listen<{ paneId: string; url: string }>("artifact-open-request", (e) =>
      openArtifactFor(
        e.payload.url,
        e.payload.paneId,
        isRepublish(e.payload.url) ? "republish" : "publish",
      ),
    ).then(keep);
    // The artifact's reply went to Claude (`artifact_view.rs`'s bridge): its
    // chat is told, and it leaves the panel, parked like any closed artifact.
    void listen<string>("artifact-sent", (e) => {
      relayArtifactReply(e.payload);
      changeArtifacts((state) => closeArtifactByKey(state, e.payload));
    }).then(keep);
    void listen<{ key: string; title: string; url?: string }>(
      "artifact-title",
      (e) =>
        changeArtifacts((state) => {
          // Kept by link too: the chat's card names the artifact with it;
          // only while the panel shows that artifact's own page.
          for (const current of Object.values(state)) {
            const item = [...current.items, current.parked].find(
              (i) => i?.key === e.payload.key,
            );
            const id = item && artifactId(item.url);
            if (item && id && e.payload.url && artifactId(e.payload.url) === id)
              rememberArtifactTitle(item.url, e.payload.title);
          }
          return {
            state: setArtifactTitle(state, e.payload.key, e.payload.title),
            closed: [],
          };
        }),
    ).then(keep);
    return () => {
      cancelled = true;
      for (const fn of unlisteners) fn();
    };
  }, [openArtifactFor, changeArtifacts, relayArtifactReply]);
  // A chat's first publish opens in its tab's panel, as Claude Code opens a
  // terminal's (`publishedArtifact`). A replay's is old news.
  useEffect(
    () =>
      subscribeEveryChat((event) => {
        if (event.type !== "sdk") return;
        if (!isLiveEvent(event, chatReplaying(event.chatId), Date.now()))
          return;
        const url = publishedArtifact(event.message);
        if (url) openArtifactFor(url, event.chatId, "publish");
      }),
    [openArtifactFor],
  );
  useReclaimSize(activePaneIdRef);
  // The click that switches tabs reclaims the tab being left: the one being
  // shown, hidden while the phone resized it, takes its size back here.
  useEffect(() => {
    const paneId = activePaneIdOfActiveTab;
    const size = paneId ? sizeToReclaim(paneId) : null;
    if (paneId && size)
      void paneInvoke(paneId, "resize_terminal", {
        sessionId: paneId,
        ...size,
      }).catch(() => {});
  }, [activePaneIdOfActiveTab]);

  // Focus the active pane when tabs/panes switch so the user can type
  // immediately. The Terminal/TerminalWebGPU components only focus on their
  // own `isActive` change, which doesn't fire on tab switches (panes in the
  // newly-revealed tab kept their `isActive` flag from before).
  // requestAnimationFrame defers the focus until after the visibility
  // transition (display:hidden → visible) settles.
  useEffect(() => {
    if (!activePaneIdOfActiveTab) return;
    const raf = requestAnimationFrame(() => {
      const el = document.querySelector<HTMLElement>(
        `[data-pane-id="${activePaneIdOfActiveTab}"]`,
      );
      el?.focus();
    });
    return () => cancelAnimationFrame(raf);
  }, [activeTabId, activePaneIdOfActiveTab]);

  // Hand the keyboard back to the terminal (e.g. after a prompt-bar button).
  // rAF defers until the layout settles.
  const focusActivePane = useCallback(() => {
    if (!activePaneIdOfActiveTab) return;
    focusPaneElement(activePaneIdOfActiveTab);
  }, [activePaneIdOfActiveTab]);

  // Refocus the active pane when the OS window regains focus (alt-tab,
  // taskbar click), so the user can type into Claude Code (or whatever is
  // running in the terminal) without having to click the pane first.
  useEffect(() => {
    let unlisten: UnlistenFn | undefined;
    let cancelled = false;

    void getCurrentWindow()
      .onFocusChanged(({ payload: focused }) => {
        if (!focused) return;
        const active = document.activeElement;
        if (active && active !== document.body && active.tagName !== "HTML") {
          if (active.hasAttribute("data-pane-id")) return;
          if (active.closest('[role="dialog"], [data-radix-portal]')) return;
        }
        requestAnimationFrame(() => {
          if (!activePaneIdOfActiveTab) return;
          // A click that brought the window back (say from the artifact
          // panel) may have focused a field meanwhile: leave it there.
          const now = document.activeElement;
          if (
            now &&
            now !== document.body &&
            now.tagName !== "HTML" &&
            !now.hasAttribute("data-pane-id")
          )
            return;
          const el = document.querySelector<HTMLElement>(
            `[data-pane-id="${activePaneIdOfActiveTab}"]`,
          );
          el?.focus();
        });
      })
      .then((fn) => {
        if (cancelled) fn();
        else unlisten = fn;
      });

    return () => {
      cancelled = true;
      unlisten?.();
    };
  }, [activePaneIdOfActiveTab]);

  // ─── Liveness ───────────────────────────────────────────────────

  // Proof of life for the Rust watchdog. When the WebGPU renderer deadlocks the
  // GPU channel this timer stops firing along with the rest of the main thread,
  // which is precisely the signal it waits for to repair the window from
  // outside — nothing in here could do it (see src-tauri/src/uiwatch.rs).
  useEffect(() => {
    const id = window.setInterval(() => {
      void invoke("ui_heartbeat").catch(() => {});
    }, 1000);
    return () => window.clearInterval(id);
  }, []);

  // ─── Persistence ────────────────────────────────────────────────

  useEffect(() => {
    let cancelled = false;
    loadState()
      .then(async (state) => {
        if (cancelled) return;
        setProjects(state.projects);
        setWorkspaces(state.workspaces);
        setActiveProjectId(state.activeProjectId);
        setToolbarButtons(state.toolbarButtons);
        setPromptButtons(state.promptButtons);
        setPromptBarEnabled(state.promptBarEnabled);
        setFont(state.font);
        setPaletteId(state.paletteId);
        setBackgroundId(state.backgroundId);
        setUseWebGPU(state.useWebGPU);
        setCustomPalette(state.customPalette);
        setEditorProtocol(state.editorProtocol);
        setNotifStyle(state.notifStyle);
        setNotifFullscreen(state.notifFullscreen);
        setNotifWidth(state.notifWidth);
        setNavRailEnabled(state.navRailEnabled);
        setMessageFramesEnabled(state.messageFramesEnabled);
        setAutoScrollReplyEnabled(state.autoScrollReplyEnabled);
        setToolDensity(state.toolDensity);
        setSidepanelOpen(state.sidepanelOpen);
        setScrollbackLines(state.scrollbackLines);
        setAutoRestoreSession(state.autoRestoreSession);
        setAutoSwitchOnLimit(state.autoSwitchOnLimit);
        setNewTabHost(state.newTabHost);
        loadSettingDates(seedFirstSync(state.sharedSettingDates, isMacOS));
        loadProjectSync(state.projects, state.workspaces, state.projectSync);

        // The Rust side outlives a webview reload — the freeze watchdog forces
        // one — and pane ids ARE its session ids, so the tabs are rebuilt on
        // the PTYs still running: scrollback and inferior processes come back
        // untouched, and no session is left orphaned emitting frames nobody
        // reads. After a real relaunch the list is empty and the snapshot falls
        // through to the manual "restore" button, unchanged.
        let liveIdsFailed = false;
        const liveIds = await invoke<string[]>("list_live_panes").catch(() => {
          liveIdsFailed = true;
          return [] as string[];
        });
        if (cancelled) return;
        const plan = planReattach(state.sessionSnapshot, liveIds, (id) => {
          const draft = getDraft(id);
          return draft.text.trim() !== "" || draft.images.length > 0;
        });
        if (plan.tabs.length > 0) {
          const rebuilt: Tab[] = [];
          const activeByProject: Record<string, string> = {};
          const claude = new Set<string>();
          const touched = new Set<string>();
          for (const t of plan.tabs) {
            const tabId = newTabId();
            const panes: Record<string, PaneState> = {};
            for (const pane of t.panes) {
              paneToTab.current.set(pane.id, tabId);
              panes[pane.id] = pane;
            }
            rebuilt.push({
              id: tabId,
              projectId: t.projectId,
              tree: t.tree,
              activePaneId: t.activePaneId,
              panes,
            });
            activeByProject[t.projectId] = tabId;
            for (const id of t.claudePaneIds) claude.add(id);
            touched.add(t.projectId);
          }
          setTabs(rebuilt);
          setActiveTabIdByProject((prev) => ({ ...prev, ...activeByProject }));
          setClaudePaneIds((prev) => new Set([...prev, ...claude]));
          // These projects were in use a second ago: keep them in the sidebar
          // "Active" list without waiting for a fresh keystroke.
          setActiveInputProjectIds((prev) => new Set([...prev, ...touched]));
        }
        setLastSession(plan.leftover);
        // Only on a real relaunch: after a webview reload the live tabs came
        // back above, and the leftover is tabs whose shells died.
        // A failed lookup could hide live tabs: never auto-resume over them.
        // Never in a `tauri dev` copy: it runs beside the daily instance and
        // would start its Claude sessions a second time.
        autoRestorePending.current =
          !import.meta.env.DEV &&
          state.autoRestoreSession &&
          !liveIdsFailed &&
          liveIds.length === 0;
        traceSession(
          `load: ${state.sessionSnapshot?.tabs.length ?? 0} tab(s) saved, ` +
            `${liveIdsFailed ? "live panes unknown" : `${liveIds.length} live pane(s)`}, ` +
            `${plan.tabs.length} reattached, ${plan.leftover?.tabs.length ?? 0} to restore, ` +
            `auto-restore ${autoRestorePending.current ? "on" : "off"}, ` +
            `project shown ${state.activeProjectId ?? "none"}`,
        );
        setLoaded(true);
      })
      .catch((e) => {
        if (cancelled) return;
        setError(`failed to load store: ${String(e)}`);
        setLoaded(true);
      });
    return () => {
      cancelled = true;
    };
  }, [loadSettingDates, loadProjectSync]);

  useEffect(() => {
    if (!loaded) return;
    const t = setTimeout(() => {
      void saveState({
        projects: projectList,
        workspaces,
        activeProjectId: selection.activeProjectId,
        toolbarButtons,
        promptButtons,
        promptBarEnabled,
        font,
        paletteId,
        backgroundId,
        useWebGPU,
        customPalette,
        editorProtocol,
        notifStyle,
        notifFullscreen,
        notifWidth,
        navRailEnabled,
        messageFramesEnabled,
        autoScrollReplyEnabled,
        toolDensity,
        sidepanelOpen,
        scrollbackLines,
        sessionSnapshot: buildSessionSnapshot(tabs, claudePaneIds, Date.now()),
        autoRestoreSession,
        autoSwitchOnLimit,
        newTabHost,
        sharedSettingDates: sharedDates,
        projectSync: sharedProjects.sync,
      });
    }, 500);
    return () => clearTimeout(t);
  }, [
    loaded,
    projectList,
    workspaces,
    selection.activeProjectId,
    toolbarButtons,
    promptButtons,
    promptBarEnabled,
    font,
    paletteId,
    backgroundId,
    useWebGPU,
    customPalette,
    editorProtocol,
    notifStyle,
    notifFullscreen,
    notifWidth,
    navRailEnabled,
    messageFramesEnabled,
    autoScrollReplyEnabled,
    toolDensity,
    sidepanelOpen,
    scrollbackLines,
    tabs,
    claudePaneIds,
    autoRestoreSession,
    autoSwitchOnLimit,
    newTabHost,
    sharedDates,
    sharedProjects.sync,
  ]);

  // The notification is triggered by the Rust backend, so mirror its style and
  // fullscreen-override settings there.
  useEffect(() => {
    if (!loaded) return;
    void invoke("popup_set_style", { style: notifStyle }).catch(() => {});
  }, [loaded, notifStyle]);

  // Scrollback cap lives in the Rust terminal state: applied to new PTYs and,
  // on change, to every live session (with immediate eviction).
  useEffect(() => {
    if (!loaded) return;
    void invoke("set_scrollback_cap", { lines: scrollbackLines }).catch(
      () => {},
    );
  }, [loaded, scrollbackLines]);

  useEffect(() => {
    if (!loaded) return;
    void invoke("popup_set_fullscreen", { enabled: notifFullscreen }).catch(
      () => {},
    );
  }, [loaded, notifFullscreen]);

  useEffect(() => {
    if (!loaded) return;
    void invoke("popup_set_notif_width", { width: notifWidth }).catch(() => {});
  }, [loaded, notifWidth]);

  // Register each pane's Arkadia project name with the backend so the compact
  // notification can label "project · tab" (the backend only knows cwds). Pushed
  // only when the mapping actually changes — pane titles churn far more often
  // than which project a pane belongs to.
  const paneProjectsRef = useRef("");
  useEffect(() => {
    if (!loaded) return;
    const nameById = new Map(projects.map((p) => [p.id, p.name]));
    const entries = tabs.flatMap((tab) => {
      const projectName = nameById.get(tab.projectId) ?? "";
      return Object.keys(tab.panes).map((paneId) => ({ paneId, projectName }));
    });
    const key = JSON.stringify(entries);
    if (key === paneProjectsRef.current) return;
    paneProjectsRef.current = key;
    void invoke("set_pane_projects", { entries }).catch(() => {});
  }, [loaded, tabs, projects]);

  // The terminal auto-scroll is also driven by the backend (off the hook), so
  // mirror its on/off setting there too.
  useEffect(() => {
    if (!loaded) return;
    void invoke("popup_set_auto_scroll", {
      enabled: autoScrollReplyEnabled,
    }).catch(() => {});
  }, [loaded, autoScrollReplyEnabled]);

  // ─── Pane / tab spawning ────────────────────────────────────────

  // Measures the wrapper that will host the new pane, so the PTY boots at the
  // real grid size. Falls back to COLS/ROWS when no host is laid out yet (e.g.
  // a tab is spawned before any project pane host is mounted).
  const measureSpawnSize = useCallback((): { cols: number; rows: number } => {
    const el = paneHostRef.current;
    if (!el) return { cols: COLS, rows: ROWS };
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return { cols: COLS, rows: ROWS };
    const cell = measureCellSize(font.family, font.size);
    const PADDING_TOTAL = 24; // mirrors Terminal/TerminalWebGPU p-3
    const cols = Math.max(
      20,
      Math.floor((rect.width - PADDING_TOTAL) / cell.width),
    );
    const rows = Math.max(
      5,
      Math.floor((rect.height - PADDING_TOTAL) / cell.height),
    );
    return { cols, rows };
  }, [font.family, font.size]);

  const spawnPane = useCallback(
    async (
      cwd: string,
      initCommand?: string,
      /** Claude account of the pane; undefined = main account. */
      accountId?: string,
    ): Promise<string | null> => {
      const { cols, rows } = measureSpawnSize();
      try {
        const sessionId = await invoke<string>("spawn_terminal", {
          cwd,
          cols,
          rows,
          // Tauri v2 maps this camelCase key to the Rust `init_command` param.
          initCommand,
          accountId,
        });
        paneBornAt.current.set(sessionId, Date.now());
        return sessionId;
      } catch (e) {
        setError(String(e));
        traceSession(`spawn failed in ${cwd}: ${String(e)}`);
        return null;
      }
    },
    [measureSpawnSize],
  );

  const spawnTabFor = useCallback(
    async (
      project: Project,
      initCommand?: string,
      /** Start the pane here instead of the project root — a resumed session
       *  must run in its own cwd, which may be a subfolder of the project. */
      cwd?: string,
      /** Defaults to the account currently selected for new tabs. Its
       *  terminal runs on a subscription, a chat started on the tab on
       *  `chatAccount`: the local model serves chats only (`newTabAccounts`). */
      accountId: string = currentAccountRef.current,
      /** False from the phone: the desktop keeps showing its current tab
       *  (the new one only becomes the project's tab if it had none). */
      activate = true,
      /** Fixed name for the tab, shown instead of its terminal's title. */
      label?: string,
    ): Promise<{
      tabId: string;
      paneId: string;
      chatAccount: string;
    } | null> => {
      const { terminal, chat: chatAccount } = newTabAccounts(accountId);
      const paneAccount = terminal === MAIN_ACCOUNT_ID ? undefined : terminal;
      // A project the other machine deletes meanwhile stays for this tab.
      const release = holdProjects([project.id]);
      let paneId: string | null;
      try {
        paneId = await spawnPane(cwd ?? project.path, initCommand, paneAccount);
      } finally {
        release();
      }
      if (!paneId) return null;
      const tabId = newTabId();
      paneToTab.current.set(paneId, tabId);
      const pane: PaneState = {
        id: paneId,
        title: project.name,
        ...(label ? { label } : {}),
        cwd: null,
        accountId: paneAccount,
      };
      const tab: Tab = {
        id: tabId,
        projectId: project.id,
        tree: { kind: "leaf", paneId },
        activePaneId: paneId,
        panes: { [paneId]: pane },
      };
      setTabs((prev) => [...prev, tab]);
      setActiveTabIdByProject((prev) =>
        activate || !prev[project.id] ? { ...prev, [project.id]: tabId } : prev,
      );
      return { tabId, paneId, chatAccount };
    },
    [spawnPane, holdProjects],
  );

  // ─── Session restore ───────────────────────────────────────────

  // Rebuilds the previous session's tabs (splits, cwds) on demand; panes that
  // ran Claude relaunch it with `ccd --resume` on their old conversation
  // (resolved from the on-disk pane map via the SAVED pane id). One-shot:
  // consumed on first use, best-effort per tab.
  const reopenTabs = useCallback(
    async (snap: SessionSnapshot) => {
      let restored = 0;
      const taken = new Set<string>();
      for (const st of snap.tabs) {
        const project = projects.find((p) => p.id === st.projectId);
        if (!project) {
          traceSession(`restore: tab of ${st.projectId} skipped, no project`);
          continue;
        }
        const newIds: string[] = [];
        const chats: (PaneChat | undefined)[] = [];
        for (const p of st.panes) {
          let init: string | undefined;
          let chat: PaneChat | undefined;
          if (p.wasClaude) {
            // A chat pane reopens as a chat, on its own session: its pane
            // map names its old terminal's.
            const sid = p.chat
              ? null
              : await invoke<string | null>("pane_session_id", {
                  paneId: p.paneId,
                }).catch(() => null);
            ({ chat, init } = restoredLaunch(p.chat, sid, taken));
          }
          const paneId = await spawnPane(
            p.cwd ?? project.path,
            init,
            p.accountId,
          );
          traceSession(
            `restore: ${project.name} pane ${p.paneId} (${chatTrace(p.chat)}) ` +
              `-> ${paneId ?? "spawn failed"} (${chatTrace(chat)}) ` +
              `on ${p.accountId ?? "main"}`,
          );
          if (!paneId) break;
          newIds.push(paneId);
          chats.push(chat);
        }
        if (newIds.length !== st.panes.length) continue;
        const tabId = newTabId();
        const panes: Record<string, PaneState> = {};
        newIds.forEach((id, i) => {
          paneToTab.current.set(id, tabId);
          // A chat's unsent input, kept on disk, follows it to its new id.
          if (chats[i]) moveDraft(st.panes[i].paneId, id);
          panes[id] = {
            id,
            // A restored chat is at rest until it says otherwise.
            title: chats[i]
              ? paneChatTitle(
                  chats[i],
                  IDLE_CHAT,
                  chatLabelOf(st.panes[i].title) ||
                    st.panes[i].title ||
                    project.name,
                )
              : st.panes[i].title || project.name,
            cwd: null,
            // A terminal saved on the local model runs on main (Rust's
            // `prepare_launch`): it says so, and a chat it turns into too.
            accountId: paneRunAccount(st.panes[i].accountId, !!chats[i]),
            ...(chats[i] ? { chat: chats[i] } : {}),
          };
        });
        const tab: Tab = {
          id: tabId,
          projectId: st.projectId,
          tree: materializeTree(st.tree, newIds),
          activePaneId: newIds[st.activePane] ?? newIds[0],
          panes,
        };
        setTabs((prev) => [...prev, tab]);
        setActiveTabIdByProject((prev) => ({ ...prev, [st.projectId]: tabId }));
        // A restored project was in use last session: surface it in the sidebar
        // "Active" tab right away, without waiting for a first keystroke.
        markProjectInput(st.projectId);
        restored++;
      }
      pushToast(
        restored > 0 ? "info" : "error",
        restored > 0
          ? `⟳ ${restored} onglet${restored > 1 ? "s" : ""} restauré${restored > 1 ? "s" : ""}`
          : "rien à restaurer (projets disparus ?)",
      );
    },
    [projects, spawnPane, pushToast, markProjectInput],
  );

  const restoreLastSession = useCallback(async () => {
    const snap = lastSession;
    if (!snap) return;
    setLastSession(null);
    // Its projects stay while their tabs reopen, deleted meanwhile or not.
    const release = holdProjects(snap.tabs.map((t) => t.projectId));
    try {
      await reopenTabs(snap);
    } finally {
      release();
    }
  }, [lastSession, holdProjects, reopenTabs]);

  // Launch-time auto-restore (opt-in setting): same path as the button.
  useEffect(() => {
    if (!loaded || !autoRestorePending.current) return;
    autoRestorePending.current = false;
    if (!lastSession || lastSession.tabs.length === 0) return;
    const restoring = autoRestoringProjectIds.current;
    for (const t of lastSession.tabs) restoring.add(t.projectId);
    void restoreLastSession().finally(() => restoring.clear());
  }, [loaded, lastSession, restoreLastSession]);

  // ─── Sessions overlay (browse / resume any past conversation) ──

  const [sessionsOpen, setSessionsOpen] = useState(false);
  // The conversation the overlay opens on (« Ouvrir » on a launched reminder),
  // when its list may not hold it; null for « Sessions récentes ».
  const [sessionsFocus, setSessionsFocus] = useState<ClaudeSession | null>(
    null,
  );
  const openSessionPreview = useCallback((session: ClaudeSession) => {
    setSessionsFocus(session);
    setSessionsOpen(true);
  }, []);
  const closeSessions = useCallback(() => {
    setSessionsOpen(false);
    setSessionsFocus(null);
  }, []);
  // Read-only transcript shown directly in the main terminal area. Its message
  // body is parsed only after the user clicks a lightweight sidebar index row.
  const [sessionPreview, setSessionPreview] = useState<ClaudeSession | null>(
    null,
  );
  // Claude session id → the pane already running it, so the overlay offers
  // "go to the tab" instead of starting a second Claude on one transcript.
  const [livePaneBySession, setLivePaneBySession] = useState<
    Record<string, string>
  >({});

  // Rebuilt on each open: panes come and go while the overlay is closed.
  useEffect(() => {
    if (!sessionsOpen) return;
    let cancelled = false;
    void livePanesBySession(tabs).then((map) => {
      if (!cancelled) setLivePaneBySession(map);
    });
    return () => {
      cancelled = true;
    };
  }, [sessionsOpen, tabs]);

  /**
   * What resuming a past conversation as a chat needs from further down (the
   * chat panes' hook, `revealPane`), set once they exist.
   */
  const chatResumeRef = useRef<{
    holding: (sessionId: string) => Promise<string | null>;
    reveal: (paneId: string) => void;
    start: (paneId: string, chat: PaneChat, accountId?: string) => void;
  } | null>(null);

  // Reopens a past conversation: a tab in the project that owns its folder
  // (created on the spot when none does), with the pane started in the
  // session's own cwd — `--resume` only finds a transcript under the project
  // directory encoded from the *current* cwd.
  const resumeSession = useCallback(
    async (
      session: ClaudeSession,
      /** False from the phone: the desktop view stays where it is. */
      activate = true,
      /** False for a client that reads terminals only (the old web page). */
      asChat = true,
    ) => {
      // Never two Claude Code on one session (/resume's rule, `paneHolding`).
      const chats = chatResumeRef.current;
      if (chats) {
        const held = await chats.holding(session.id);
        const heldTab = held ? paneToTab.current.get(held) : undefined;
        if (held && heldTab) {
          if (activate) chats.reveal(held);
          pushToast("info", "Conversation déjà ouverte : voici son onglet");
          return { tabId: heldTab, paneId: held };
        }
      }
      const target = resolveProjectTarget(projects, session.cwd);
      let project: Project | undefined;
      if (target.kind === "existing") {
        project = projects.find((p) => p.id === target.projectId);
      } else {
        const parent = parentOf(projects, target.path);
        project = {
          id: newProjectId(),
          name: target.name,
          path: target.path,
          color: parent?.color ?? "#a8a8a8",
          order: projectList.length,
          workspaceId: parent?.workspaceId ?? null,
        };
        setProjects((prev) => [...prev, project as Project]);
      }
      if (!project) return null;
      const chat = asChat ? chats : null;
      // `ccd` is the user's pwsh alias for Claude (skip-permissions + effort)
      // and forwards its args, so --resume passes straight through.
      const spawned = await spawnTabFor(
        project,
        chat ? undefined : `ccd --resume ${session.id}`,
        session.cwd,
        undefined,
        activate,
      );
      if (!spawned) return null;
      // Resuming a Claude Code session from the Sessions overlay must never
      // route to Antigravity (its session IDs are incompatible).
      if (chat) {
        chat.start(
          spawned.paneId,
          { cwd: session.cwd, resume: session.id },
          claudeChatAccount(spawned.chatAccount),
        );
      }
      if (activate) setActiveProjectId(project.id);
      // The project is where the user is about to work: surface it in the
      // sidebar's "Active" list now, not on the first keystroke.
      markProjectInput(project.id);
      pushToast("info", `⟳ ${session.title}`);
      return spawned;
    },
    [projects, projectList, spawnTabFor, markProjectInput, pushToast],
  );

  // ─── Account login ─────────────────────────────────────────────

  // Signs an account in from a fresh tab on that account, then starts Claude
  // there once the browser login succeeds.
  const loginAccount = useCallback(
    async (accountId: string): Promise<boolean> => {
      if (!activeProject) {
        pushToast(
          "error",
          "ouvre d'abord un projet pour y lancer la connexion",
        );
        return false;
      }
      const spawned = await spawnTabFor(
        activeProject,
        // pwsh on Windows, zsh on the Mac.
        isMacOS
          ? "claude auth login && ccd"
          : "claude auth login; if ($?) { ccd }",
        undefined,
        accountId,
      );
      if (!spawned) return false;
      markProjectInput(activeProject.id);
      return true;
    },
    [activeProject, spawnTabFor, markProjectInput, pushToast],
  );

  // The new account becomes current only once its login tab is really open:
  // an aborted add is rolled back instead of leaving new tabs signed out.
  const addAccount = useCallback(async () => {
    if (!activeProject) {
      pushToast("error", "ouvre d'abord un projet pour y lancer la connexion");
      return;
    }
    const id = await accounts.add();
    if (!id) return;
    if (await loginAccount(id)) await accounts.setCurrent(id);
    else await accounts.remove(id);
  }, [accounts, activeProject, loginAccount, pushToast]);

  // Open panes per account: an account still running somewhere cannot be
  // removed (its config dir would vanish under the live Claude sessions).
  const openPanesByAccount = useMemo(() => {
    const counts: Record<string, number> = {};
    for (const tab of tabs) {
      for (const pane of Object.values(tab.panes)) {
        const id = pane.accountId ?? MAIN_ACCOUNT_ID;
        counts[id] = (counts[id] ?? 0) + 1;
      }
    }
    return counts;
  }, [tabs]);

  // ─── Closing ───────────────────────────────────────────────────

  const closeTab = useCallback(
    async (tabId: string) => {
      const target = tabs.find((t) => t.id === tabId);
      if (!target) return;
      const projId = target.projectId;

      const inProj = tabs.filter((t) => t.projectId === projId);
      const idxInProj = inProj.findIndex((t) => t.id === tabId);
      const remainingInProj = inProj.filter((t) => t.id !== tabId);
      const nextActiveForProj =
        remainingInProj.length > 0
          ? remainingInProj[Math.max(0, idxInProj - 1)].id
          : undefined;
      const wasActive = activeTabIdByProject[projId] === tabId;

      setTabs((prev) => prev.filter((t) => t.id !== tabId));
      // Its artifacts close with it.
      changeArtifacts((state) => dropTab(state, tabId));

      if (wasActive) {
        setActiveTabIdByProject((prev) => {
          const copy = { ...prev };
          if (nextActiveForProj) copy[projId] = nextActiveForProj;
          else delete copy[projId];
          return copy;
        });
      }

      // Closing the project's last tab drops it from the "Active" set, so a
      // reopened-but-untouched project starts out Inactive again.
      if (remainingInProj.length === 0) {
        setActiveInputProjectIds((prev) => {
          if (!prev.has(projId)) return prev;
          const next = new Set(prev);
          next.delete(projId);
          return next;
        });
      }

      const paneIds = collectPaneIds(target.tree);
      for (const pid of paneIds) {
        paneToTab.current.delete(pid);
        dropFrame(pid);
        dropHeldConv(pid);
        dropDraft(pid);
        dropLiveChat(pid);
        dropSheet(pid);
        try {
          await invoke("close_terminal", { sessionId: pid });
        } catch {
          /* ignore */
        }
      }
    },
    [tabs, activeTabIdByProject, changeArtifacts],
  );

  // Close every tab of a project at once (middle-click on a row in the sidebar
  // "Active" list). Batched so the project drops from the Active set exactly
  // once, instead of the per-tab churn of looping closeTab.
  const closeProjectTabs = useCallback(
    async (projectId: string) => {
      const projTabs = tabs.filter((t) => t.projectId === projectId);
      if (projTabs.length === 0) return;

      const ids = new Set(projTabs.map((t) => t.id));
      setTabs((prev) => prev.filter((t) => !ids.has(t.id)));
      // Their artifacts close with them.
      for (const id of ids) changeArtifacts((state) => dropTab(state, id));

      setActiveTabIdByProject((prev) => {
        if (!(projectId in prev)) return prev;
        const copy = { ...prev };
        delete copy[projectId];
        return copy;
      });

      // No tabs left → the project leaves the "Active" set (same rule as
      // closing its last tab in closeTab).
      setActiveInputProjectIds((prev) => {
        if (!prev.has(projectId)) return prev;
        const next = new Set(prev);
        next.delete(projectId);
        return next;
      });

      for (const t of projTabs) {
        for (const pid of collectPaneIds(t.tree)) {
          paneToTab.current.delete(pid);
          dropFrame(pid);
          dropHeldConv(pid);
          dropDraft(pid);
          dropLiveChat(pid);
          dropSheet(pid);
          try {
            await invoke("close_terminal", { sessionId: pid });
          } catch {
            /* ignore */
          }
        }
      }
    },
    [tabs, changeArtifacts],
  );

  const closePane = useCallback(
    async (tabId: string, paneId: string) => {
      let shouldCloseTab = false;
      setTabs((prev) => {
        const tab = prev.find((t) => t.id === tabId);
        if (!tab) return prev;
        const newTree = removePaneFromTree(tab.tree, paneId);
        if (newTree === null) {
          shouldCloseTab = true;
          return prev; // closeTab will handle the removal + PTY teardown
        }
        const newPanes = { ...tab.panes };
        delete newPanes[paneId];
        const newActive =
          tab.activePaneId === paneId ? firstPaneId(newTree) : tab.activePaneId;
        return prev.map((t) =>
          t.id === tabId
            ? { ...t, tree: newTree, panes: newPanes, activePaneId: newActive }
            : t,
        );
      });

      if (shouldCloseTab) {
        await closeTab(tabId);
        return;
      }

      paneToTab.current.delete(paneId);
      dropFrame(paneId);
      dropHeldConv(paneId);
      dropDraft(paneId);
      dropLiveChat(paneId);
      dropSheet(paneId);
      try {
        await invoke("close_terminal", { sessionId: paneId });
      } catch {
        /* ignore */
      }
    },
    [closeTab],
  );

  // Closing from the tab bar or the sidebar asks first when something still
  // runs there (see closeConfirmMessage). The phone's close action skips it:
  // a dialog on the desktop would wait for nobody.
  // The close itself goes through refs: titles change every spinner frame
  // while the dialog is open, so the closures captured before it are stale.
  const closeTabRef = useRef(closeTab);
  const closeProjectTabsRef = useRef(closeProjectTabs);
  useEffect(() => {
    closeTabRef.current = closeTab;
    closeProjectTabsRef.current = closeProjectTabs;
  }, [closeTab, closeProjectTabs]);

  const confirmClose = useCallback(
    async (targets: Tab[], title: string) => {
      const message = closeConfirmMessage(targets, displayPaneStates);
      if (!message) return true;
      return ask(message, {
        title,
        kind: "warning",
        okLabel: "Fermer",
        cancelLabel: "Annuler",
      });
    },
    [displayPaneStates],
  );

  // The other machine's tabs close through the link, never by `closeTab`:
  // they leave the page with its next snapshot. The link down: nothing closes.
  const closeRemote = useCallback(
    async (targets: Tab[]) => {
      const missed = remote.connected
        ? await closeRemoteTabs(targets.map((t) => t.id))
        : targets.length;
      if (missed > 0)
        pushToast(
          "error",
          awayMessage(
            missed > 1
              ? "Impossible de fermer les onglets"
              : "Impossible de fermer l'onglet",
            otherHost(LOCAL_HOST),
          ),
        );
    },
    [remote.connected, pushToast],
  );

  const requestCloseTab = useCallback(
    async (tabId: string) => {
      const target = displayTabs.find((t) => t.id === tabId);
      if (!target) return;
      if (splitByRoute([target], LOCAL_HOST).there.length > 0) {
        // Nothing to confirm when the link is down: it only says so.
        if (
          remote.connected &&
          !(await confirmClose([target], "Fermer l'onglet"))
        )
          return;
        await closeRemote([target]);
        return;
      }
      if (!(await confirmClose([target], "Fermer l'onglet"))) return;
      await closeTabRef.current(tabId);
    },
    [displayTabs, confirmClose, closeRemote, remote.connected],
  );

  const requestCloseProjectTabs = useCallback(
    async (projectId: string) => {
      const projTabs = displayTabs.filter((t) => t.projectId === projectId);
      if (projTabs.length === 0) return;
      const title =
        projTabs.length > 1
          ? "Fermer les onglets du projet"
          : "Fermer l'onglet";
      if (!(await confirmClose(projTabs, title))) return;
      const { here, there } = splitByRoute(projTabs, LOCAL_HOST);
      if (here.length > 0) await closeProjectTabsRef.current(projectId);
      if (there.length > 0) await closeRemote(there);
    },
    [displayTabs, confirmClose, closeRemote],
  );

  // ─── Switching a tab's account ─────────────────────────────────

  // Read after the awaits below: the tab may have changed (pane closed, tab
  // closed) while a pane was being relaunched.
  const tabsRef = useRef(tabs);
  useEffect(() => {
    tabsRef.current = tabs;
  }, [tabs]);

  // Chat panes: Claude without its terminal (`usePaneChats`).
  const projectPathOf = useCallback(
    (paneId: string) => {
      const tab = tabsRef.current.find((t) => t.panes[paneId]);
      return projects.find((p) => p.id === tab?.projectId)?.path ?? null;
    },
    [projects],
  );
  // Its own ref: React's lint forbids writing one already handed to a hook
  // (`paneStatesRef`, kept further down with the account refs).
  const chatPaneStatesRef = useRef(effectivePaneStates);
  useEffect(() => {
    chatPaneStatesRef.current = effectivePaneStates;
  }, [effectivePaneStates]);
  const paneState = useCallback(
    (paneId: string) => chatPaneStatesRef.current[paneId],
    [],
  );
  const {
    handlers: chatHandlers,
    startChat,
    paneHolding,
  } = usePaneChats({
    setTabs,
    tabsRef,
    projectPathOf,
    paneState,
    onToast: pushToast,
  });
  // Tabs being switched: a second click while the first relaunch runs would
  // resume the same conversation twice.
  const switchingTabs = useRef<Set<string>>(new Set());

  // A chat pane on another account: a fresh pane there (its shell carries the
  // account, for a later switch to the terminal), whose chat resumes the same
  // conversation, with the input as it was. Only a chat at rest moves, unless
  // forced (Alexis's own pick in the tab's menu, a limit with no quota left:
  // its turn and what runs behind stop), and the old chat is gone before the
  // new one starts: never two Claude on one session. Transcripts are shared
  // by every account.
  const relaunchChatOnAccount = useCallback(
    async (
      tabId: string,
      old: PaneState,
      chat: PaneChat,
      accountId: string,
      stillThere: () => boolean,
      { onStarted, force = false }: RelaunchOptions = {},
    ): Promise<"done" | "skipped" | "failed"> => {
      const busy =
        !force && chatBusyReason(chatActivity(old.id), chatReplaying(old.id));
      if (busy) {
        pushToast("info", `Volet chat gardé sur son compte : ${busy}`);
        return "skipped";
      }
      const paneAccount = accountId === MAIN_ACCOUNT_ID ? undefined : accountId;
      const newId = await spawnPane(chat.cwd, undefined, paneAccount);
      if (!newId) return "failed";
      const drop = () =>
        void invoke("close_terminal", { sessionId: newId }).catch(() => {});
      if (!stillThere()) {
        drop();
        return "skipped";
      }
      // A turn may have begun while the new pane spawned.
      const nowBusy =
        !force && chatBusyReason(chatActivity(old.id), chatReplaying(old.id));
      if (nowBusy) {
        drop();
        pushToast("info", `Volet chat gardé sur son compte : ${nowBusy}`);
        return "skipped";
      }
      // At work (forced): its turn and shells stopped, its queued messages
      // back in the input, its Claude Code gone before the new pane resumes
      // (its subagents die with it, resumable: `stopAndCloseChat`).
      if (
        force &&
        chatBusyReason(chatActivity(old.id), chatReplaying(old.id)) !== null
      ) {
        const live = liveChatState(old.id);
        const queued = live.items.flatMap((i) => {
          const uuid =
            (i.kind === "user" || i.kind === "command") && i.queued
              ? sentUuid(i.id)
              : null;
          return uuid ? [uuid] : [];
        });
        // A local chat's message held for its model: dropped first, or the
        // rest would wait behind it (`stopAndCloseChat`).
        await stopAndCloseChat(old.accountId, old.id, queued, chatHolds(live));
      } else await closeChat(old.accountId, old.id).catch(() => {});
      // Closed meanwhile: the new pane has no place left.
      if (!stillThere()) {
        drop();
        return "skipped";
      }
      paneToTab.current.delete(old.id);
      dropFrame(old.id);
      dropHeldConv(old.id);
      // After the page's close above, never before: it tells the server the
      // session goes on, so this pane's end kills none of the programs its
      // Claude Code started (`chat-server/reap.ts`, `forgetChat`).
      void invoke("close_terminal", { sessionId: old.id }).catch(() => {});
      paneToTab.current.set(newId, tabId);
      void invoke("remote_pane_replaced", { oldId: old.id, newId }).catch(
        () => {},
      );
      moveDraft(old.id, newId);
      // Its own session or the folder's latest: never the pane map's, which
      // may hold a terminal session that ran in this pane before the chat.
      // The chat's own word first: the pane may not have heard it yet.
      const resume = liveSessionId(old.id) ?? chat.resume;
      dropLiveChat(old.id);
      dropSheet(old.id);
      // Its lock goes with it, as it is now (clicked during the move): the
      // account it runs on now, or on a pseudo-account (the API credits, the
      // local model) the one it left (`useChatLimitSwitch` takes it back there).
      const oldNow = tabsRef.current.find((t) => t.id === tabId)?.panes[old.id]
        ?.chat;
      const keptNow = oldNow ? oldNow.keepAccount : chat.keepAccount;
      const keep = keptNow
        ? {
            keepAccount: isPseudoAccount(accountId) ? keptNow : accountId,
          }
        : {};
      const next: PaneChat = resume
        ? { cwd: chat.cwd, resume, ...keep }
        : {
            cwd: chat.cwd,
            ...(chat.continue ? { continue: true } : {}),
            // Never typed in: no Claude Code on the new account either.
            ...(chat.asleep ? { asleep: true } : {}),
            ...keep,
          };
      setTabs((prev) =>
        prev.map((t) => {
          if (t.id !== tabId) return t;
          const panes = { ...t.panes };
          delete panes[old.id];
          panes[newId] = {
            id: newId,
            title: paneChatTitle(
              next,
              IDLE_CHAT,
              chatLabelOf(old.title) || old.title || chat.cwd,
            ),
            cwd: null,
            accountId: paneAccount,
            chat: next,
          };
          return {
            ...t,
            tree: replacePaneInTree(t.tree, old.id, newId),
            activePaneId: t.activePaneId === old.id ? newId : t.activePaneId,
            panes,
          };
        }),
      );
      onStarted?.(newId, next, paneAccount);
      return "done";
    },
    [spawnPane, pushToast],
  );

  // Relaunches one pane's Claude on another account, on the same
  // conversation: transcripts are shared by every account (junctions into
  // `~/.claude`), so `ccd --resume` finds it. The new pane takes the old one's
  // place in the layout; the old one is closed only once the new one exists.
  // `prompt` becomes the resumed session's first message. "failed" = no pane
  // could be spawned at all, worth stopping a batch over. `force`: a chat at
  // work moves too (`relaunchChatOnAccount`).
  const relaunchPaneOnAccount = useCallback(
    async (
      tabId: string,
      oldId: string,
      accountId: string,
      prompt?: string,
      force = false,
    ): Promise<"done" | "skipped" | "failed"> => {
      const stillThere = () =>
        tabsRef.current.some(
          (t) => t.id === tabId && collectPaneIds(t.tree).includes(oldId),
        );
      const tab = tabsRef.current.find((t) => t.id === tabId);
      const old = tab?.panes[oldId];
      const project = projects.find((p) => p.id === tab?.projectId);
      if (!old || !project) return "skipped";
      if (old.chat) {
        return relaunchChatOnAccount(
          tabId,
          old,
          old.chat,
          accountId,
          stillThere,
          { force },
        );
      }
      const sid = await invoke<string | null>("pane_session_id", {
        paneId: oldId,
      }).catch(() => null);
      if (!sid) return "skipped";
      // `--resume` only finds the transcript from the folder Claude was
      // launched in: Rust checks the candidates against the transcript's
      // folder. None matching → leave this Claude running.
      const cwd = await invoke<string | null>("pane_resume_cwd", {
        paneId: oldId,
        candidates: [old.cwd, project.path].filter((c): c is string => !!c),
      }).catch(() => null);
      if (!cwd || !stillThere()) return "skipped";
      const paneAccount = accountId === MAIN_ACCOUNT_ID ? undefined : accountId;
      // `ccd` is the user's pwsh alias for Claude and forwards its args.
      const newId = await spawnPane(
        cwd,
        `ccd --resume ${sid}${prompt ? ` ${prompt}` : ""}`,
        paneAccount,
      );
      if (!newId) return "failed";
      if (!stillThere()) {
        // Pane or tab closed during the spawn: nowhere to put the new one.
        void invoke("close_terminal", { sessionId: newId }).catch(() => {});
        return "skipped";
      }
      // The new shell types `ccd` ~800 ms after its spawn, so the old Claude
      // has that long to exit before the new one reads the transcript.
      paneToTab.current.delete(oldId);
      dropFrame(oldId);
      dropHeldConv(oldId);
      void invoke("close_terminal", { sessionId: oldId }).catch(() => {});
      paneToTab.current.set(newId, tabId);
      // A tab driven from the iPhone keeps its notifications.
      void invoke("remote_pane_replaced", { oldId, newId }).catch(() => {});
      setTabs((prev) =>
        prev.map((t) => {
          if (t.id !== tabId) return t;
          const panes = { ...t.panes };
          delete panes[oldId];
          panes[newId] = {
            id: newId,
            title: project.name,
            cwd: null,
            accountId: paneAccount,
          };
          return {
            ...t,
            tree: replacePaneInTree(t.tree, oldId, newId),
            activePaneId: t.activePaneId === oldId ? newId : t.activePaneId,
            panes,
          };
        }),
      );
      return "done";
    },
    [projects, spawnPane, relaunchChatOnAccount],
  );

  // Moves every Claude of the tab to another account (tab context menu).
  const switchTabAccount = useCallback(
    async (
      tabId: string,
      accountId: string,
      /** Already answered elsewhere (the other machine's own warning): no
       *  dialog here, where nobody would answer it. */
      confirmed = false,
    ): Promise<string | null> => {
      const tab = tabs.find((t) => t.id === tabId);
      if (!tab) return null;
      if (switchingTabs.current.has(tabId))
        return "changement de compte déjà en cours";
      const paneIds = claudePanesToSwitch(tab, accountId);
      if (paneIds.length === 0) return null;
      // Alexis's pick always moves (« si je veux changer de compte en passant
      // par l'onglet, je veux que ça change de compte », 02/11/2026): what
      // would stop is said first. A chat's background tasks count.
      if (
        !confirmed &&
        paneIds.some((id) =>
          tab.panes[id]?.chat
            ? chatBusyReason(chatActivity(id), chatReplaying(id)) !== null
            : effectivePaneStates[id]?.kind === "busy",
        )
      ) {
        if (!(await confirmBusyAccountSwitch())) return null;
      }
      switchingTabs.current.add(tabId);
      let switched = 0;
      try {
        for (const oldId of paneIds) {
          const result = await relaunchPaneOnAccount(
            tabId,
            oldId,
            accountId,
            undefined,
            true,
          );
          if (result === "failed") break;
          if (result === "done") switched++;
        }
      } finally {
        switchingTabs.current.delete(tabId);
      }
      // Chat panes that stayed (closed meanwhile) need no word.
      if (switched === 0 && paneIds.every((id) => tab.panes[id]?.chat))
        return null;
      const label =
        accounts.state?.accounts.find((a) => a.id === accountId)?.label ??
        accountId;
      const count =
        paneIds.length > 1 ? ` (${switched}/${paneIds.length})` : "";
      pushToast(
        switched === paneIds.length ? "info" : "error",
        switched > 0
          ? `⟳ conversation reprise sur ${label}${count}`
          : "conversation introuvable, compte inchangé",
      );
      return switched > 0 ? null : "conversation introuvable, compte inchangé";
    },
    [
      tabs,
      effectivePaneStates,
      relaunchPaneOnAccount,
      accounts.state,
      pushToast,
    ],
  );

  // A tab of the other machine: its warning asked here, where Alexis
  // clicked, then the switch runs there (`tabAccount`), its toast there too.
  const switchRemoteTabAccount = useCallback(
    async (tab: Tab, accountId: string) => {
      // As here (`claudePanesToSwitch`): a chat already on that account
      // stays. A terminal's account is not in the snapshot: it counts.
      const paneIds = remoteTabAccountMenu(
        tab,
        remote.claudePaneIds,
      ).paneIds.filter(
        (id) =>
          !tab.panes[id]?.chat ||
          paneAccountId(tab.panes[id]?.accountId) !== accountId,
      );
      if (paneIds.length === 0) return;
      // A chat this page follows also counts its question or background
      // work (`chatBusyReason`); any other pane, its snapshot's state.
      if (
        paneIds.some(
          (id) =>
            remote.paneAgentStates[id]?.kind === "busy" ||
            (!!tab.panes[id]?.chat &&
              chatBusyReason(chatActivity(id), chatReplaying(id)) !== null),
        ) &&
        !(await confirmBusyAccountSwitch())
      )
        return;
      try {
        const why = answeredError(
          await peerRequest(
            tabAccountAction(
              tab.id,
              accountId === MAIN_ACCOUNT_ID ? null : accountId,
            ),
            "Changement de compte impossible",
          ),
        );
        if (why) pushToast("error", why);
      } catch (e) {
        pushToast("error", e instanceof Error ? e.message : String(e));
      }
    },
    [remote.claudePaneIds, remote.paneAgentStates, pushToast],
  );

  // ─── Automatic switch on a usage limit ─────────────────────────

  // Read from the event listener and the wait checker, which outlive renders.
  // Off on the Mac whatever the setting: pc1 alone switches (`autoSwitchRuns`).
  const autoSwitchOnLimitRef = useRef(autoSwitchRuns(autoSwitchOnLimit));
  const accountsStateRef = useRef(accounts.state);
  const paneStatesRef = useRef(effectivePaneStates);
  useEffect(() => {
    autoSwitchOnLimitRef.current = autoSwitchRuns(autoSwitchOnLimit);
    accountsStateRef.current = accounts.state;
    paneStatesRef.current = effectivePaneStates;
  }, [autoSwitchOnLimit, accounts.state, effectivePaneStates]);

  // Accounts a limit hit blocks, and paused Claude sessions to resume
  // (session id → due time). Saved on each change so a restart or a watchdog
  // reload keeps them; keyed by session, as a restart gives new pane ids.
  // Waits already overdue at load are dropped: the app was closed when they
  // came due, and a "continue" hours later would come as a surprise.
  const limitState = useRef<LimitState>({
    waits: {},
    blocked: {},
    chatWaits: {},
    version: LIMIT_STATE_VERSION,
  });
  // The blocks as the Comptes menu shows them (a model's limit: « Fable »).
  const [limitBlocked, setLimitBlocked] = useState<BlockedUntil>({});
  // The chats' footers read their account's Fable share from here.
  useEffect(() => {
    publishAccountQuota(accounts.state?.accounts ?? [], limitBlocked);
  }, [accounts.state, limitBlocked]);
  // Saves wait for the load, which would otherwise read back their write.
  const limitStateLoaded = useRef<Promise<void>>(Promise.resolve());
  useEffect(() => {
    limitStateLoaded.current = loadLimitState()
      .then((saved) => {
        const { waits, blocked, chatWaits } = limitState.current;
        const stale = Date.now() - 5 * 60_000;
        // An older save's waits, the terminal's and the chats', were timed
        // by its blocks: looked at again at once, as a block until Sunday or
        // Monday may be what held them.
        const old = saved.version !== LIMIT_STATE_VERSION;
        for (const [sid, at] of Object.entries(saved.waits)) {
          if (at > stale && !(sid in waits))
            waits[sid] = old ? Math.min(at, Date.now()) : at;
        }
        for (const [sid, at] of Object.entries(saved.chatWaits)) {
          if (at > stale && !(sid in chatWaits))
            chatWaits[sid] = old ? Math.min(at, Date.now()) : at;
        }
        // A block past one 5-hour window is never written now (`limitUntil`):
        // a saved one came from a « Fable limit » taken till Sunday
        // (12/11/2026) or a week's limit taken till Monday (13/11/2026). The
        // week really used up, its figure at 100 % keeps the account out.
        const longest = Date.now() + LONGEST_BLOCK_MS;
        for (const [id, until] of Object.entries(saved.blocked)) {
          if (until > longest) continue;
          blocked[id] = Math.max(blocked[id] ?? 0, until);
        }
        setLimitBlocked({ ...blocked });
      })
      .catch(() => {});
  }, []);
  const persistLimitState = useCallback(() => {
    void limitStateLoaded.current
      .then(() => {
        const state = limitState.current;
        const now = Date.now();
        for (const [id, until] of Object.entries(state.blocked)) {
          if (until <= now) delete state.blocked[id];
        }
        setLimitBlocked({ ...state.blocked });
        return saveLimitState(state);
      })
      .catch(() => {});
  }, []);
  // Puts a session (back) on the wait list, due at `at` at the latest.
  const deferLimit = useCallback(
    (sid: string, at: number) => {
      const waits = limitState.current.waits;
      waits[sid] = Math.min(waits[sid] ?? at, at);
      persistLimitState();
    },
    [persistLimitState],
  );
  // Panes being relaunched after a limit. Per pane, not per tab: two Claudes
  // of one tab hit the account's limit together, and each must move.
  const limitSwitching = useRef<Set<string>>(new Set());
  // Session → when Arkadia last typed "continue" into it in place. Another
  // rejection right after means the limit has not lifted yet.
  const lastLimitContinue = useRef<Map<string, number>>(new Map());

  // The pane running a Claude session now, from the hook-written pane maps.
  // Only panes with Claude up: a pane map outlives `/exit`.
  const findClaudePane = useCallback(
    async (sessionId: string): Promise<string | undefined> => {
      const paneIds = tabsRef.current.flatMap((t) =>
        Object.values(t.panes)
          .filter((p) => !p.chat && stateFromTitle(p.title) !== null)
          .map((p) => p.id),
      );
      const sids = await Promise.all(
        paneIds.map((paneId) =>
          invoke<string | null>("pane_session_id", { paneId }).catch(
            () => null,
          ),
        ),
      );
      return paneIds[sids.indexOf(sessionId)];
    },
    [],
  );

  // Gets a Claude paused on a usage limit going again: relaunched on the
  // account with most 5-hour room, or woken in place once its own account has
  // reset, or put on the wait list until the first account resets.
  const resumeAfterLimit = useCallback(
    async (paneId: string) => {
      const tab = tabsRef.current.find((t) => paneId in t.panes);
      const state = accountsStateRef.current;
      // Re-read: a wait may come due after the setting was turned off.
      if (!tab || !state || !autoSwitchOnLimitRef.current) return;
      const sid = await invoke<string | null>("pane_session_id", {
        paneId,
      }).catch(() => null);
      if (!sid) return;
      // Already resumed — by the user (any input path), a background agent
      // reporting in, or Claude Code's own wait-for-reset: leave it be.
      const paused = await invoke<boolean>("session_paused_on_limit", {
        sessionId: sid,
      }).catch(() => false);
      if (!paused) return;
      const now = Date.now();
      const label = (id: string) =>
        state.accounts.find((a) => a.id === id)?.label ?? id;
      // A terminal opened while new tabs go to the local model runs on the
      // main account (Rust's `prepare_launch`).
      const from = paneAccountId(
        subscriptionAccount(tab.panes[paneId].accountId),
      );
      // The terminal knows no model: a model's limit blocks its account.
      const plan = planAutoSwitch(
        state.accounts,
        accountBlocks(limitState.current.blocked),
        now,
        from,
      );
      if (plan.kind === "none") return;
      if (plan.kind === "wait") {
        if (sid in limitState.current.waits) return;
        deferLimit(sid, plan.at);
        pushToast(
          "error",
          `⏸ tous les comptes sont à leur limite · reprise ${formatReset(plan.at / 1000) ?? ""} sur ${label(plan.accountId)}`,
        );
        return;
      }
      // Act only on a Claude idle at its prompt and settled: relaunching one
      // that still runs background tasks would kill them, and a pane the
      // restore just relaunched may show a title older than its Claude.
      const idle = paneStatesRef.current[paneId]?.kind === "waiting";
      const settled = now - (paneBornAt.current.get(paneId) ?? 0) > 20_000;
      if (!idle || !settled) {
        deferLimit(sid, now);
        return;
      }
      if (plan.accountId === from) {
        // Its own account has reset: wake the paused Claude in place, once
        // per 5 min at most.
        const last = lastLimitContinue.current.get(sid) ?? 0;
        if (now - last < 5 * 60_000) {
          deferLimit(sid, last + 5 * 60_000);
          return;
        }
        lastLimitContinue.current.set(sid, now);
        const bytes = Array.from(new TextEncoder().encode("continue\r"));
        // Automatic: a tab Alexis drives from the iPhone stays his there.
        await invoke("send_input", {
          sessionId: paneId,
          bytes,
          automatic: true,
        }).catch(() => {});
        pushToast("info", `▶ reprise sur ${label(from)}`);
        return;
      }
      if (limitSwitching.current.has(paneId)) return;
      limitSwitching.current.add(paneId);
      let result: "done" | "skipped" | "failed";
      try {
        result = await relaunchPaneOnAccount(
          tab.id,
          paneId,
          plan.accountId,
          "continue",
        );
      } finally {
        limitSwitching.current.delete(paneId);
      }
      if (result !== "done") {
        pushToast(
          "error",
          `limite atteinte sur ${label(from)} · bascule impossible`,
        );
        return;
      }
      // New tabs follow, so they don't start on the blocked account.
      void accounts.setCurrent(plan.accountId);
      pushToast(
        "info",
        `⟳ limite atteinte sur ${label(from)} · reprise sur ${label(plan.accountId)}`,
      );
    },
    [relaunchPaneOnAccount, accounts, pushToast, deferLimit],
  );

  // Hands the waits that came due back to `resumeAfterLimit`, which re-lists
  // the ones that must wait more. A session whose pane never comes back
  // (closed, not restored) is given up 5 min past due. One pass at a time: a
  // relaunch can outlast the 30 s period.
  const checkingLimits = useRef(false);
  const checkLimitWaits = useCallback(async () => {
    if (checkingLimits.current) return;
    checkingLimits.current = true;
    try {
      for (const [sid, at] of Object.entries(limitState.current.waits)) {
        if (at > Date.now()) continue;
        const paneId = await findClaudePane(sid);
        const waits = limitState.current.waits;
        if (!(sid in waits)) continue;
        if (!paneId) {
          if (Date.now() - at > 5 * 60_000) {
            delete waits[sid];
            persistLimitState();
          }
          continue;
        }
        delete waits[sid];
        persistLimitState();
        await resumeAfterLimit(paneId);
      }
    } finally {
      checkingLimits.current = false;
    }
  }, [findClaudePane, resumeAfterLimit, persistLimitState]);
  const checkLimitWaitsRef = useRef(checkLimitWaits);
  const resumeAfterLimitRef = useRef(resumeAfterLimit);
  useEffect(() => {
    checkLimitWaitsRef.current = checkLimitWaits;
    resumeAfterLimitRef.current = resumeAfterLimit;
  }, [checkLimitWaits, resumeAfterLimit]);
  useEffect(() => {
    const id = window.setInterval(
      () => void checkLimitWaitsRef.current(),
      30_000,
    );
    return () => window.clearInterval(id);
  }, []);

  // A transcript recorded a usage-limit pause (Rust transcript watcher).
  useEffect(
    () =>
      subscribeStable<QuotaHitPayload>(listen, "claude-quota-hit", (hit) => {
        void (async () => {
          const paneId = await findClaudePane(hit.sessionId);
          const tab = tabsRef.current.find((t) => paneId && paneId in t.panes);
          if (!paneId || !tab) return; // not a Claude running in Arkadia
          // The subscription it ran on, never the credits' account.
          const account = paneAccountId(
            subscriptionAccount(tab.panes[paneId].accountId),
          );
          // A minute past the reset, for the server's clock, never past one
          // 5-hour window (`limitUntil`): not till Monday for a week the
          // poll shows not used up. A model's limit (« Fable limit »): the
          // whole account for the terminal, which knows no model.
          const now = Date.now();
          const acc = accountsStateRef.current?.accounts.find(
            (a) => a.id === account,
          );
          const until = isModelLimit(hit.limitType)
            ? modelLimitUntil(hit.resetsAt, acc, now)
            : limitUntil(hit.resetsAt, acc, now);
          const blocked = limitState.current.blocked;
          blocked[account] = Math.max(blocked[account] ?? 0, until);
          persistLimitState();
          if (autoSwitchOnLimitRef.current) {
            await resumeAfterLimitRef.current(paneId);
          }
        })();
      }),
    [findClaudePane, persistLimitState],
  );

  // A chat at its usage limit moves to the free account whose quota resets
  // soonest, as the terminal's setting says (`useChatLimitSwitch`).
  const tabsListRef = tabsRef as React.RefObject<Tab[]>;
  useChatLimitSwitch({
    enabledRef: autoSwitchOnLimitRef,
    accountsRef: accountsStateRef,
    tabsRef: tabsListRef,
    blocked: () => limitState.current.blocked,
    block: (accountId, until) => {
      const blocked = limitState.current.blocked;
      blocked[accountId] = Math.max(blocked[accountId] ?? 0, until);
      persistLimitState();
    },
    chatWaits: {
      loaded: () => limitStateLoaded.current,
      list: () => limitState.current.chatWaits,
      set: (sid, at) => {
        const waits = limitState.current.chatWaits;
        if (at === null) delete waits[sid];
        else waits[sid] = at;
        persistLimitState();
      },
    },
    relaunch: relaunchChatOnAccount,
    onSwitched: (accountId) => void accounts.setCurrent(accountId),
    onToast: pushToast,
  });

  // ─── Pane operations ───────────────────────────────────────────

  const focusPane = useCallback((tabId: string, paneId: string) => {
    // The other machine's tab: its snapshot owns the tab, the page only
    // remembers which pane it focused there.
    if (remoteTabsRef.current.some((t) => t.id === tabId)) {
      setRemoteFocus((prev) =>
        prev[tabId] === paneId ? prev : { ...prev, [tabId]: paneId },
      );
      return;
    }
    setTabs((prev) =>
      prev.map((t) => (t.id === tabId ? { ...t, activePaneId: paneId } : t)),
    );
  }, []);

  const splitPane = useCallback(
    async (
      tabId: string,
      paneId: string,
      direction: SplitDirection,
    ): Promise<string | null> => {
      const tab = tabs.find((t) => t.id === tabId);
      if (!tab) return null;
      const project = projects.find((p) => p.id === tab.projectId);
      if (!project) return null;
      // Inherit the live cwd of the parent pane if known (OSC 7 reported); else fall back to project root.
      const parentCwd = tab.panes[paneId]?.cwd ?? project.path;
      // A split stays on its tab's account, so a tab never mixes two; a
      // shell beside a chat on the credits, on the main account.
      const accountId = subscriptionAccount(tab.panes[paneId]?.accountId);
      const newPaneId = await spawnPane(parentCwd, undefined, accountId);
      if (!newPaneId) return null;
      paneToTab.current.set(newPaneId, tabId);
      const newPane: PaneState = {
        id: newPaneId,
        title: project.name,
        cwd: null,
        accountId,
      };
      setTabs((prev) =>
        prev.map((t) =>
          t.id === tabId
            ? {
                ...t,
                tree: splitTreeAt(t.tree, paneId, direction, newPaneId),
                activePaneId: newPaneId,
                panes: { ...t.panes, [newPaneId]: newPane },
              }
            : t,
        ),
      );
      return newPaneId;
    },
    [tabs, projects, spawnPane],
  );

  const setPaneRatio = useCallback(
    (tabId: string, path: number[], ratio: number) => {
      setTabs((prev) =>
        prev.map((t) =>
          t.id === tabId
            ? { ...t, tree: updateTreeRatio(t.tree, path, ratio) }
            : t,
        ),
      );
    },
    [],
  );

  // ─── Event listeners (render + closed) ─────────────────────────

  // Subscribed ONCE (empty deps). The old version keyed this effect on
  // `closePane` — whose identity changes on every `tabs` update, i.e. on every
  // terminal-render frame (~60 Hz per active pane) — so the four listeners were
  // torn down and re-registered every frame. `listen()` resolving *after* a
  // cleanup leaked that listener forever ("zombie"), each one pinning a full
  // render closure (incl. the whole `tabs` state with every RenderPayload):
  // hours of heavy sessions grew the heap by gigabytes and every event was
  // dispatched to thousands of dead handlers (the progressive freezes).
  // `closePane` is read through a ref so the single subscription always calls
  // the fresh closure.
  const closePaneRef = useRef(closePane);
  useEffect(() => {
    closePaneRef.current = closePane;
  }, [closePane]);

  const startChatRef = useRef(startChat);
  useEffect(() => {
    startChatRef.current = startChat;
  }, [startChat]);
  // Panes where a terminal-only client (the old web page) had the toolbar
  // type a local-model alias (`qwen`, …), until when: the alias's open-chat
  // request is dropped there, that client cannot show a chat.
  const shellOnlyAliasRef = useRef(new Map<string, number>());

  useEffect(() => {
    // A per-pane event of this machine, and the same of a remote pane (the
    // other machine's, through the peer link) handled alike. Never a pane
    // not marked remote: its events come from `listen` only.
    const subscribeAlso = <T extends { session_id: string }>(
      name: "terminal-closed" | "terminal-cwd" | "terminal-bell",
      handler: (payload: T) => void,
    ) => [
      subscribeStable<T>(listen, name, handler),
      subscribePeerEvent(name, (payload) => {
        const p = payload as T | null;
        if (typeof p?.session_id === "string" && isRemote(p.session_id))
          handler(p);
      }),
    ];
    const disposers = [
      subscribeStable<RenderPayload>(listen, "terminal-render", (payload) => {
        const paneId = payload.session_id;
        const tabId = paneToTab.current.get(paneId);
        if (!tabId && !isAdoptedPane(paneId)) return;
        // Frames live in the external frame store: only the pane's own
        // terminal component re-renders. React state (the whole App tree)
        // is only touched for the rare title change.
        publishFrame(payload);
        if (!tabId || !payload.title) return;
        setTabs((prev) => {
          // Bail out with the SAME reference when nothing changes, so the
          // per-frame call never re-renders the app.
          const tab = prev.find((t) => t.id === tabId);
          const pane = tab?.panes[paneId];
          // A chat pane's title comes from its chat, not its idle shell.
          if (!tab || !pane || pane.chat || pane.title === payload.title)
            return prev;
          return prev.map((t) =>
            t.id !== tabId
              ? t
              : {
                  ...t,
                  panes: {
                    ...t.panes,
                    [paneId]: { ...pane, title: payload.title },
                  },
                },
          );
        });
      }),
      ...subscribeAlso<ClosedPayload>("terminal-closed", (payload) => {
        const paneId = payload.session_id;
        // The chat's hidden dictation pane has no tab: its Claude Code
        // quitting mid-dictation gives Chrome's sound back all the same.
        forgetDictationPane(paneId);
        const tabId = paneToTab.current.get(paneId);
        if (!tabId) return;
        // Every asked-for close leaves `paneToTab` first: this end came from
        // the shell. `tabsRef` follows the commit, so a tab added this tick
        // (a restore) has no state there yet.
        const pane = tabsRef.current.find((t) => t.id === tabId)?.panes[paneId];
        traceSession(
          `pane ${paneId} closed by its shell's end (${pane ? chatTrace(pane.chat) : "not in state yet"})`,
        );
        void closePaneRef.current(tabId, paneId);
      }),
      ...subscribeAlso<CwdPayload>("terminal-cwd", (payload) => {
        const paneId = payload.session_id;
        const tabId = paneToTab.current.get(paneId);
        if (!tabId) return;
        setTabs((prev) =>
          prev.map((t) => {
            if (t.id !== tabId) return t;
            const pane = t.panes[paneId];
            if (!pane || pane.cwd === payload.cwd) return t;
            return {
              ...t,
              panes: {
                ...t.panes,
                [paneId]: { ...pane, cwd: payload.cwd },
              },
            };
          }),
        );
      }),
      ...subscribeAlso<BellPayload>("terminal-bell", (payload) => {
        const paneId = payload.session_id;
        // A pane of the other machine: its tab is in the merged list.
        const tabId =
          paneToTab.current.get(paneId) ??
          remoteTabOfPane(remoteTabsRef.current, paneId)?.id;
        if (!tabId) return;
        setBellTabs((prev) =>
          prev[tabId] ? prev : { ...prev, [tabId]: true },
        );
      }),
      subscribeStable<{
        session_id: string;
        account: string;
        continue?: boolean;
        resume?: string | null;
      }>(listen, "terminal-open-chat", (payload) => {
        const paneId = payload.session_id;
        const shellOnlyUntil = shellOnlyAliasRef.current.get(paneId);
        if (shellOnlyUntil !== undefined) {
          shellOnlyAliasRef.current.delete(paneId);
          if (Date.now() < shellOnlyUntil) return;
        }
        // Only the local-model aliases send it (Rust parses no other
        // account); any program can print it, so never next to a Claude
        // running in the pane (REVIEW.md « Bascule chat / terminal »).
        if (payload.account !== LOCAL_ACCOUNT_ID) return;
        const tab = tabsRef.current.find((t) => t.panes[paneId]);
        const pane = tab?.panes[paneId];
        if (!pane || pane.chat || stateFromTitle(pane.title) !== null) return;
        const cwd =
          pane.cwd ??
          projectsRef.current.find((p) => p.id === tab.projectId)?.path;
        if (!cwd) return;
        const chat: PaneChat = {
          cwd,
          ...(payload.continue ? { continue: true } : {}),
          ...(payload.resume ? { resume: payload.resume } : {}),
        };
        const resume = payload.resume;
        const chats = chatResumeRef.current;
        if (!resume || !chats) {
          startChatRef.current(paneId, chat, payload.account);
          return;
        }
        // Never two Claude Code on one session (`paneHolding`, as resumeSession).
        void chats
          .holding(resume)
          .then((held) => {
            if (held) {
              chats.reveal(held);
              pushToastRef.current(
                "info",
                "Conversation déjà ouverte : voici son onglet",
              );
              return;
            }
            startChatRef.current(paneId, chat, payload.account);
          })
          .catch(() => {
            // Unknown holder: the pane stays a shell rather than risk two Claude Code.
          });
      }),
      subscribeStable<PaneBackgroundPayload>(
        listen,
        "pane-background",
        (payload) => {
          setBackgroundTasks((prev) => {
            const last = prev[payload.paneId];
            const next = mergePaneBackground(last, payload);
            return last?.count === next.count &&
              last.shells === next.shells &&
              last.question === next.question
              ? prev
              : { ...prev, [payload.paneId]: next };
          });
        },
      ),
      // The terminal auto-scroll to the reply start is driven entirely in the
      // backend (off the Stop/PreToolUse hook, when Arkadia is foreground) — no
      // frontend listener needed. Its on/off setting is synced below.
    ];
    return () => {
      for (const dispose of disposers) dispose();
    };
  }, []);

  // Brings a pane all the way forward: its project, then its tab, then the pane
  // itself (unlike `focusPane`, which only moves focus inside an already-visible
  // tab). Shared by the notification popup's "open in Arkadia" and by the
  // sessions overlay when the session it lists is already running somewhere.
  const revealPane = useCallback((paneId: string) => {
    const tabId = paneToTab.current.get(paneId);
    if (!tabId) return;
    setTabs((cur) => {
      const tab = cur.find((t) => t.id === tabId);
      if (!tab) return cur;
      setActiveProjectId(tab.projectId);
      setActiveTabIdByProject((prev) => ({
        ...prev,
        [tab.projectId]: tabId,
      }));
      return cur.map((t) =>
        t.id === tabId ? { ...t, activePaneId: paneId } : t,
      );
    });
    requestAnimationFrame(() => {
      const el = document.querySelector<HTMLElement>(
        `[data-pane-id="${paneId}"]`,
      );
      el?.focus();
    });
  }, []);

  // Brings a pane forward as the notification's « open in Arkadia » does (a
  // chat's ❓ round shows unfolded), for the one place that path serves twice:
  // the `focus-pane` event and « Ouvrir » on a launched reminder. A pane of
  // the other machine (a pc1 session's popup on the Mac) opens its tab in the
  // sidebar, that pane focused. False when the pane no longer exists, so the
  // caller can fall back.
  const openPane = useCallback(
    (paneId: string): boolean => {
      if (!paneToTab.current.has(paneId)) {
        const remoteTab = remoteTabOfPane(remoteTabsRef.current, paneId);
        if (!remoteTab) return false;
        setActiveProjectId(remoteTab.projectId);
        setActiveTabIdByProject((prev) => ({
          ...prev,
          [remoteTab.projectId]: remoteTab.id,
        }));
        focusPane(remoteTab.id, paneId);
        return true;
      }
      revealPane(paneId);
      openRoundSheet(paneId, liveChatState(paneId).items);
      return true;
    },
    [revealPane, focusPane],
  );

  // The pane an open tab runs a conversation in, for « Ouvrir » on a launched
  // reminder: its pane may have a new id (a chat that changed account), so the
  // pane it noted is not enough. The sessions overlay's table, read on demand.
  const findLivePane = useCallback(
    async (session: ClaudeSession): Promise<string | null> =>
      (await livePanesBySession(tabsRef.current))[session.id] ?? null,
    [],
  );

  // « Reprendre » opens the conversation as a chat.
  useEffect(() => {
    chatResumeRef.current = {
      holding: paneHolding,
      reveal: revealPane,
      start: startChat,
    };
  }, [paneHolding, revealPane, startChat]);

  // A due reminder's « Lancer » (sidebar « Rappels »): a new chat tab in its
  // project, shown, its prompt sent as the first message. As the phone opens
  // a chat (`chatOpen`): started from here, before its pane mounts, so the
  // pane finds it running (`attachLiveChat`) and starts nothing.
  // `shown` false (`--chat-add`, a button clicked in Chrome): the tab opens
  // behind, the desktop stays on the project and tab Alexis is in. Its
  // project still joins the sidebar's « Actifs » list, with the new tab: the
  // sign, seen from Arkadia, that the click worked (without it, the chat out
  // of sight looked like a failed click). A failure there would only toast in
  // a window left behind, gone unseen after 8 s: `surface` brings the window
  // forward, on the tab if it exists. From the iPhone (`from` "phone"), the
  // window stays where it is, the phone says the failure, and the prompt goes
  // out as the phone's (a local model's refusal is not put back on the PC).
  // Gives the id of the pane it opened, or null when the chat could not open.
  const openReminderChat = useCallback(
    async (
      project: Project,
      prompt: string,
      shown = true,
      from: "desktop" | "phone" = "desktop",
    ): Promise<string | null> => {
      const surface = (paneId = "") => {
        if (!shown && from === "desktop") bringMainForward(paneId);
      };
      const spawned = await spawnTabFor(
        project,
        undefined,
        undefined,
        undefined,
        shown,
      );
      if (!spawned) {
        pushToast("error", `Onglet non créé dans ${project.name}`);
        surface();
        return null;
      }
      // The chat on the account picked for new tabs, the local model maybe,
      // never Antigravity (a reminder runs on Claude); its terminal
      // underneath on a subscription (`newTabAccounts`).
      const chatAccount = claudeChatAccount(spawned.chatAccount);
      const paneAccount =
        chatAccount === MAIN_ACCOUNT_ID ? undefined : chatAccount;
      const chat: PaneChat = { cwd: project.path };
      startChat(spawned.paneId, chat, chatAccount);
      markProjectInput(project.id);
      if (shown) {
        setSessionPreview(null);
        setActiveProjectId(project.id);
      }
      try {
        // A start that failed closes the column on its error: the reminder
        // goes back to the list.
        if (
          attachLiveChat(spawned.paneId, paneAccount) &&
          !(await startLiveChat(spawned.paneId, paneAccount, chat))
        ) {
          surface(spawned.paneId);
          return null;
        }
        // On the local model, the prompt waits for it, a minute maybe:
        // shown pending, given back to the input on a refusal (`runHeld`).
        await runOrHold(
          spawned.paneId,
          paneAccount,
          { type: "send", chatId: spawned.paneId, text: prompt, images: [] },
          from,
        );
      } catch (e) {
        pushToast("error", `Prompt non envoyé : ${String(e)}`);
        surface(spawned.paneId);
        return null;
      }
      return spawned.paneId;
    },
    [spawnTabFor, startChat, markProjectInput, pushToast],
  );
  // The reminders folder: read now, then every minute, the sidebar folded
  // or not (the folded sidebar's button shows the due ones).
  useEffect(() => startReminderPolling(), []);

  // ─── Focus a pane on request from the notification popup ────────
  // The "open in Arkadia" button emits `focus-pane` with the pane id; bring its
  // project + tab forward and focus the pane so the user lands on the
  // conversation they were notified about. A chat's ❓ round shows unfolded.
  useEffect(() => {
    let unlisten: UnlistenFn | undefined;
    let active = true;
    void listen<string>("focus-pane", (event) => {
      if (!active) return;
      openPane(event.payload);
    }).then((fn) => {
      if (active) unlisten = fn;
      else fn();
    });
    return () => {
      active = false;
      unlisten?.();
    };
  }, [openPane]);

  // ─── New tab: here or on the other machine ────────────────────

  const { request: requestRemoteTab, ask: askRemoteTab } = useRemoteNewTab(
    remote.tabs,
    useCallback((projectId: string, tabId: string) => {
      setActiveTabIdByProject((prev) => ({ ...prev, [projectId]: tabId }));
    }, []),
  );
  // Where the tab opens: `newTabPlace` (the switch, the project's machine,
  // the link). `chat`: a chat asleep, its sessions to resume in the middle;
  // Claude Code starts at the first letter typed (the user's ask of
  // 01/11/2026), the pane's shell staying under it, idle. `quiet`: no toast
  // when the other machine cannot be reached (a project opened, not asked).
  const openNewTab = useCallback(
    async (
      project: Project,
      opts: { chat?: boolean; quiet?: boolean } = {},
    ) => {
      const place = newTabPlace(project, {
        chosen: newTabHost,
        connected: remote.connected,
        remoteProjectIds,
        local: LOCAL_HOST,
      });
      const away = (action: string) =>
        opts.quiet
          ? undefined
          : pushToast("error", awayMessage(action, otherHost(LOCAL_HOST)));
      if (place === "unavailable") {
        away("Impossible d'ouvrir un onglet");
        return;
      }
      if (place === "remote") {
        // The link is up here: the other machine refused or did not answer.
        await requestRemoteTab(project.id, opts.chat ?? false).catch(() =>
          opts.quiet
            ? undefined
            : pushToast(
                "error",
                `Impossible d'ouvrir un onglet sur ${hostName(otherHost(LOCAL_HOST))}.`,
              ),
        );
        return;
      }
      const spawned = await spawnTabFor(project);
      const chats = chatResumeRef.current;
      if (opts.chat && spawned && chats) {
        chats.start(
          spawned.paneId,
          { cwd: project.path, asleep: true },
          spawned.chatAccount,
        );
        traceSession(
          `${project.name}: new tab, pane ${spawned.paneId} opened as a chat asleep`,
        );
      }
    },
    [
      newTabHost,
      remote.connected,
      remoteProjectIds,
      requestRemoteTab,
      spawnTabFor,
      pushToast,
    ],
  );

  // A reminder's « Lancer » follows the switch as `openNewTab` does: a
  // project it sends to the other machine has its reminder launched there,
  // by id (that machine claims it and reads the prompt from the reminders
  // folder both share), its tab shown here once it arrives.
  const launchReminderAway = useCallback(
    (project: Project): LaunchOnBrain | null => {
      const place = newTabPlace(project, {
        chosen: newTabHost,
        connected: remote.connected,
        remoteProjectIds,
        local: LOCAL_HOST,
      });
      if (place === "local") return null;
      const failure = "Rappel non lancé";
      return async (ids) => {
        if (place === "unavailable") {
          pushToast("error", awayMessage(failure, otherHost(LOCAL_HOST)));
          return false;
        }
        try {
          const answer = await askRemoteTab(project.id, () =>
            peerRequest(reminderLaunchAction(ids), failure),
          );
          const why = answeredError(answer);
          if (why) {
            pushToast("error", `${failure} : ${why}`);
            return false;
          }
          setSessionPreview(null);
          setActiveProjectId(project.id);
          return true;
        } catch (e) {
          pushToast("error", e instanceof Error ? e.message : String(e));
          return false;
        }
      };
    },
    [newTabHost, remote.connected, remoteProjectIds, askRemoteTab, pushToast],
  );

  // ─── Auto-spawn first tab when activating an empty project ────

  // Tracks the previously-active project so we only auto-spawn on a project
  // *switch*, never on tab-list changes for the same project. That way
  // closing a project's last tab leaves it empty instead of re-spawning.
  // Never at launch either (`shouldOpenFirstTab`).
  const prevActiveProjectIdRef = useRef<string | null>(null);
  const firstTabLaunchSeenRef = useRef(false);
  useEffect(() => {
    if (!loaded) return;
    const atLaunch = !firstTabLaunchSeenRef.current;
    firstTabLaunchSeenRef.current = true;
    if (!shownProject) {
      prevActiveProjectIdRef.current = null;
      return;
    }
    const projectChanged = prevActiveProjectIdRef.current !== shownProject.id;
    prevActiveProjectIdRef.current = shownProject.id;
    // Tabs of the other machine count while its link is up: greyed, they
    // cannot be shown.
    const reachable = displayTabs.filter(
      (t) =>
        t.projectId === shownProject.id &&
        !isTabAway(t, remote.connected, LOCAL_HOST),
    );
    if (reachable.length === 0) {
      if (
        shouldOpenFirstTab({
          atLaunch,
          projectChanged,
          restoring: autoRestoringProjectIds.current.has(shownProject.id),
        })
      )
        void openNewTab(shownProject, { chat: true, quiet: true });
    } else if (!activeTabIdByProject[shownProject.id]) {
      setActiveTabIdByProject((prev) => ({
        ...prev,
        [shownProject.id]: reachable[0].id,
      }));
    }
  }, [
    loaded,
    shownProject,
    displayTabs,
    remote.connected,
    activeTabIdByProject,
    openNewTab,
  ]);

  // Cleanup all sessions on unmount (HMR / app close)
  useEffect(() => {
    const map = paneToTab.current;
    return () => {
      map.forEach((_tabId, paneId) => {
        void invoke("close_terminal", { sessionId: paneId });
      });
      map.clear();
    };
  }, []);

  // OS file drag & drop: insert quoted paths into the pane under the cursor.
  useEffect(() => {
    let unlistenFn: UnlistenFn | undefined;
    let cancelled = false;
    void getCurrentWebview()
      .onDragDropEvent((event) => {
        if (event.payload.type !== "drop") return;
        const { paths, position } = event.payload;
        if (!paths || paths.length === 0) return;
        // CSS pixels for getBoundingClientRect comparison.
        const { x, y } = dropPoint(position, window.devicePixelRatio);
        const targets =
          document.querySelectorAll<HTMLElement>("[data-pane-id]");
        let targetPaneId: string | null = null;
        let targetEl: HTMLElement | null = null;
        for (const el of Array.from(targets)) {
          const r = el.getBoundingClientRect();
          if (x >= r.left && x <= r.right && y >= r.top && y <= r.bottom) {
            targetPaneId = el.dataset.paneId ?? null;
            targetEl = el;
            break;
          }
        }
        if (!targetPaneId) return;
        const dropped = targetPaneId;
        const isChat = !!targetEl?.querySelector(".chat-root");
        // A file of this machine means nothing to the other one's Claude: it
        // goes over to the machine that holds the pane, and its path there
        // is what the pane gets (a chat's cards, a terminal's prompt).
        if (isRemote(dropped)) {
          void (async () => {
            const sent = await sendToPaneOwner(
              dropped,
              sourcesOfPaths(paths),
              pushToast,
            );
            // The pane went meanwhile (closed, or no longer the other
            // machine's): nothing to put in.
            if (sent.length === 0 || !isRemote(dropped)) return;
            // The send may take minutes: the paths still go in, but the
            // keyboard comes back only to the pane still active, and only
            // if the user did not go elsewhere meanwhile (`focusIsFree`).
            const stillActive = () => dropped === activePaneIdRef.current;
            if (isChat) {
              // Into the draft even with the pane unmounted (another project
              // on screen): it is kept outside React (`setDraft`).
              const area = targetEl?.isConnected
                ? targetEl.querySelector<HTMLTextAreaElement>(
                    ".chat-box textarea",
                  )
                : null;
              dropPathsInChat(
                dropped,
                sent,
                area,
                stillActive() && focusIsFree(focusOf(area)),
              );
              return;
            }
            try {
              await typePathsInPane(dropped, sent, pushToast);
            } catch {
              pushToast("error", "Chemin non saisi dans le terminal.");
              return;
            }
            refocusPaneElement(dropped, stillActive);
          })();
          return;
        }
        // A chat pane has no terminal: the paths go into its draft.
        if (isChat) {
          dropPathsInChat(
            targetPaneId,
            paths,
            targetEl?.querySelector<HTMLTextAreaElement>(
              ".chat-box textarea",
            ) ?? null,
            targetPaneId === activePaneIdRef.current,
          );
          return;
        }
        // Quoted for the pane's shell: a file's name must never run a
        // command (`shellQuote`).
        // pc1 runs pwsh and the Mac zsh.
        const shell = isMacOS ? "posix" : "pwsh";
        const { text, refused } = quotePathsForShell(paths, shell);
        const notice = refusedPathsNotice(refused);
        if (notice) pushToast("error", notice);
        if (!text) return;
        const bytes = Array.from(new TextEncoder().encode(text));
        void paneInvoke(targetPaneId, "send_input", {
          sessionId: targetPaneId,
          bytes,
        }).catch(quietWhenRemote(targetPaneId));
      })
      .then((fn) => {
        // StrictMode mounts the effect twice in dev: if cleanup ran before the
        // promise resolved, unlisten immediately to avoid a duplicate listener.
        if (cancelled) fn();
        else unlistenFn = fn;
      });
    return () => {
      cancelled = true;
      unlistenFn?.();
    };
  }, [pushToast]);

  // Ctrl+T new tab (Cmd+T on macOS, where Ctrl+T stays readline's transpose)
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const newTab = isMacOS
        ? e.metaKey && !e.ctrlKey && !e.altKey
        : e.ctrlKey && !e.altKey && !e.metaKey;
      if (newTab && e.key.toLowerCase() === "t") {
        if (shownProject) {
          e.preventDefault();
          void openNewTab(shownProject);
        }
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [shownProject, openNewTab]);

  // ─── Project + tab handlers ────────────────────────────────────

  const onActivateTab = (id: string) => {
    if (!activeProjectId) return;
    setActiveTabIdByProject((prev) => ({ ...prev, [activeProjectId]: id }));
    setBellTabs((prev) => {
      if (!prev[id]) return prev;
      const copy = { ...prev };
      delete copy[id];
      return copy;
    });
  };

  // Jump straight to a tab from the sidepanel, whichever project owns it.
  const onActivateProjectTab = (projectId: string, tabId: string) => {
    setActiveProjectId(projectId);
    setActiveTabIdByProject((prev) => ({ ...prev, [projectId]: tabId }));
    setBellTabs((prev) => {
      if (!prev[tabId]) return prev;
      const copy = { ...prev };
      delete copy[tabId];
      return copy;
    });
  };

  const onAddProject = (data: {
    name: string;
    path: string;
    color: string;
  }) => {
    const project: Project = {
      id: newProjectId(),
      name: data.name,
      path: data.path,
      color: data.color,
      order: projectList.length,
    };
    setProjects((prev) => [...prev, project]);
    setActiveProjectId(project.id);
    setAddOpen(false);
  };

  const onDeleteProject = (id: string) => {
    const tabsOfProj = tabs.filter((t) => t.projectId === id);
    tabsOfProj.forEach((t) => {
      // Its artifacts close with it (also `--wt-remove`, so /m and /s).
      changeArtifacts((state) => dropTab(state, t.id));
      const paneIds = collectPaneIds(t.tree);
      paneIds.forEach((pid) => {
        paneToTab.current.delete(pid);
        dropHeldConv(pid);
        dropDraft(pid);
        dropLiveChat(pid);
        dropSheet(pid);
        void invoke("close_terminal", { sessionId: pid });
      });
    });
    setTabs((prev) => prev.filter((t) => t.projectId !== id));
    setActiveTabIdByProject((prev) => {
      const copy = { ...prev };
      delete copy[id];
      return copy;
    });
    // Gone from the other machine too (its tabs there keep running).
    removeShared("project", id);
    setProjects((prev) =>
      prev.filter((p) => p.id !== id).map((p, idx) => ({ ...p, order: idx })),
    );
    setActiveProjectId((cur) => {
      if (cur !== id) return cur;
      const remaining = projects.filter((p) => p.id !== id);
      return remaining.length > 0 ? remaining[0].id : null;
    });
  };

  const onRenameProject = (id: string, name: string) => {
    setProjects((prev) => prev.map((p) => (p.id === id ? { ...p, name } : p)));
  };

  const onChangeColor = (id: string, color: string) => {
    setProjects((prev) => prev.map((p) => (p.id === id ? { ...p, color } : p)));
  };

  // ─── External-action listener (/w and /m skills, --tab-add, --chat-add) ───
  //
  // The listener must always act on the freshest projects/handlers, but keying
  // an effect on them would re-subscribe every render: `projects` changes often
  // and `onDeleteProject` is a fresh closure each render. Since `listen()` is
  // async, a re-subscribe that fires before the previous promise resolves leaks
  // the old listener → the same event handled twice (e.g. a project added
  // twice) during a live terminal's frequent re-renders. So we subscribe ONCE
  // and read fresh values from a ref.
  const externalActionRef = useRef({
    projects,
    projectList,
    spawnTabFor,
    openReminderChat,
    onDeleteProject,
    pushToast,
    markProjectInput,
  });
  // Refresh the ref after each commit (never during render — that trips the
  // react-hooks/refs lint rule and can miss updates) so the subscribe-once
  // listener below always reads the freshest state and handlers.
  useEffect(() => {
    externalActionRef.current = {
      projects,
      projectList,
      spawnTabFor,
      openReminderChat,
      onDeleteProject,
      pushToast,
      markProjectInput,
    };
  });

  useEffect(() => {
    let unlisten: UnlistenFn | undefined;
    let disposed = false;
    void listen<ExternalAction>("external-action", async (event) => {
      const a = event.payload;
      const {
        projects,
        projectList,
        spawnTabFor,
        openReminderChat,
        onDeleteProject,
        pushToast,
        markProjectInput,
      } = externalActionRef.current;

      if (a.kind === "notify") {
        pushToast(a.level ?? "info", a.message ?? "");
        return;
      }

      if (a.kind === "tab") {
        // One more tab in a project that is already open (a dev server
        // started by a script): it must outlive the session that asked for
        // it, and stay visible next to the project's other tabs.
        if (!a.path || !a.run) {
          pushToast("error", "--tab-add : --path et --run sont requis");
          return;
        }
        const project = findProjectsByPath(projects, a.path)[0];
        if (!project) {
          pushToast("error", `Projet introuvable pour ${a.path}`);
          return;
        }
        // Not activated: the desktop view stays on the tab Alexis is in.
        // `--name` is the tab's fixed title: a dev server's terminal would
        // name it "cmd.exe".
        const spawned = await spawnTabFor(
          project,
          a.run,
          undefined,
          undefined,
          false,
          a.name,
        );
        pushToast(
          spawned ? "info" : "error",
          spawned
            ? `➕ ${a.name ?? a.run} lancé dans ${project.name}`
            : `Onglet non créé dans ${project.name}`,
        );
        return;
      }

      if (a.kind === "chat") {
        // A chat opened behind with its prompt (the TRINITX extension's
        // « Claude » button on a tweet): Alexis stays in Chrome, the chat's
        // end-of-turn notification brings him here.
        // Its errors bring the window forward: Alexis is waiting in Chrome.
        if (!a.path || !a.message) {
          pushToast(
            "error",
            "--chat-add : --path et un --prompt-file lisible sont requis",
          );
          bringMainForward();
          return;
        }
        const project = findProjectsByPath(projects, a.path)[0];
        if (!project) {
          pushToast("error", `Projet introuvable pour ${a.path}`);
          bringMainForward();
          return;
        }
        if ((await openReminderChat(project, a.message, false)) !== null) {
          pushToast(
            "info",
            `💬 ${a.name ?? "Chat"} ouvert dans ${project.name}`,
          );
        }
        return;
      }

      if (a.kind === "add" && a.path && a.name) {
        const existing = findProjectsByPath(projects, a.path)[0];
        if (existing) {
          // Idempotent: this worktree is already a project → just switch to it
          // instead of piling up duplicates on repeated /w calls.
          setActiveProjectId(existing.id);
          markProjectInput(existing.id);
          pushToast("info", `${a.name} déjà présent — basculé`);
          return;
        }
        const parent = parentOf(projects, a.path);
        const project: Project = {
          id: newProjectId(),
          name: a.name,
          path: a.path,
          color: a.color || parent?.color || "#a8a8a8",
          order: projectList.length,
          workspaceId: parent?.workspaceId ?? null,
        };
        setProjects((prev) => [...prev, project]);
        // Add the ccd tab BEFORE activating so the auto-spawn effect
        // (see "Auto-spawn first tab") sees a tab and skips the blank one.
        await spawnTabFor(project, a.run);
        setActiveProjectId(project.id);
        // A worktree opened by /w is where the user is about to work, so put it
        // in the sidebar's "Active" list right away instead of waiting for the
        // first keystroke — otherwise the project they just asked for lands
        // under "Inactive" and the sidebar auto-switches away from it.
        markProjectInput(project.id);
        pushToast("info", `➕ ${a.name} ajouté`);
        return;
      }

      if (a.kind === "remove" && a.path) {
        const matches = findProjectsByPath(projects, a.path);
        if (matches.length === 0) {
          pushToast("error", `Projet introuvable pour ${a.path}`);
          return;
        }
        // Remove ALL projects on this path (repeated adds can leave duplicates).
        matches.forEach((p) => onDeleteProject(p.id));
        if (a.after) {
          const parent = parentOf(projects, a.path);
          const cwd = parent?.path ?? pathRoot();
          void invoke("run_detached", { command: a.after, cwd });
        }
        const label =
          matches.length > 1
            ? `${matches[0].name} (×${matches.length})`
            : matches[0].name;
        pushToast("info", `➖ ${label} retiré — nettoyage worktree en cours`);
      }
    }).then((u) => {
      // If the component unmounted before listen() resolved, unlisten now so
      // the handler doesn't leak past the effect's lifetime.
      if (disposed) u();
      else unlisten = u;
    });
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, []);

  // ─── Workspace handlers ────────────────────────────────────────

  const onAddWorkspace = (name: string) => {
    const workspace: Workspace = {
      id: newWorkspaceId(),
      name,
      order: workspaces.length,
      collapsed: false,
    };
    setWorkspaces((prev) => [...prev, workspace]);
  };

  const onRenameWorkspace = (id: string, name: string) => {
    setWorkspaces((prev) =>
      prev.map((w) => (w.id === id ? { ...w, name } : w)),
    );
  };

  const onDeleteWorkspace = (id: string) => {
    removeShared("workspace", id);
    setWorkspaces((prev) =>
      prev.filter((w) => w.id !== id).map((w, idx) => ({ ...w, order: idx })),
    );
    setProjects((prev) =>
      prev.map((p) => (p.workspaceId === id ? { ...p, workspaceId: null } : p)),
    );
  };

  const onReorderWorkspaces = (oldIndex: number, newIndex: number) => {
    setWorkspaces((prev) => {
      const sorted = [...prev].sort((a, b) => a.order - b.order);
      const reordered = arrayMove(sorted, oldIndex, newIndex);
      return reordered.map((w, idx) => ({ ...w, order: idx }));
    });
  };

  const onToggleWorkspaceCollapsed = (id: string) => {
    setWorkspaces((prev) =>
      prev.map((w) => (w.id === id ? { ...w, collapsed: !w.collapsed } : w)),
    );
  };

  const onMoveProject = (
    projectId: string,
    targetWorkspaceId: string | null,
    insertBeforeProjectId: string | null,
  ) => {
    setProjects((prev) => {
      const moving = prev.find((p) => p.id === projectId);
      if (!moving) return prev;
      // Remove from current group, recompute orders for the source group.
      const others = prev.filter((p) => p.id !== projectId);
      // Build the list of projects in the target workspace (without the moved one).
      const inTarget = others
        .filter((p) => (p.workspaceId ?? null) === targetWorkspaceId)
        .sort((a, b) => a.order - b.order);
      let insertIdx = inTarget.length;
      if (insertBeforeProjectId) {
        const idx = inTarget.findIndex((p) => p.id === insertBeforeProjectId);
        if (idx >= 0) insertIdx = idx;
      }
      const updatedMoving: Project = {
        ...moving,
        workspaceId: targetWorkspaceId,
        // When entering a workspace, drop any standalone root placement.
        rootOrder: undefined,
      };
      const newTarget = [
        ...inTarget.slice(0, insertIdx),
        updatedMoving,
        ...inTarget.slice(insertIdx),
      ].map((p, idx) => ({ ...p, order: idx }));
      // Reassign order in the source group too.
      const sourceWs = moving.workspaceId ?? null;
      const newSource =
        sourceWs === targetWorkspaceId
          ? [] // already handled in newTarget
          : others
              .filter((p) => (p.workspaceId ?? null) === sourceWs)
              .sort((a, b) => a.order - b.order)
              .map((p, idx) => ({ ...p, order: idx }));
      // Other groups remain untouched.
      const untouched = others.filter((p) => {
        const ws = p.workspaceId ?? null;
        return ws !== targetWorkspaceId && ws !== sourceWs;
      });
      return [...untouched, ...newSource, ...newTarget];
    });
  };

  // Place a project as a standalone item amongst the root-level workspaces.
  // It becomes ungrouped and its `rootOrder` decides where it sits in the merged
  // root list (compared against `Workspace.order`).
  const onPlaceProjectInRoot = (projectId: string, rootOrder: number) => {
    setProjects((prev) => {
      const moving = prev.find((p) => p.id === projectId);
      if (!moving) return prev;
      const sourceWs = moving.workspaceId ?? null;
      const others = prev.filter((p) => p.id !== projectId);
      const updatedMoving: Project = {
        ...moving,
        workspaceId: null,
        order: 0,
        rootOrder,
      };
      // Renormalize the source group's order if the project is leaving a workspace.
      const newSource =
        sourceWs === null
          ? []
          : others
              .filter((p) => (p.workspaceId ?? null) === sourceWs)
              .sort((a, b) => a.order - b.order)
              .map((p, idx) => ({ ...p, order: idx }));
      const untouched = others.filter((p) => {
        const ws = p.workspaceId ?? null;
        return ws !== sourceWs && ws !== null;
      });
      const ungrouped = others.filter((p) => (p.workspaceId ?? null) === null);
      return [...untouched, ...newSource, ...ungrouped, updatedMoving];
    });
  };

  // Move a workspace to an arbitrary position in the merged root list (used when
  // dropping a workspace into a root gap that's adjacent to a standalone project).
  const onPlaceWorkspaceInRoot = (workspaceId: string, rootOrder: number) => {
    setWorkspaces((prev) =>
      prev.map((w) => (w.id === workspaceId ? { ...w, order: rootOrder } : w)),
    );
  };

  const onReorderTabs = (oldIndex: number, newIndex: number) => {
    if (!activeProjectId) return;
    // The bar lists this machine's tabs first: the other's keep their place.
    const here = tabs.filter((t) => t.projectId === activeProjectId).length;
    if (oldIndex >= here || newIndex >= here) return;
    setTabs((prev) => {
      const inProject = prev.filter((t) => t.projectId === activeProjectId);
      const reordered = arrayMove(inProject, oldIndex, newIndex);
      let i = 0;
      return prev.map((t) =>
        t.projectId === activeProjectId ? reordered[i++] : t,
      );
    });
  };

  // Panes a toolbar action already targeted. Their screen still looks blank
  // until the command echoes (or until TOOLBAR_RUN_DELAY_MS elapses on a fresh
  // spawn; a chat clicked here skips it), so a quick second click must not
  // pile a command onto them.
  const toolbarClaimedPanesRef = useRef<Set<string>>(new Set());
  // The link's state, for `runToolbarAction` whose `remote` hides the hook's.
  const remoteConnected = remote.connected;

  const runToolbarAction = useCallback(
    async (
      button: ActionButton,
      /** From the phone: its project and pane; the desktop view stays put.
       *  `chat`: it shows chats (the iPhone app, not the old web page). */
      remote?: { project: Project; paneId: string | null; chat?: boolean },
    ): Promise<string | null> => {
      // The desktop's click: the project on screen, the other machine's
      // included (its tab opens there).
      const project = remote?.project ?? shownProject;
      if (!project) return null;
      const sendCommand = async (
        paneId: string,
        /** A new tab's chat account (`spawnTabFor`); a reused shell's own
         *  without it. */
        chatAccount?: string,
      ) => {
        // Claude or Antigravity toolbar commands open as a chat rather than
        // typing into the terminal, for clients that support chats.
        const pane = tabsRef.current.map((t) => t.panes[paneId]).find(Boolean);
        const cwd = pane?.cwd ?? project.path;
        const openChat = (chat: PaneChat, account: string | undefined) => {
          startChat(paneId, chat, account);
          // Asked by the phone or the other machine: the tab opened behind,
          // maybe in a project not on screen here, whose panes never mount.
          // Started now, on the account the pane now holds, or the asker's
          // column ends « Conversation arrêtée » (`startChatOutOfSight`).
          // A pane gone meanwhile (its tab closed): no Claude Code for none.
          if (remote && pane)
            void startChatOutOfSight(
              paneId,
              startedChatAccount(pane.accountId, account),
              chat,
            );
        };
        const agyChat =
          remote && !remote.chat
            ? null
            : antigravityChatForCommand(button.command, cwd);
        if (agyChat) {
          openChat(agyChat, ANTIGRAVITY_ACCOUNT_ID);
          return;
        }
        const localChat =
          remote && !remote.chat
            ? null
            : localChatForCommand(button.command, cwd);
        if (localChat) {
          openChat(localChat, LOCAL_ACCOUNT_ID);
          return;
        }
        const chat =
          remote && !remote.chat ? null : chatForCommand(button.command, cwd);
        if (chat) {
          // A Claude command (ccd, ccdr, `claude --resume`) runs on Claude,
          // never on Antigravity picked for new tabs.
          openChat(chat, claudeChatAccount(chatAccount));
          return;
        }
        // Typed for a terminal-only client: the alias's open-chat request
        // must leave the pane a shell (`shellOnlyAliasRef`).
        if (remote && !remote.chat && localChatForCommand(button.command, cwd))
          shellOnlyAliasRef.current.set(paneId, Date.now() + 10_000);
        try {
          const text = button.command + "\r";
          const bytes = Array.from(new TextEncoder().encode(text));
          await paneInvoke(paneId, "send_input", { sessionId: paneId, bytes });
        } catch (e) {
          setError(String(e));
        }
      };
      // Running a toolbar action (ccd, ccdr, …) is deliberate user input:
      // surface the project in the sidebar "Active" tab, like typing would.
      // An active pane sitting on a bare prompt runs the command in place
      // rather than leaving an empty tab behind.
      const reusable = remote ? remote.paneId : activePaneIdOfActiveTab;
      const free =
        !!reusable &&
        !toolbarClaimedPanesRef.current.has(reusable) &&
        // A chat pane's shell sits idle under its chat: not a free shell.
        !tabsRef.current.some((t) => t.panes[reusable]?.chat) &&
        // A pane of the other machine does not take this one's shell command.
        !isRemote(reusable) &&
        isBlankShell(getFrame(reusable));
      // A new tab from this desktop follows the pc1 / Mac switch as the
      // « + » does (`buttonPlace`); one asked by the phone or the other
      // machine opens here.
      const place = remote
        ? free
          ? "reuse"
          : "local"
        : buttonPlace(
            project,
            {
              chosen: newTabHost,
              connected: remoteConnected,
              remoteProjectIds,
              local: LOCAL_HOST,
            },
            free,
          );
      if (place === "unavailable") {
        pushToast(
          "error",
          awayMessage("Bouton non lancé", otherHost(LOCAL_HOST)),
        );
        return null;
      }
      if (place === "remote") {
        // The other machine runs its own button of that id.
        try {
          const answer = await askRemoteTab(project.id, () =>
            peerRequest(
              runButtonAction(project.id, button.id),
              "Bouton non lancé",
            ),
          );
          const why = answeredError(answer);
          if (why) pushToast("error", `Bouton non lancé : ${why}`);
        } catch (e) {
          pushToast("error", e instanceof Error ? e.message : String(e));
        }
        return null;
      }
      if (place === "reuse" && reusable) {
        toolbarClaimedPanesRef.current.add(reusable);
        markProjectInput(project.id);
        await sendCommand(reusable);
        if (!remote) focusPaneElement(reusable);
        return paneToTab.current.get(reusable) ?? null;
      }
      const spawned = await spawnTabFor(
        project,
        undefined,
        undefined,
        undefined,
        !remote,
      );
      if (!spawned) return null;
      toolbarClaimedPanesRef.current.add(spawned.paneId);
      markProjectInput(project.id);
      // A chat starts in the same render as its tab: shown as a terminal
      // while it waited, the tab would start its pwsh for nothing
      // (`apply_shown`). Asked from afar, the tab opens behind and the wait
      // lets `tabsRef` hold the pane `startChatOutOfSight` needs.
      if (!remote && opensChat(button.command)) {
        void sendCommand(spawned.paneId, spawned.chatAccount);
        return spawned.tabId;
      }
      // Wait for pwsh + PSReadLine to be ready, then send the command.
      setTimeout(
        () => void sendCommand(spawned.paneId, spawned.chatAccount),
        TOOLBAR_RUN_DELAY_MS,
      );
      return spawned.tabId;
    },
    [
      shownProject,
      activePaneIdOfActiveTab,
      newTabHost,
      remoteConnected,
      remoteProjectIds,
      askRemoteTab,
      spawnTabFor,
      markProjectInput,
      startChat,
      pushToast,
    ],
  );

  // Bottom prompt bar: type (or send) the button's text into the active Claude
  // pane. Unlike runToolbarAction it targets the existing pane, never spawns.
  const runPromptAction = useCallback(
    async (
      button: ActionButton,
      /** From the phone: the pane it shows; the desktop focus stays put. */
      remotePaneId?: string,
    ) => {
      const paneId = remotePaneId ?? activePaneIdOfActiveTab;
      if (!paneId) return;
      // "keys" mode: send the captured shortcut bytes verbatim (no bracketed
      // paste, no submit) — exactly as if the user pressed the combo.
      if (button.mode === "keys") {
        if (!button.keys || button.keys.length === 0) return;
        try {
          await paneInvoke(paneId, "send_input", {
            sessionId: paneId,
            bytes: button.keys,
          });
          if (!remotePaneId) focusActivePane();
        } catch (e) {
          setError(String(e));
        }
        return;
      }
      // Claude enables bracketed paste (DEC 2004); wrap the text so embedded
      // newlines are inserted literally instead of submitting line-by-line.
      const bracketed = getFrame(paneId)?.bracketed_paste ?? false;
      const body = bracketed
        ? `\x1b[200~${button.command}\x1b[201~`
        : button.command;
      const payload = button.submit ? `${body}\r` : body;
      try {
        const bytes = Array.from(new TextEncoder().encode(payload));
        await paneInvoke(paneId, "send_input", { sessionId: paneId, bytes });
        if (!remotePaneId) focusActivePane();
      } catch (e) {
        setError(String(e));
      }
    },
    [activePaneIdOfActiveTab, focusActivePane],
  );

  // The phone's « resume » (and « Ouvrir » on a launched reminder, when no tab
  // runs its conversation any more). Already running in a tab: show that one,
  // never a second Claude on the same transcript (the desktop overlay does the
  // same). A chat's pane map names its old terminal's session, not its own:
  // `resumeSession` finds a chat by its own session.
  const resumeForPhone = useCallback(
    async (
      session: ClaudeSession,
      chat: boolean,
    ): Promise<RemoteActionResult> => {
      const panes = tabs.flatMap((t) =>
        Object.values(t.panes)
          .filter((p) => !p.chat)
          .map((p) => ({ tabId: t.id, paneId: p.id })),
      );
      const owners = await Promise.all(
        panes.map(({ paneId }) =>
          invoke<string | null>("pane_session_id", { paneId }).catch(
            () => null,
          ),
        ),
      );
      const live = panes.find((_, i) => owners[i] === session.id);
      if (live) return { tabId: live.tabId };
      const spawned = await resumeSession(session, false, chat);
      return spawned
        ? { tabId: spawned.tabId }
        : { error: "session non reprise" };
    },
    [tabs, resumeSession],
  );

  // Phone companion: actions relayed by the Rust server, run with the same
  // functions as the desktop UI. The desktop view never jumps to their tab.
  const handleRemoteAction = useCallback(
    async (
      action: RemoteAction,
      client: number,
    ): Promise<RemoteActionResult> => {
      switch (action.kind) {
        case "newTab": {
          const project = projects.find((p) => p.id === action.projectId);
          if (!project) return { error: "projet introuvable" };
          const spawned = await spawnTabFor(
            project,
            undefined,
            undefined,
            undefined,
            false,
          );
          if (!spawned) return { error: "onglet non créé" };
          // A client that shows chats (the iPhone app) gets a chat asleep, as
          // a project opened on the desktop: its sessions to resume, no
          // Claude Code until the first letter, the pane's shell idle under
          // it for a later switch (the user's choice of 02/11/2026). The old
          // web page reads terminals only: its shell, as before.
          if (action.chat === true) {
            const chat: PaneChat = { cwd: project.path, asleep: true };
            startChat(spawned.paneId, chat, spawned.chatAccount);
            // Opened behind, its project maybe not on screen here: started
            // now (asleep, no Claude Code yet), or the other machine's
            // column ends « Conversation arrêtée » (`startChatOutOfSight`).
            void startChatOutOfSight(
              spawned.paneId,
              startedChatAccount(undefined, spawned.chatAccount),
              chat,
            );
            traceSession(
              `${project.name}: tab asked by remote client ${client}, new pane ${spawned.paneId} (chat asleep)`,
            );
          }
          markProjectInput(project.id);
          return { tabId: spawned.tabId };
        }
        case "closeTab":
          await closeTab(action.tabId);
          return {};
        case "runButton": {
          const project = projects.find((p) => p.id === action.projectId);
          const button = actionButton(toolbarButtons, action.buttonId);
          if (!project || !button) return { error: "bouton introuvable" };
          const run = runToolbarAction(button, {
            project,
            paneId: action.paneId,
            chat: action.chat === true,
          });
          // The other machine's toolbar: answered before the link's wait
          // (10 s), the tab then found by its snapshot.
          const answered =
            action.origin === "peer"
              ? await answerInTime(run, () => {})
              : { value: await run };
          // Late: the tab is found by the snapshot once it opens.
          if (!answered) return {};
          return answered.value
            ? { tabId: answered.value }
            : { error: "onglet non créé" };
        }
        case "promptButton": {
          const button = actionButton(promptButtons, action.buttonId);
          if (!button) return { error: "bouton introuvable" };
          // A chat's input is the phone's own: a button that only types
          // gives its text back, one that submits runs as the desktop's
          // « Commandes » runs it (`phonePromptButton`).
          const pane = tabsRef.current
            .map((t) => t.panes[action.paneId])
            .find(Boolean);
          if (pane?.chat) {
            const live = liveChatState(pane.id);
            const run = phonePromptButton(button, (name) =>
              isListed(live.commands, live.slashCommands, name),
            );
            if (run.kind === "refuse") return { error: run.reason };
            if (run.kind === "type") return { text: run.text };
            if (run.kind === "panel")
              return { panel: { name: run.panel, query: run.query } };
            // A local chat's message waits for its model: answered at once,
            // as the phone's own messages (`runOrHold`).
            await runOrHold(
              pane.id,
              pane.accountId,
              run.kind === "bash"
                ? {
                    type: "bash",
                    chatId: pane.id,
                    id: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
                    command: run.command,
                  }
                : { type: "send", chatId: pane.id, text: run.text },
              "phone",
            );
            return {};
          }
          await runPromptAction(button, action.paneId);
          return {};
        }
        case "resume":
          return resumeForPhone(action.session, action.chat === true);
        // The « Rappels » tab: the reminder store's own functions
        // (`runReminderAction`). A launch opens its chat behind the tab
        // Alexis is on.
        case "remindersList":
        case "reminderLaunch":
        case "reminderAt":
        case "reminderRepeat":
        case "reminderDrop":
        case "reminderRequeue":
        case "reminderOpen":
        case "reminderPrompt": {
          const reminders = runReminderAction(action, {
            projects,
            launch: (project, prompt) =>
              openReminderChat(project, prompt, false, "phone"),
            tabOfPane: (paneId) => paneToTab.current.get(paneId) ?? null,
            findLivePane,
            resumeAsChat: (session) => resumeForPhone(session, true),
          });
          // The other machine's « Lancer » (its switch pointing here): its
          // answer before the link's wait (10 s), the chat then followed by
          // the snapshot and the reminders folder they share.
          if (action.kind === "reminderLaunch" && action.origin === "peer")
            return (await answerInTime(reminders, () => {}))?.value ?? {};
          return reminders;
        }
        case "setAccount":
          await accounts.setCurrent(action.accountId);
          return {};
        case "updateAccount":
          await accounts.update(action.accountId, {
            label: action.label,
            color: action.color,
          });
          return {};
        case "autoSwitch":
          setAutoSwitchOnLimit(action.on);
          return {};
        // The Mac page's artifact panel (Rust refuses these to the phone):
        // closed as the desktop's own buttons close it.
        case "artifactClose": {
          const { tabId, key } = action;
          if (
            typeof tabId !== "string" ||
            typeof key !== "string" ||
            !Object.prototype.hasOwnProperty.call(artifactsRef.current, tabId)
          ) {
            return { error: "onglet introuvable" };
          }
          changeArtifacts((state) => closeArtifact(state, tabId, key));
          return {};
        }
        case "artifactClosePanel": {
          const { tabId } = action;
          if (
            typeof tabId !== "string" ||
            !Object.prototype.hasOwnProperty.call(artifactsRef.current, tabId)
          ) {
            return { error: "onglet introuvable" };
          }
          changeArtifacts((state) => closePanel(state, tabId));
          return {};
        }
        case "chatOpen": {
          const pane = tabsRef.current
            .map((t) => t.panes[action.chatId])
            .find(Boolean);
          if (!pane?.chat) return { error: "Ce volet n’est plus un chat" };
          // Opened from the phone as from the desktop: one never started
          // (another project's) or ended starts on its session. A mere
          // catch-up never starts it: the desktop pane would then think it
          // runs (`attachLiveChat`).
          if (action.restart && attachLiveChat(pane.id, pane.accountId))
            await startLiveChat(pane.id, pane.accountId, pane.chat);
          // A catch-up of a chat whose server isn't running fails with
          // `SERVER_GONE`: Rust never starts a server for it (`chat.rs`).
          await chatCommand(
            pane.accountId,
            { type: "phone_replay", chatId: pane.id, to: phoneTarget(client) },
            "phone",
          );
          return {};
        }
        case "chatCommand": {
          const pane = tabsRef.current
            .map((t) => t.panes[action.chatId])
            .find(Boolean);
          if (!pane?.chat) return { error: "Ce volet n’est plus un chat" };
          const command = phoneChatCommand(
            pane.id,
            action.command,
            phoneTarget(client),
            pane.chat.cwd,
          );
          if (!command)
            return { error: "commande refusée depuis le téléphone" };
          // Withdrawn from the phone: its text goes back there, not here.
          if (command.type === "cancel_queued")
            markPhoneWithdrawal(pane.id, command.uuid);
          // A local chat's message or answer waits for its model, minutes
          // maybe: the phone gives up after 20 s and the user sends again.
          // Answered at once; the column shows it pending, and a refusal
          // (`runOrHold`).
          await runOrHold(pane.id, pane.accountId, command, "phone");
          return {};
        }
        // The other machine's tab menu and pane buttons on this machine's
        // tabs (peer link): run as here, on a tab and pane still here.
        case "tabAccount": {
          const tab = tabsRef.current.find((t) => t.id === action.tabId);
          if (!tab) return { error: "onglet introuvable" };
          const accountId = paneAccountId(action.accountId ?? undefined);
          if (
            accountId !== MAIN_ACCOUNT_ID &&
            !accounts.state?.accounts.some((a) => a.id === accountId)
          )
            return { error: "compte introuvable" };
          // Nothing to move is said over there, not read as done.
          const refusal = tabAccountRefusal(tab);
          if (refusal) return { error: refusal };
          // Its warning was answered over there: no dialog here. Panes
          // relaunch one after the other: past the link's wait (10 s), the
          // answer goes before the end, `switchTabAccount`'s toast here
          // tells the rest.
          const answer = await answerInTime(
            switchTabAccount(tab.id, accountId, true),
            () => {},
          );
          return answer?.value ? { error: answer.value } : {};
        }
        case "splitPane":
        case "closePane":
        case "setRatio": {
          const tab = tabsRef.current.find((t) => t.id === action.tabId);
          if (!tab) return { error: "onglet introuvable" };
          if (action.kind === "setRatio") {
            const ratio = clampRatio(action.ratio);
            if (
              ratio === null ||
              !isSplitPath(action.path) ||
              !leadsToSplit(tab.tree, action.path)
            )
              return { error: "séparation introuvable" };
            setPaneRatio(tab.id, action.path, ratio);
            return {};
          }
          if (
            !tab.panes[action.paneId] ||
            !collectPaneIds(tab.tree).includes(action.paneId)
          )
            return { error: "volet introuvable" };
          if (action.kind === "splitPane") {
            const created = await splitPane(
              tab.id,
              action.paneId,
              action.direction,
            );
            return created ? {} : { error: "volet non créé" };
          }
          await closePane(tab.id, action.paneId);
          return {};
        }
        case "chatToggle": {
          // Up to ~9 s for Claude's /exit: answered before the link's wait
          // (10 s), its refusal included (`TOGGLE_ANSWER_MS`), anything
          // later said by `onToggle`'s own toast here.
          const answer = await answerInTime(
            chatHandlers.onToggle(action.paneId, true),
            () => {},
            TOGGLE_ANSWER_MS,
          );
          return answer?.value ? { error: answer.value } : {};
        }
        case "chatKeepAccount":
          chatHandlers.onKeepAccount(action.paneId, action.on);
          return {};
        case "chatSessions":
        case "chatResume":
        case "chatRewindPoints":
        case "chatRewind":
        case "chatMcp": {
          const pane = tabsRef.current
            .map((t) => t.panes[action.chatId])
            .find(Boolean);
          if (!pane?.chat) return { error: "Ce volet n’est plus un chat" };
          // The desktop's own /resume, /rewind and /mcp, rules and all. A
          // send that fails is said to the phone that asked, not on the PC.
          // The other machine's window (`origin: "peer"`) is Alexis at a
          // desk: the chat comes back to this desktop, as typed here.
          const from = action.origin === "peer" ? "desktop" : "phone";
          const slash = slashActions(
            pane.id,
            pane.accountId,
            () => {},
            chatHandlers.liveSessions,
            from,
          );
          if (action.kind === "chatSessions")
            return { sessions: await slash.sessions() };
          if (action.kind === "chatRewindPoints")
            return { points: await slash.rewindPoints() };
          if (action.kind === "chatResume") {
            // A handoff's « en entier » from the other machine only: the
            // phone's fields pass through as sent (`relayed_action`).
            const why = await slash.resume(
              action.sessionId,
              action.origin === "peer" && action.whole === true
                ? { whole: true }
                : undefined,
            );
            if (why) return { error: why };
            await slash.sent?.();
            return {};
          }
          if (action.kind === "chatRewind") {
            const why = slash.rewind(
              { uuid: action.before, text: "" },
              action.mode,
            );
            if (why) return { error: why };
            await slash.sent?.();
            return {};
          }
          const asked = mcpAction(
            pane.id,
            pane.accountId,
            action.server,
            action.action,
            from,
          );
          // The other machine gets its answer before the link's wait (10 s;
          // a reconnection may take up to 60 s): a later outcome is said
          // here, its sign-in page opened here, the only browser left.
          const answer =
            action.origin === "peer"
              ? await answerInTime(asked, (late) => {
                  if (late.status === "rejected")
                    pushToast(
                      "error",
                      `Action MCP impossible : ${late.reason instanceof Error ? late.reason.message : String(late.reason)}`,
                    );
                  else if (late.value) void openUrl(late.value).catch(() => {});
                })
              : { value: await asked };
          const authUrl = answer?.value;
          // Signed in on the PC: its browser holds the sign-in's callback.
          // Asked by the other machine: here only for a callback to this
          // machine's own server, else that machine opens it.
          if (
            authUrl &&
            (action.origin !== "peer" || authOpensOnOwner(authUrl))
          )
            void openUrl(authUrl).catch(() => {});
          return authUrl ? { authUrl } : {};
        }
      }
    },
    [
      projects,
      spawnTabFor,
      startChat,
      markProjectInput,
      closeTab,
      toolbarButtons,
      runToolbarAction,
      promptButtons,
      runPromptAction,
      resumeForPhone,
      openReminderChat,
      findLivePane,
      accounts,
      switchTabAccount,
      splitPane,
      closePane,
      setPaneRatio,
      chatHandlers,
      changeArtifacts,
      pushToast,
    ],
  );
  useRemoteActions(handleRemoteAction);

  // The panel shows the artifacts of the tab on screen, if it has any.
  const tabEntry = activeTabId ? artifacts[activeTabId] : undefined;
  const tabArtifacts = hasPanel(tabEntry) ? tabEntry : undefined;

  if (!loaded) {
    return (
      <div className="flex h-screen w-screen items-center justify-center bg-zinc-950 text-xs text-zinc-600">
        loading…
      </div>
    );
  }

  const menuTab = tabMenu
    ? displayTabs.find((t) => t.id === tabMenu.tabId)
    : undefined;
  const projectMenuHideTabId = projectMenu?.hideTabId;
  // A tab of the other machine: its accounts, its Claude panes as its
  // snapshot tells them (`remoteTabAccountMenu`).
  const menuRemote =
    menuTab && isRemoteHost(menuTab.host, LOCAL_HOST)
      ? remoteTabAccountMenu(menuTab, remote.claudePaneIds)
      : null;
  const menuClaudePane =
    menuTab && !menuRemote
      ? Object.values(menuTab.panes).find(
          (p) =>
            !(p.chat && isAntigravityAccount(p.accountId)) &&
            stateFromTitle(p.title) !== null,
        )
      : undefined;
  const menuAccounts = menuRemote
    ? peerState?.accounts?.accounts
    : accounts.state?.accounts;

  return (
    <div
      className="relative flex h-screen w-screen bg-zinc-950 text-zinc-100"
      data-glass={background.glass ? "on" : "off"}
      style={background.glass ? { background: background.css } : undefined}
    >
      {sidepanelOpen && (
        <Sidepanel
          projects={allProjects}
          workspaces={workspaces}
          activeProjectId={activeProjectId}
          onActivate={(projectId) => {
            setSessionPreview(null);
            setActiveProjectId(projectId);
          }}
          onAdd={() => setAddOpen(true)}
          onAddWorkspace={() => setWorkspaceDialog({ mode: "create" })}
          onProjectContextMenu={(project, x, y, hideTabId) =>
            // Rename, colour, delete and move touch the common list: a project
            // of the other machine outside it (an older build there) has none.
            isRemoteHost(project.host, LOCAL_HOST) &&
            !projectList.some((p) => p.id === project.id)
              ? undefined
              : setProjectMenu({ project, x, y, hideTabId })
          }
          onTabContextMenu={(tabId, x, y) => setSidebarTabMenu({ tabId, x, y })}
          onCloseProjectTabs={requestCloseProjectTabs}
          onCloseTab={requestCloseTab}
          onWorkspaceContextMenu={(workspace, x, y) =>
            setWorkspaceMenu({ workspace, x, y })
          }
          onMoveProject={onMoveProject}
          onPlaceProjectInRoot={onPlaceProjectInRoot}
          onReorderWorkspaces={onReorderWorkspaces}
          onPlaceWorkspaceInRoot={onPlaceWorkspaceInRoot}
          onToggleWorkspaceCollapsed={onToggleWorkspaceCollapsed}
          onReorderActive={onReorderActive}
          onRestoreSession={
            lastSession && lastSession.tabs.length > 0
              ? restoreLastSession
              : null
          }
          onOpenSessions={() => setSessionsOpen(true)}
          trafficLightRoom={isMacOS}
          onActivateTab={(projectId, tabId) => {
            setSessionPreview(null);
            onActivateProjectTab(projectId, tabId);
          }}
          tabs={displayTabs}
          paneAgentStates={displayPaneStates}
          activeTabIdByProject={activeTabIdByProject}
          activeProjectIds={displayActiveProjectIds}
          newTabHost={effectiveNewTabHost(
            newTabHost,
            remote.connected,
            LOCAL_HOST,
          )}
          onNewTabHostChange={setNewTabHost}
          hiddenTabIds={hiddenSidebarTabIds}
          accountMarks={displayAccountMarks}
          update={updateReady}
          remindersPanel={
            <RemindersButton
              projects={allProjects}
              onLaunch={openReminderChat}
              launchAway={launchReminderAway}
              openPane={openPane}
              findLivePane={findLivePane}
              openSession={openSessionPreview}
              onToast={pushToast}
            />
          }
          accountsPanel={
            accounts.state && (
              <AccountsPanel
                state={accounts.state}
                onSelect={(id) => void accounts.setCurrent(id)}
                onAdd={() => void addAccount()}
                onLogin={(id) => void loginAccount(id)}
                onRename={(id, label) => void accounts.update(id, { label })}
                onRecolor={(id, color) => void accounts.update(id, { color })}
                onRotation={(id, rotation) =>
                  void accounts.update(id, { rotation })
                }
                onRemove={(id) => void accounts.remove(id)}
                openPanesByAccount={openPanesByAccount}
              />
            )
          }
        />
      )}

      {/* The title row (tabs, window buttons) runs the whole width: the
          artifact panel opens below it, beside the toolbar and the panes,
          never pushing the window buttons into the middle (05/11/2026). */}
      <div className="flex min-w-0 flex-1 flex-col overflow-hidden">
        <TabBar
          leadingGap={isMacOS && !sidepanelOpen}
          tabs={visibleTabs}
          activeTabId={activeTabId}
          bellTabs={bellTabs}
          accountMarks={displayAccountMarks}
          onActivate={(tabId) => {
            setSessionPreview(null);
            onActivateTab(tabId);
          }}
          onClose={requestCloseTab}
          onContextMenu={(tabId, x, y) => {
            // A single account has nothing to switch to: the tab's own
            // machine's, the other one's for its tabs.
            const tab = visibleTabs.find((t) => t.id === tabId);
            const list =
              tab && isRemoteHost(tab.host, LOCAL_HOST)
                ? peerState?.accounts?.accounts
                : accounts.state?.accounts;
            if ((list?.length ?? 0) >= 2) {
              setTabMenu({ tabId, x, y });
            }
          }}
          onSpawn={() => shownProject && openNewTab(shownProject)}
          onReorder={onReorderTabs}
          disabled={!shownProject}
        />

        <div className="flex min-h-0 flex-1 overflow-hidden">
          <div className="flex min-w-0 flex-1 flex-col overflow-hidden">
            <Toolbar
              buttons={toolbarButtons}
              onRunAction={runToolbarAction}
              onOpenSettings={() => setSettingsOpen(true)}
              onToggleChrome={toggleChromePanel}
              chromeShown={
                !!activePaneIdOfActiveTab &&
                tabArtifacts?.activeKey === chromeKey(activePaneIdOfActiveTab)
              }
              disabled={!shownProject}
              sidepanelOpen={sidepanelOpen}
              onToggleSidepanel={() => setSidepanelOpen((v) => !v)}
              sidepanelBadge={<RemindersDot />}
              accountChip={
                accounts.state &&
                (accounts.state.accounts.length > 1 ||
                  accounts.state.local ||
                  accounts.state.antigravity) ? (
                  <AccountChip
                    state={accounts.state}
                    onSelect={(id) => void accounts.setCurrent(id)}
                  />
                ) : null
              }
              paneMode={
                activeModePane &&
                !(
                  activeModePane.chat &&
                  isAntigravityAccount(activeModePane.accountId)
                ) ? (
                  <ChatModeToggle
                    mode={activeModePane.chat ? "chat" : "terminal"}
                    busy={chatHandlers.switching.has(activeModePane.id)}
                    blocked={terminalBlock}
                    onSwitch={() =>
                      void chatHandlers.onToggle(activeModePane.id)
                    }
                  />
                ) : null
              }
            />

            {error && (
              <div className="mx-4 mt-2 flex items-start gap-3 rounded border border-red-800 bg-red-950/50 px-3 py-2 text-sm text-red-300">
                <span className="flex-1 break-words">{error}</span>
                <button
                  type="button"
                  aria-label="Dismiss error"
                  onClick={() => setError(null)}
                  className="-mr-1 rounded px-1.5 py-0.5 text-red-400 transition-colors hover:bg-red-900/40 hover:text-red-200"
                >
                  ×
                </button>
              </div>
            )}

            <div
              ref={paneHostRef}
              className="relative flex flex-1 overflow-hidden"
            >
              {sessionPreview ? (
                <div className="flex min-h-0 min-w-0 flex-1 flex-col">
                  <div className="flex shrink-0 items-center gap-3 border-b border-zinc-800 px-4 py-2.5">
                    <div className="min-w-0 flex-1 truncate text-sm text-zinc-100">
                      {sessionPreview.title}
                    </div>
                    <button
                      type="button"
                      onClick={() => {
                        const session = sessionPreview;
                        setSessionPreview(null);
                        void resumeSession(session);
                      }}
                      className="shrink-0 rounded border border-sky-600/50 bg-sky-600/15 px-2.5 py-1.5 text-xs text-sky-300 hover:bg-sky-600/25"
                    >
                      Reprendre
                    </button>
                    <button
                      type="button"
                      onClick={() => setSessionPreview(null)}
                      className="shrink-0 rounded border border-zinc-700 px-2.5 py-1.5 text-xs text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100"
                    >
                      Fermer
                    </button>
                  </div>
                  <div className="min-h-0 flex-1">
                    <ModernConversationView
                      key={sessionPreview.id}
                      paneId={null}
                      transcript={{
                        sessionId: sessionPreview.id,
                        path: sessionPreview.path,
                      }}
                      filters={convFilters}
                      onFiltersChange={setConvFilters}
                      density={toolDensity}
                      palette={palette}
                      backgroundCss={
                        background.glass ? background.css : undefined
                      }
                      isActive
                      onToast={pushToast}
                    />
                  </div>
                </div>
              ) : !shownProject ? (
                <div className="flex flex-1 items-center justify-center text-sm text-zinc-500">
                  {projects.length === 0
                    ? "no project yet — add one in the sidepanel"
                    : "select a project in the sidepanel"}
                </div>
              ) : null}
              {!sessionPreview && shownProject && visibleTabs.length === 0 && (
                <div className="flex flex-1 flex-col items-center justify-center gap-1 text-sm text-zinc-500">
                  <span>no tab open</span>
                  <span className="text-xs text-zinc-600">
                    {primaryShortcut("T")}, or the + in the tab bar, to open one
                  </span>
                </div>
              )}
              {!sessionPreview &&
                shownProject &&
                visibleTabs.map((tab) => (
                  <div
                    key={tab.id}
                    className={`flex min-h-0 min-w-0 flex-1 ${
                      tab.id === activeTabId ? "" : "hidden"
                    }`}
                  >
                    <PromptButtonsContext.Provider value={promptButtons}>
                      <PaneTreeView
                        tree={tab.tree}
                        panes={tab.panes}
                        activePaneId={tab.activePaneId}
                        font={font}
                        palette={palette}
                        useWebGPU={useWebGPU}
                        editorProtocol={editorProtocol}
                        showMessageFrames={messageFramesEnabled}
                        onToast={pushToast}
                        inputRailEnabled={navRailEnabled}
                        onActivate={(paneId) => focusPane(tab.id, paneId)}
                        onUserInput={() => {
                          markProjectInput(tab.projectId);
                          revealSidebarTab(tab.id);
                        }}
                        // The other machine's tabs: split, closed and resized
                        // there, over the link (`useRemotePaneLayout`).
                        onContextMenu={(paneId, x, y) =>
                          setPaneMenu({
                            tabId: tab.id,
                            paneId,
                            x,
                            y,
                            remote: isRemoteHost(tab.host, LOCAL_HOST),
                          })
                        }
                        onSetRatio={(path, ratio) =>
                          isRemoteHost(tab.host, LOCAL_HOST)
                            ? remoteLayout.drag(tab.id, path, ratio)
                            : setPaneRatio(tab.id, path, ratio)
                        }
                        onSettleRatio={
                          isRemoteHost(tab.host, LOCAL_HOST)
                            ? (path, ratio) =>
                                remoteLayout.settle(tab.id, path, ratio)
                            : undefined
                        }
                        chat={chatHandlers}
                        shown={tab.id === activeTabId}
                      />
                    </PromptButtonsContext.Provider>
                  </div>
                ))}
              {!sessionPreview &&
                shownProject &&
                promptBarEnabled &&
                activePaneIsClaude && (
                  <FloatingPromptBar
                    hostRef={paneHostRef}
                    buttons={promptButtons}
                    onRunAction={runPromptAction}
                    background={palette.bg}
                  />
                )}
            </div>
          </div>

          {activeTabId && tabArtifacts && (
            <ArtifactPanel
              items={tabArtifacts.items}
              activeKey={tabArtifacts.activeKey}
              onSelect={(key) =>
                changeArtifacts((state) => ({
                  state: selectArtifact(state, activeTabId, key),
                  closed: [],
                }))
              }
              onCloseItem={(key) =>
                changeArtifacts((state) =>
                  closeArtifact(state, activeTabId, key),
                )
              }
              onCloseAll={() =>
                changeArtifacts((state) => closePanel(state, activeTabId))
              }
              onWidthChange={setArtifactWidth}
              onSnipped={pasteSnipInClaude}
              onSnipFailed={onSnipFailed}
              onChromeShown={onChromeShown}
              opencliOwner={opencliOwner}
            />
          )}
        </div>
      </div>

      <AddProjectDialog
        open={addOpen}
        onCancel={() => setAddOpen(false)}
        onSubmit={onAddProject}
      />

      <SessionsOverlay
        open={sessionsOpen}
        onClose={closeSessions}
        initialSession={sessionsFocus}
        onResume={resumeSession}
        livePaneBySession={livePaneBySession}
        onFocusPane={revealPane}
        projects={projects}
      />

      {projectMenu && (
        <ProjectContextMenu
          x={projectMenu.x}
          y={projectMenu.y}
          workspaces={workspaces}
          currentWorkspaceId={projectMenu.project.workspaceId}
          onRename={() => setRenameTarget(projectMenu.project)}
          onChangeColor={() => setColorTarget(projectMenu.project)}
          onDelete={async () => {
            const proj = projectMenu.project;
            const ok = await ask(`Delete project "${proj.name}"?`, {
              title: "Delete project",
              kind: "warning",
            });
            if (ok) onDeleteProject(proj.id);
          }}
          onMoveToWorkspace={(workspaceId) =>
            onMoveProject(projectMenu.project.id, workspaceId, null)
          }
          onHideUntilRestart={
            projectMenuHideTabId
              ? () => hideSidebarTab(projectMenuHideTabId)
              : undefined
          }
          onClose={() => setProjectMenu(null)}
        />
      )}

      {sidebarTabMenu && (
        <SidebarTabContextMenu
          x={sidebarTabMenu.x}
          y={sidebarTabMenu.y}
          onHide={() => hideSidebarTab(sidebarTabMenu.tabId)}
          onClose={() => setSidebarTabMenu(null)}
        />
      )}

      {workspaceMenu && (
        <WorkspaceContextMenu
          x={workspaceMenu.x}
          y={workspaceMenu.y}
          onRename={() =>
            setWorkspaceDialog({
              mode: "rename",
              workspace: workspaceMenu.workspace,
            })
          }
          onDelete={async () => {
            const ws = workspaceMenu.workspace;
            const ok = await ask(
              `Delete workspace "${ws.name}"? Its projects will become ungrouped.`,
              { title: "Delete workspace", kind: "warning" },
            );
            if (ok) onDeleteWorkspace(ws.id);
          }}
          onClose={() => setWorkspaceMenu(null)}
        />
      )}

      <WorkspaceDialog
        open={!!workspaceDialog}
        title={
          workspaceDialog?.mode === "rename"
            ? "Rename workspace"
            : "New workspace"
        }
        initialValue={
          workspaceDialog?.mode === "rename"
            ? workspaceDialog.workspace.name
            : ""
        }
        onCancel={() => setWorkspaceDialog(null)}
        onSubmit={(name) => {
          if (!workspaceDialog) return;
          if (workspaceDialog.mode === "create") {
            onAddWorkspace(name);
          } else {
            onRenameWorkspace(workspaceDialog.workspace.id, name);
          }
          setWorkspaceDialog(null);
        }}
      />

      {tabMenu && menuTab && menuAccounts && (
        <TabContextMenu
          x={tabMenu.x}
          y={tabMenu.y}
          accounts={menuAccounts}
          currentAccountId={
            menuRemote
              ? menuRemote.currentAccountId
              : paneAccountId(
                  (menuClaudePane ?? menuTab.panes[menuTab.activePaneId])
                    ?.accountId,
                )
          }
          hasClaude={
            menuRemote ? menuRemote.paneIds.length > 0 : !!menuClaudePane
          }
          onSwitchAccount={(id) =>
            void (menuRemote
              ? switchRemoteTabAccount(menuTab, id)
              : switchTabAccount(tabMenu.tabId, id))
          }
          onDismiss={() => setTabMenu(null)}
        />
      )}

      {paneMenu && (
        <PaneContextMenu
          x={paneMenu.x}
          y={paneMenu.y}
          canClose={true}
          onSplitHorizontal={() =>
            paneMenu.remote
              ? remoteLayout.split(
                  paneMenu.tabId,
                  paneMenu.paneId,
                  "horizontal",
                )
              : splitPane(paneMenu.tabId, paneMenu.paneId, "horizontal")
          }
          onSplitVertical={() =>
            paneMenu.remote
              ? remoteLayout.split(paneMenu.tabId, paneMenu.paneId, "vertical")
              : splitPane(paneMenu.tabId, paneMenu.paneId, "vertical")
          }
          onClose={() =>
            paneMenu.remote
              ? remoteLayout.close(paneMenu.tabId, paneMenu.paneId)
              : closePane(paneMenu.tabId, paneMenu.paneId)
          }
          onDismiss={() => setPaneMenu(null)}
        />
      )}

      <RenameDialog
        open={!!renameTarget}
        initialValue={renameTarget?.name ?? ""}
        onCancel={() => setRenameTarget(null)}
        onSubmit={(name) => {
          if (renameTarget) onRenameProject(renameTarget.id, name);
          setRenameTarget(null);
        }}
      />

      <ColorPickerDialog
        open={!!colorTarget}
        initialValue={colorTarget?.color ?? "#000000"}
        onCancel={() => setColorTarget(null)}
        onSubmit={(color) => {
          if (colorTarget) onChangeColor(colorTarget.id, color);
          setColorTarget(null);
        }}
      />

      <SettingsDialog
        open={settingsOpen}
        onClose={() => setSettingsOpen(false)}
        buttons={toolbarButtons}
        onChangeButtons={changeToolbarButtons}
        onSettleButtons={settleToolbarButtons}
        promptButtons={promptButtons}
        onChangePromptButtons={changePromptButtons}
        onSettlePromptButtons={settlePromptButtons}
        sleepAfterMs={sleepAfterMs}
        onChangeSleepAfterMs={changeShared.sleepAfterMs}
        promptBarEnabled={promptBarEnabled}
        onChangePromptBarEnabled={changeShared.promptBarEnabled}
        font={font}
        onChangeFont={setFont}
        paletteId={paletteId}
        onChangePaletteId={changeShared.paletteId}
        backgroundId={backgroundId}
        onChangeBackgroundId={changeShared.backgroundId}
        useWebGPU={useWebGPU}
        onChangeUseWebGPU={setUseWebGPU}
        scrollbackLines={scrollbackLines}
        onChangeScrollbackLines={changeShared.scrollbackLines}
        customPalette={customPalette}
        onChangeCustomPalette={changeShared.customPalette}
        editorProtocol={editorProtocol}
        onChangeEditorProtocol={changeShared.editorProtocol}
        notifStyle={notifStyle}
        onChangeNotifStyle={changeShared.notifStyle}
        notifFullscreen={notifFullscreen}
        onChangeNotifFullscreen={changeShared.notifFullscreen}
        notifWidth={notifWidth}
        onChangeNotifWidth={changeShared.notifWidth}
        navRailEnabled={navRailEnabled}
        onChangeNavRailEnabled={changeShared.navRailEnabled}
        messageFramesEnabled={messageFramesEnabled}
        onChangeMessageFramesEnabled={changeShared.messageFramesEnabled}
        autoScrollReplyEnabled={autoScrollReplyEnabled}
        onChangeAutoScrollReplyEnabled={changeShared.autoScrollReplyEnabled}
        autoRestoreSession={autoRestoreSession}
        onChangeAutoRestoreSession={changeShared.autoRestoreSession}
        autoSwitchOnLimit={autoSwitchOnLimit}
        onChangeAutoSwitchOnLimit={setAutoSwitchOnLimit}
        toolDensity={toolDensity}
        onChangeToolDensity={changeShared.toolDensity}
      />
      <Toaster
        toasts={toasts}
        right={16 + (tabArtifacts ? artifactWidth : 0)}
      />
    </div>
  );
}
