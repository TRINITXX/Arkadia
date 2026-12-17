import { useEffect, useState } from "react";
import ReactDOM from "react-dom/client";
import { Users } from "lucide-react";
import "@/styles/app.css";
import { RemindersButton } from "@/components/RemindersButton";
import { RemindersDot } from "@/components/RemindersDot";
import { Sidepanel } from "@/components/Sidepanel";
import { Toolbar } from "@/components/Toolbar";
import type { AgentStateValue } from "@/lib/agentState";
import { publishHistory, publishReminders } from "@/lib/reminderStore";
import type { HistoryEntry, Reminder } from "@/lib/reminders";
import {
  busySessions,
  NO_UPDATE,
  type UpdateReadyView,
} from "@/lib/updateReady";
import type { Project, Tab, ToolbarButton } from "@/types";

/**
 * Dev-only page (not in the build): the real sidebar fed with made-up
 * reminders through its real store (`reminderStore`), for screenshots
 * without the app. `?v=reminders`: the « Rappels » menu open on « À lancer »,
 * its 2nd row unfolded; `?v=reminders-next`: on « À venir », a series
 * unfolded; `?v=reminders-done`: on « Faits », a launched row unfolded (the
 * clicks are simulated: `#ready` appears once the last is made). `?v=folded`:
 * the sidebar folded, the due reminders' dot on the toolbar's button that
 * unfolds it. The « Mettre à jour » button, its hook's result made up:
 * `?v=update` (nothing busy), `?v=update-confirm` (the confirmation every
 * click opens, nothing busy), `?v=update-busy` (the popover open on two
 * busy sessions), `?v=update-waiting` (a deferred restart waits, popover open),
 * `?v=update-error` (a refusal under the button). The sidebar folded shows
 * no bottom block, so the button has no folded form.
 */
const variant = new URLSearchParams(window.location.search).get("v");
const folded = variant === "folded";

const projects: Project[] = [
  {
    id: "ark",
    name: "Arkadia",
    path: "C:\\Arkadia",
    color: "#a1a1aa",
    order: 0,
    activeOrder: 0,
  },
  {
    id: "life",
    name: "GTA 6 Life App",
    path: "C:\\GTA 6 Life App",
    color: "#f472b6",
    order: 1,
    activeOrder: 1,
  },
  {
    id: "gta",
    name: "GTA 6",
    path: "C:\\GTA 6",
    color: "#f59e0b",
    order: 2,
    activeOrder: 2,
  },
  {
    id: "cockpit",
    name: "Cockpit",
    path: "C:\\Cockpit",
    color: "#34d399",
    order: 3,
    activeOrder: 3,
  },
  // Not active: where a reminder for an unknown conversation goes.
  {
    id: "cd",
    name: "Claude Desktop",
    path: "C:\\Claude Desktop",
    color: "#60a5fa",
    order: 4,
  },
];

function tab(id: string, projectId: string, title: string, chat = true): Tab {
  const paneId = `${id}-p`;
  return {
    id,
    projectId,
    tree: { kind: "leaf", paneId },
    activePaneId: paneId,
    panes: {
      [paneId]: {
        id: paneId,
        title,
        cwd: null,
        ...(chat ? { chat: { cwd: "C:\\" } } : {}),
      },
    },
  };
}

const tabs: Tab[] = [
  tab("t1", "ark", "Crash de Chrome au lancement"),
  tab("t2", "ark", "Note vocale envoyée en double"),
  tab("t3", "ark", "Habitudes d'utilisation d'Arkadia"),
  // A plain shell: listed too, with a hollow dot instead of a badge.
  tab("t6", "ark", "C:\\Program Files\\PowerShell\\7\\pwsh.exe", false),
  tab("t4", "life", "Paywall et code promo"),
  tab("t7", "gta", "Contact des artisans de Lyon"),
  tab("t5", "cockpit", "Revenus BidMachine de la semaine"),
];

const busy: AgentStateValue = { kind: "busy" };
const states: Record<string, AgentStateValue> = {
  "t1-p": busy,
  "t2-p": { kind: "waiting", session_id: "s2", questionPending: true },
  // A visual's choices wait: the red ring, busy and waiting.
  "t3-p": { kind: "waiting", session_id: "s3", visualPending: true },
  "t4-p": { kind: "waiting", session_id: "s4", sessionDone: true },
  "t5-p": { kind: "busy", visualPending: true },
  "t7-p": { kind: "waiting", session_id: "s7" },
};

const now = Date.now();

const HOUR = 3_600_000;

/** `h` hours before now. */
const ago = (h: number) => new Date(now - h * HOUR).toISOString();

/** `d` days on, at `hour` o'clock local time. */
function inDays(d: number, hour = 9): string {
  const date = new Date(now);
  return new Date(
    date.getFullYear(),
    date.getMonth(),
    date.getDate() + d,
    hour,
  ).toISOString();
}

// Due: three projects, two series.
const due: Reminder[] = [
  {
    id: "d1",
    conversation: "GTA 6 Life App",
    subject: "Rappel : bilan du matin des essais de l'appli",
    prompt:
      "Fais le bilan des essais de l'appli depuis hier soir : nombre d'installations, de sessions et de plantages. Compare avec la veille et dis-moi si un chiffre sort de l'ordinaire.",
    at: ago(1),
    repeat: { every: 1, unit: "day" },
  },
  {
    id: "d2",
    conversation: "GTA 6 Life App",
    subject: "Rappel : verdict d'Apple sur la 1.2.4 iPhone",
    prompt:
      "Regarde dans App Store Connect où en est la version 1.2.4 : acceptée, refusée ou encore en attente. Si elle est refusée, résume le motif et propose la correction la plus courte.",
    at: ago(6),
  },
  {
    id: "d3",
    conversation: "GTA 6 Life App",
    subject: "Rappel : taille des comptes GTA 6 Life du 10/12",
    prompt:
      "Relève la taille des comptes GTA 6 Life à la date du 10/12 et compare avec le relevé du 3/12. Donne l'écart en chiffres et en pourcentage.",
    at: ago(20),
  },
  {
    id: "d4",
    conversation: "Cockpit",
    subject: "Rappel : check-up quotidien du contenu manquant",
    prompt:
      "Passe en revue les écrans du Cockpit et liste ce qui manque : textes vides, images absentes, liens morts. Classe le tout par écran et signale ce qui bloque une mise en ligne.",
    at: ago(2),
    repeat: { every: 1, unit: "day" },
  },
  {
    id: "d5",
    conversation: "Cockpit",
    subject: "Rappel : relire le tableau de bord BidMachine",
    prompt:
      "Relis le tableau de bord BidMachine de la semaine : revenus, taux de remplissage et eCPM par réseau. Note les baisses de plus de 10 % et propose une cause probable.",
    at: ago(30),
  },
  {
    id: "d6",
    conversation: "GTA 6",
    subject: "Rappel : litige AliExpress du processeur",
    prompt:
      "Reprends le litige ouvert sur AliExpress pour le processeur qui n'est jamais arrivé. Rédige le message à envoyer au vendeur, en rappelant les dates et le numéro de suivi.",
    at: ago(4),
  },
  {
    id: "d7",
    conversation: "GTA 6",
    subject: "Rappel : relancer les 3 artisans sans réponse",
    prompt:
      "Prépare une relance courte et polie pour chacun des trois artisans qui n'ont pas répondu. Reprends la date de mon premier message et propose un créneau d'appel.",
    at: ago(50),
  },
];

// To come: nine, three of them series (one with an end).
const upcoming: Reminder[] = [
  {
    id: "u1",
    conversation: "GTA 6 Life App",
    subject: "Rappel : point hebdo sur les comptes GTA 6 Life",
    prompt:
      "Fais le point sur les comptes GTA 6 Life de la semaine : nouveaux, actifs et supprimés. Mets les chiffres en regard de la semaine précédente.",
    at: inDays(2, 9),
    repeat: { every: 1, unit: "week" },
  },
  {
    id: "u2",
    conversation: "Arkadia",
    subject: "Rappel : sauvegarde mensuelle des paramètres",
    prompt:
      "Copie le dossier des paramètres d'Arkadia dans les sauvegardes et vérifie que le fichier se relit. Supprime les copies de plus de trois mois.",
    at: inDays(12, 10),
    repeat: { every: 1, unit: "month" },
  },
  {
    id: "u3",
    conversation: "GTA 6 Life App",
    subject: "Rappel : retour de la review de la 1.2.5",
    prompt:
      "Vérifie si la review de la 1.2.5 est revenue. Si oui, résume les remarques et classe-les par urgence.",
    at: inDays(4, 9),
    repeat: { every: 1, unit: "day", times: 5 },
  },
  {
    id: "u4",
    conversation: "Arkadia",
    subject: "Rappel : lire la sonde des gels du PC",
    prompt:
      "Lis le journal de la sonde des gels et compte les blocages depuis lundi. Dis-moi si l'un d'eux tombe pendant une compilation.",
    at: inDays(1, 9),
  },
  {
    id: "u5",
    conversation: "Arkadia",
    subject: "Rappel : conso de tokens après la compaction",
    prompt:
      "Compare la consommation de tokens des conversations compactées avec celle d'avant la compaction. Donne l'économie moyenne par conversation.",
    at: inDays(3, 14),
  },
  {
    id: "u6",
    conversation: "GTA 6",
    subject: "Rappel : relancer l'artisan de Lyon",
    prompt:
      "Relance l'artisan de Lyon pour le devis de la menuiserie. Rappelle que la réponse est attendue avant la fin du mois.",
    at: inDays(1, 11),
  },
  {
    id: "u7",
    conversation: "GTA 6",
    subject: "Rappel : prix du lot de ressources 3D",
    prompt:
      "Compare le prix du lot de ressources 3D chez les trois vendeurs retenus. Garde la livraison et la licence dans le calcul.",
    at: inDays(5, 9),
  },
  {
    id: "u8",
    conversation: "Cockpit",
    subject: "Rappel : comparer BidMachine et AppLovin",
    prompt:
      "Mets côte à côte les revenus de BidMachine et d'AppLovin sur les trente derniers jours. Dis lequel remplit le mieux et à quel eCPM.",
    at: inDays(2, 16),
  },
  {
    id: "u9",
    conversation: "Claude Desktop",
    subject: "Rappel : ménage dans les captures du bureau",
    prompt:
      "Liste les captures d'écran du bureau de plus d'un mois et propose celles à supprimer. Ne touche à rien sans mon accord.",
    at: inDays(10, 9),
  },
];

// The history: launched today, yesterday and 3 days back, one dismissed,
// one series stopped.
const history: HistoryEntry[] = [
  {
    id: "h1",
    conversation: "Cockpit",
    subject: "Rappel : revue des erreurs Sentry du matin",
    prompt:
      "Passe en revue les erreurs Sentry apparues cette nuit. Regroupe-les par cause et dis lesquelles touchent des utilisateurs réels.",
    at: ago(4),
    doneAt: ago(3),
    outcome: "launched",
    paneId: "t5-p",
  },
  {
    id: "h2",
    conversation: "GTA 6 Life App",
    subject: "Rappel : bilan du matin des essais de l'appli",
    prompt:
      "Fais le bilan des essais de l'appli depuis hier soir : nombre d'installations, de sessions et de plantages. Compare avec la veille.",
    at: ago(25),
    doneAt: ago(25),
    outcome: "launched",
    seriesId: "d1",
    paneId: "gone-p",
  },
  {
    id: "h3",
    conversation: "GTA 6 Life App",
    subject: "Rappel : réponse du support Google Play",
    prompt:
      "Regarde si le support Google Play a répondu au sujet de la suspension de la fiche. Résume sa réponse et dis ce qu'il reste à faire.",
    at: ago(30),
    doneAt: ago(28),
    outcome: "launched",
    paneId: "t4-p",
  },
  {
    id: "h4",
    conversation: "GTA 6",
    subject: "Rappel : suivi du colis du processeur",
    prompt:
      "Consulte le suivi du colis du processeur et dis où il en est. S'il est bloqué depuis plus de cinq jours, prépare la réclamation.",
    at: ago(3 * 24 + 2),
    doneAt: ago(3 * 24),
    outcome: "launched",
  },
  {
    id: "h5",
    conversation: "Arkadia",
    subject: "Rappel : tester la mise à jour automatique",
    prompt:
      "Teste la mise à jour automatique d'Arkadia sur une copie propre de l'installation. Note le temps de téléchargement et le redémarrage.",
    at: ago(2 * 24 + 5),
    doneAt: ago(2 * 24 + 4),
    outcome: "dismissed",
  },
  {
    id: "h6",
    conversation: "Claude Desktop",
    subject: "Rappel : nettoyage hebdo du dossier Téléchargements",
    prompt:
      "Liste ce que contient le dossier Téléchargements et propose ce qui peut partir. Garde les installateurs de moins d'un mois.",
    at: ago(5 * 24),
    doneAt: ago(5 * 24 - 1),
    outcome: "stopped",
    seriesId: "h6",
  },
];
publishReminders([...due, ...upcoming]);
publishHistory(history);

const toolbarButtons: ToolbarButton[] = [
  {
    id: "b1",
    kind: "action",
    label: "Claude",
    icon: "sparkles",
    command: "ccd",
    order: 0,
  },
  {
    id: "b2",
    kind: "action",
    label: "Terminal",
    icon: "terminal",
    command: "pwsh",
    order: 1,
  },
];

/** The hook's result for each « Mettre à jour » variant, as App would pass it. */
const noopUpdate = () => {};
const workingNow = busySessions(tabs, states).filter((s) => s.tabId !== "t3");
const readyUpdate: UpdateReadyView = {
  ready: true,
  status: {
    ...NO_UPDATE,
    ready: true,
    builtAt: new Date(now - 6 * HOUR).toISOString(),
  },
  busySessions: [],
  pending: null,
  error: null,
  apply: noopUpdate,
  cancel: noopUpdate,
};
const UPDATE_VIEWS: Record<string, UpdateReadyView> = {
  update: readyUpdate,
  "update-confirm": readyUpdate,
  "update-busy": { ...readyUpdate, busySessions: workingNow },
  "update-waiting": {
    ...readyUpdate,
    busySessions: workingNow,
    pending: "whenIdle",
  },
  "update-error": {
    ...readyUpdate,
    error: "l'outil de remplacement n'a pas démarré : accès refusé",
  },
};
const updateView = variant ? UPDATE_VIEWS[variant] : undefined;
/** These open the popover, by a click on the button. */
const opensPopover =
  variant === "update-confirm" ||
  variant === "update-busy" ||
  variant === "update-waiting";

/** The toolbar over a folded sidebar: its first button unfolds it. */
function FoldedPreview() {
  const noop = () => {};
  return (
    <div id="preview" style={{ width: 420 }}>
      <Toolbar
        buttons={toolbarButtons}
        onRunAction={noop}
        onOpenSettings={noop}
        onToggleChrome={noop}
        chromeShown={false}
        sidepanelOpen={false}
        onToggleSidepanel={noop}
        sidepanelBadge={<RemindersDot />}
        accountChip={null}
      />
    </div>
  );
}

/**
 * What each menu variant clicks, in order: the « Rappels » button (found by
 * its text: its title changes with the state), the tab, then the row
 * (`aria-expanded`), by its place or by a word of its title.
 */
const MENU_STEPS: Record<string, { tab?: string; row: number | string }> = {
  reminders: { row: 1 },
  "reminders-next": { tab: "À venir", row: "Point hebdo" },
  "reminders-done": { tab: "Faits", row: "Réponse du support" },
};
const menuSteps = variant ? MENU_STEPS[variant] : undefined;

const sleep = (ms: number) => new Promise((r) => window.setTimeout(r, ms));

/** The element `find` gives, waited for up to 5 s. */
async function waitFor<T extends Element>(
  find: () => T | null | undefined,
): Promise<T> {
  for (let i = 0; i < 100; i++) {
    const el = find();
    if (el) return el;
    await sleep(50);
  }
  throw new Error("sidebar-preview: element not found");
}

const buttonWith = (selector: string, text: string) =>
  [...document.querySelectorAll<HTMLButtonElement>(selector)].find((b) =>
    b.textContent?.trim().startsWith(text),
  );

/** Opens the menu the variant asks for, as a person's clicks would. */
async function openMenu(
  steps: NonNullable<typeof menuSteps>,
  cancelled: () => boolean,
) {
  const open = await waitFor(() => buttonWith("button", "Rappels"));
  open.click();
  if (steps.tab) {
    const tabName = steps.tab;
    const tab = await waitFor(() => buttonWith('[role="tab"]', tabName));
    tab.click();
  }
  const row = await waitFor(() => {
    const menu = document.querySelector('[role="tablist"]')?.closest(".fixed");
    const lines = [
      ...(menu?.querySelectorAll<HTMLButtonElement>("button[aria-expanded]") ??
        []),
    ];
    return typeof steps.row === "number"
      ? lines[steps.row]
      : lines.find((b) => b.textContent?.includes(String(steps.row)));
  });
  if (!cancelled()) row.click();
}

function Preview() {
  const [active, setActive] = useState<ReadonlySet<string>>(new Set());
  const [ready, setReady] = useState(!menuSteps && !opensPopover);
  // The sidebar opens on « Inactive » and switches when a project turns active.
  useEffect(() => setActive(new Set(["ark", "life", "gta", "cockpit"])), []);
  // The menu open, as clicked; `#ready` once the last click is made.
  useEffect(() => {
    if (!menuSteps) return;
    let stopped = false;
    void openMenu(menuSteps, () => stopped).then(() => {
      if (!stopped) setReady(true);
    });
    return () => {
      stopped = true;
    };
  }, []);
  // The « Mettre à jour » popover open, as clicked.
  useEffect(() => {
    if (!opensPopover) return;
    let stopped = false;
    void (async () => {
      const button = await waitFor(
        () =>
          buttonWith("button", "Mettre à jour") ??
          buttonWith("button", "Redémarre"),
      );
      button.click();
      await waitFor(() => document.querySelector('[role="dialog"]'));
      if (!stopped) setReady(true);
    })();
    return () => {
      stopped = true;
    };
  }, []);
  const noop = () => {};
  return (
    <div
      id="preview"
      className="relative"
      // The sidebar (224 px), the gap (8), the menu (440) and a margin.
      // The update popover (280 px) is wider than the sidebar.
      style={{
        height: 640,
        width: menuSteps ? 224 + 8 + 440 + 16 : updateView ? 320 : 232,
      }}
    >
      {ready && <span id="ready" />}
      <Sidepanel
        projects={projects}
        workspaces={[]}
        activeProjectId="ark"
        onActivate={noop}
        onAdd={noop}
        onAddWorkspace={noop}
        onProjectContextMenu={noop}
        onTabContextMenu={noop}
        onCloseProjectTabs={noop}
        onCloseTab={noop}
        onWorkspaceContextMenu={noop}
        onMoveProject={noop}
        onPlaceProjectInRoot={noop}
        onReorderWorkspaces={noop}
        onPlaceWorkspaceInRoot={noop}
        onToggleWorkspaceCollapsed={noop}
        onReorderActive={noop}
        onRestoreSession={null}
        onOpenSessions={noop}
        onActivateTab={noop}
        tabs={tabs}
        paneAgentStates={states}
        activeTabIdByProject={{
          ark: "t3",
          life: "t4",
          gta: "t7",
          cockpit: "t5",
        }}
        activeProjectIds={active}
        hiddenTabIds={new Set()}
        accountMarks={{}}
        update={updateView}
        remindersPanel={
          <RemindersButton
            projects={projects}
            // A pretend chat: with the IPC mocked, « Lancer » goes through.
            onLaunch={async () => "preview-pane"}
            openPane={(paneId) => tabs.some((t) => paneId in t.panes)}
            findLivePane={async () => null}
            openSession={noop}
            onToast={noop}
          />
        }
        accountsPanel={
          <button className="flex items-center justify-center gap-1.5 rounded border border-zinc-800/60 bg-transparent px-2 py-1.5 text-xs text-zinc-400">
            <Users size={13} className="shrink-0" />
            Comptes
          </button>
        }
      />
    </div>
  );
}

ReactDOM.createRoot(document.getElementById("root")!).render(
  folded ? <FoldedPreview /> : <Preview />,
);
