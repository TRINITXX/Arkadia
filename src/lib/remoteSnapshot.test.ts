import { describe, expect, it } from "vitest";
import type {
  Project,
  Tab,
  TerminalPalette,
  ToolbarButton,
  Workspace,
} from "@/types";
import type { AgentStateValue } from "./agentState";
import { sidebarFromSnapshot } from "@/client/clientSidebar";
import { agentStateOf } from "@/mobile/RemoteBadgeDot";
import {
  badgeOf,
  buildRemoteSnapshot,
  plainTitle,
  roughRatio,
  roughTree,
  type RemoteBadge,
  type RemoteSnapshot,
  type RemoteSnapshotInput,
} from "./remoteSnapshot";
import { mergeSharedSettings } from "./sharedSettings";
import {
  NO_PROJECT_SYNC,
  mergeSharedProjects,
  projectsPayload,
} from "./sharedProjects";
import { validateSharedSetting } from "@/store";

const palette: TerminalPalette = {
  id: "wez",
  name: "Wez",
  bg: "#000",
  fg: "#fff",
  ansi: [],
};

function project(id: string, extra: Partial<Project> = {}): Project {
  return { id, name: id, path: `C:/${id}`, color: "#f00", order: 0, ...extra };
}

function tab(id: string, projectId: string, titles: string[]): Tab {
  const ids = titles.map((_, i) => `${id}-p${i}`);
  const tree: Tab["tree"] =
    ids.length === 1
      ? { kind: "leaf", paneId: ids[0] }
      : {
          kind: "split",
          direction: "horizontal",
          ratio: 0.5,
          first: { kind: "leaf", paneId: ids[0] },
          second: { kind: "leaf", paneId: ids[1] },
        };
  return {
    id,
    projectId,
    tree,
    activePaneId: ids[ids.length - 1],
    panes: Object.fromEntries(
      ids.map((pid, i) => [pid, { id: pid, title: titles[i], cwd: null }]),
    ),
  };
}

const busy: AgentStateValue = { kind: "busy" };
const waitingWithShell: AgentStateValue = {
  kind: "waiting",
  session_id: "",
  shellRunning: true,
};

describe("badgeOf", () => {
  it("names the artifact ring, alone or with the shell ring", () => {
    expect(badgeOf({ kind: "busy", artifactOpen: true })).toBe("busy-artifact");
    expect(badgeOf({ ...waitingWithShell, artifactOpen: true })).toBe(
      "waiting-shell-artifact",
    );
    expect(
      badgeOf({ kind: "waiting", session_id: "", artifactOpen: true }),
    ).toBe("waiting-artifact");
  });

  it("reads back on the phone as the same rings", () => {
    const badges: RemoteBadge[] = [
      "busy",
      "busy-artifact",
      "waiting",
      "waiting-shell",
      "waiting-artifact",
      "waiting-shell-artifact",
      null,
    ];
    for (const badge of badges)
      expect(badgeOf(agentStateOf(badge))).toBe(badge);
  });
});

describe("plainTitle", () => {
  it("drops Claude's status glyph, keeps plain titles", () => {
    expect(plainTitle("✳ Mobile app")).toBe("Mobile app");
    expect(plainTitle("⠂ Building")).toBe("Building");
    expect(plainTitle("C:\\Users\\me")).toBe("C:\\Users\\me");
    expect(plainTitle("")).toBe("pwsh");
  });
});

/** Everything empty; each test fills what it checks. */
function input(extra: Partial<RemoteSnapshotInput>): RemoteSnapshotInput {
  return {
    projects: [],
    workspaces: [],
    tabs: [],
    paneStates: {},
    activeProjectIds: new Set(),
    palette,
    toolbarButtons: [],
    promptButtons: [],
    promptBarEnabled: true,
    claudePaneIds: new Set(),
    accountMarks: {},
    accounts: null,
    autoSwitch: true,
    toolDensity: "preview",
    activeProjectId: null,
    activeTabIdByProject: {},
    ...extra,
  };
}

describe("buildRemoteSnapshot", () => {
  it("lists active projects apart, with tabs, panes in split order and badges", () => {
    const snap = buildRemoteSnapshot(
      input({
        projects: [project("arkadia"), project("site")],
        tabs: [tab("t1", "arkadia", ["⠂ Build", "✳ Review"])],
        paneStates: { "t1-p0": busy, "t1-p1": waitingWithShell },
        activeProjectIds: new Set(["arkadia"]),
        claudePaneIds: new Set(["t1-p0", "t1-p1"]),
      }),
    );
    expect(snap.active.map((p) => p.id)).toEqual(["arkadia"]);
    expect(snap.active[0].tabs).toEqual([
      {
        id: "t1",
        title: "Review",
        // Waiting outranks working: the user has something to answer.
        badge: "waiting-shell",
        question: false,
        activePaneId: "t1-p1",
        tree: {
          kind: "split",
          direction: "horizontal",
          ratio: 0.5,
          first: { kind: "leaf", paneId: "t1-p0" },
          second: { kind: "leaf", paneId: "t1-p1" },
        },
        panes: [
          {
            id: "t1-p0",
            title: "Build",
            badge: "busy",
            question: false,
            agent: { kind: "busy" },
            claude: true,
            chat: false,
          },
          {
            id: "t1-p1",
            title: "Review",
            badge: "waiting-shell",
            question: false,
            agent: { kind: "waiting", shellRunning: true },
            claude: true,
            chat: false,
          },
        ],
        account: null,
      },
    ]);
    expect(snap.groups).toEqual([
      {
        name: null,
        projects: [
          {
            id: "site",
            name: "site",
            path: "C:/site",
            color: "#f00",
            tabs: [],
          },
        ],
      },
    ]);
  });

  it("sends pending questions apart from the badge, per tab like its badge", () => {
    const asking: AgentStateValue = { kind: "busy", questionPending: true };
    const snap = buildRemoteSnapshot(
      input({
        projects: [project("arkadia")],
        tabs: [
          tab("t1", "arkadia", ["⠂ Ask", "⠂ Build"]),
          tab("t2", "arkadia", ["⠂ Ask", "✳ Review"]),
        ],
        paneStates: {
          "t1-p0": asking,
          "t1-p1": busy,
          "t2-p0": asking,
          "t2-p1": { kind: "waiting", session_id: "" },
        },
        activeProjectIds: new Set(["arkadia"]),
      }),
    );
    const [t1, t2] = snap.active[0].tabs;
    // The badge strings stay as they were: their readers parse them.
    expect(t1.badge).toBe("busy");
    expect(t1.panes.map((p) => p.question)).toEqual([true, false]);
    expect(t1.question).toBe(true);
    // Waiting outranks working: the tab shows the waiting pane, no question.
    expect([t2.badge, t2.question]).toEqual(["waiting", false]);
    expect(agentStateOf(t1.badge, t1.question)).toMatchObject({
      kind: "busy",
      questionPending: true,
    });
  });

  it("sends each badge whole: the other machine draws 🏁 and every ring the same", () => {
    // Every optional field of both kinds set: none may be dropped on the way.
    const finished: AgentStateValue = {
      kind: "waiting",
      session_id: "s1",
      shellRunning: true,
      artifactOpen: true,
      questionPending: true,
      visualPending: true,
      sessionDone: true,
    };
    const working: AgentStateValue = {
      kind: "busy",
      tool: "Bash",
      artifactOpen: true,
      questionPending: true,
      visualPending: true,
    };
    const snap = buildRemoteSnapshot(
      input({
        projects: [project("arkadia")],
        tabs: [tab("t1", "arkadia", ["✳ Fin", "⠂ Build", "pwsh"])],
        paneStates: { "t1-p0": finished, "t1-p1": working },
        activeProjectIds: new Set(["arkadia"]),
      }),
    );
    expect(sidebarFromSnapshot(snap).paneAgentStates).toEqual({
      "t1-p0": { ...finished, session_id: "" },
      "t1-p1": working,
    });
  });

  it("sends a project's folder, for the other machine's tooltip", () => {
    const snap = buildRemoteSnapshot(
      input({
        projects: [project("arkadia", { path: "C:/code/arkadia" })],
        activeProjectIds: new Set(["arkadia"]),
      }),
    );
    expect(snap.active[0].path).toBe("C:/code/arkadia");
    expect(sidebarFromSnapshot(snap).projects[0].path).toBe("C:/code/arkadia");
  });

  it("sends a chat's folder, none for a terminal (its shell's isn't Claude's)", () => {
    const t = tab("t1", "arkadia", ["Chat", "pwsh"]);
    t.panes["t1-p0"].chat = { cwd: "C:/arkadia" };
    t.panes["t1-p1"].cwd = "C:/arkadia/src";
    const snap = buildRemoteSnapshot(
      input({
        projects: [project("arkadia")],
        tabs: [t],
        activeProjectIds: new Set(["arkadia"]),
      }),
    );
    expect(snap.active[0].tabs[0].panes.map((p) => p.cwd)).toEqual([
      "C:/arkadia",
      undefined,
    ]);
    // The shell's own, for the Mac page's clicks on its relative paths.
    expect(snap.active[0].tabs[0].panes.map((p) => p.shellCwd)).toEqual([
      undefined,
      "C:/arkadia/src",
    ]);
  });

  it("sends a chat's account for a client device's relay, none for a terminal", () => {
    const t = tab("t1", "arkadia", ["Principal", "Autre"]);
    t.panes["t1-p0"].chat = { cwd: "C:/a" };
    t.panes["t1-p1"].chat = { cwd: "C:/a" };
    t.panes["t1-p1"].accountId = "1e37cada";
    const term = tab("t2", "arkadia", ["pwsh"]);
    term.panes["t2-p0"].accountId = "1e37cada";
    const snap = buildRemoteSnapshot(
      input({
        projects: [project("arkadia")],
        tabs: [t, term],
        activeProjectIds: new Set(["arkadia"]),
      }),
    );
    // Null: the main account. Absent: no chat to run a command on.
    expect(
      snap.active[0].tabs.flatMap((x) =>
        x.panes.map((p) => ("chatAccount" in p ? p.chatAccount : "absent")),
      ),
    ).toEqual([null, "1e37cada", "absent"]);
  });

  it("sends a chat's PaneChat for a client device to mount it, none for a terminal", () => {
    const t = tab("t1", "arkadia", ["Reprise", "Endormi"]);
    const term = tab("t2", "arkadia", ["pwsh"]);
    t.panes["t1-p0"].chat = {
      cwd: "C:/a",
      resume: "s-1",
      continue: true,
      keepAccount: "main",
    };
    t.panes["t1-p1"].chat = { cwd: "C:/b", asleep: true };
    const snap = buildRemoteSnapshot(
      input({
        projects: [project("arkadia")],
        tabs: [t, term],
        activeProjectIds: new Set(["arkadia"]),
      }),
    );
    expect(
      snap.active[0].tabs.flatMap((x) => x.panes.map((p) => p.chatPane)),
    ).toEqual([
      { cwd: "C:/a", resume: "s-1", continue: true, keepAccount: "main" },
      { cwd: "C:/b", asleep: true },
      undefined,
    ]);
  });

  it("sends each tab's pane tree, groups' tabs included", () => {
    const solo = tab("t1", "arkadia", ["pwsh"]);
    const split = tab("t2", "site", ["a", "b"]);
    const snap = buildRemoteSnapshot(
      input({
        projects: [project("arkadia"), project("site", { rootOrder: 0 })],
        tabs: [solo, split],
        activeProjectIds: new Set(["arkadia"]),
      }),
    );
    expect(snap.active[0].tabs[0].tree).toEqual(solo.tree);
    expect(snap.groups[0].projects[0].tabs[0].tree).toEqual(split.tree);
  });

  it("rounds each split's ratio to a tenth, the brain's tree untouched", () => {
    const t = tab("t1", "arkadia", ["a", "b"]);
    t.tree = {
      kind: "split",
      direction: "vertical",
      ratio: 0.437,
      first: { kind: "leaf", paneId: "t1-p0" },
      second: {
        kind: "split",
        direction: "horizontal",
        ratio: 0.651,
        first: { kind: "leaf", paneId: "t1-p1" },
        second: { kind: "leaf", paneId: "t1-p2" },
      },
    };
    const before = structuredClone(t.tree);
    const snap = buildRemoteSnapshot(
      input({
        projects: [project("arkadia")],
        tabs: [t],
        activeProjectIds: new Set(["arkadia"]),
      }),
    );
    expect(snap.active[0].tabs[0].tree).toEqual({
      kind: "split",
      direction: "vertical",
      ratio: 0.4,
      first: { kind: "leaf", paneId: "t1-p0" },
      second: {
        kind: "split",
        direction: "horizontal",
        ratio: 0.7,
        first: { kind: "leaf", paneId: "t1-p1" },
        second: { kind: "leaf", paneId: "t1-p2" },
      },
    });
    expect(t.tree).toEqual(before);
    // A drag inside the same tenth publishes nothing new.
    const at = (ratio: number) =>
      roughTree({ ...before, ratio } as Tab["tree"]);
    expect(at(0.41)).toEqual(at(0.43));
    // A divider dragged to either end keeps both panes on screen.
    expect((at(0.95) as { ratio: number }).ratio).toBe(0.9);
    expect((at(0.05) as { ratio: number }).ratio).toBe(0.1);
  });

  it("rounds one ratio as the tree's", () => {
    expect(roughRatio(0.43)).toBe(0.4);
    expect(roughRatio(0.66)).toBe(0.7);
    expect(roughRatio(0.95)).toBe(0.9);
    expect(roughRatio(0.05)).toBe(0.1);
  });

  it("sends the brain's project and tab on screen", () => {
    const snap = buildRemoteSnapshot(
      input({
        projects: [project("arkadia")],
        tabs: [tab("t1", "arkadia", ["pwsh"]), tab("t2", "arkadia", ["pwsh"])],
        activeProjectIds: new Set(["arkadia"]),
        activeProjectId: "arkadia",
        activeTabIdByProject: { arkadia: "t2" },
      }),
    );
    expect(snap.activeProjectId).toBe("arkadia");
    expect(snap.activeTabIdByProject).toEqual({ arkadia: "t2" });
    expect(buildRemoteSnapshot(input({})).activeProjectId).toBeNull();
  });

  it("sends each tab's open artifact panel, a page's link only", () => {
    const snap = buildRemoteSnapshot(
      input({
        artifacts: {
          t1: {
            activeKey: "simulator:p1",
            items: [
              {
                key: "artifact-1",
                url: "https://claude.ai/artifact/abc",
                accountId: "main",
                title: "Plan",
                nonce: 2,
                fromPaneId: "p1",
              },
              {
                key: "simulator:p1",
                url: "http://localhost:3200",
                accountId: "",
                title: "iPhone 17 Pro",
                nonce: 1,
                kind: "simulator",
                paneId: "p1",
              },
              {
                key: "simulator:p2",
                url: "http://localhost:3200",
                accountId: "",
                title: "iPhone Duo",
                nonce: 1,
                kind: "simulator",
                paneId: "p2",
                udid: "79BD3AD2-9911-4935-B7F0-61DCD4D1C1DF",
              },
              {
                key: "simulator:p3",
                url: "http://localhost:3200",
                accountId: "",
                title: null,
                nonce: 1,
                kind: "simulator",
                paneId: "p3",
                udid: "not-a-udid",
              },
              {
                key: "chrome:p1",
                url: "",
                accountId: "main",
                title: null,
                nonce: 1,
                kind: "chrome",
                note: "Claude navigue ailleurs",
              },
              {
                key: "chrome:p2",
                url: "",
                accountId: "main",
                title: "Chrome, Minifashion",
                nonce: 1,
                kind: "chrome",
                macDevice: "43992401-827e-44a5-86b9-b79253c0cc09",
              },
              {
                key: "chrome:p3",
                url: "",
                accountId: "main",
                title: null,
                nonce: 1,
                kind: "chrome",
                macDevice: "43992401-827E-44A5-86B9-B79253C0CC09",
              },
              {
                key: "opencli:p1",
                url: "",
                accountId: "",
                title: "X / Reddit",
                nonce: 1,
                kind: "opencli",
              },
            ],
          },
          // A closed panel keeps its page parked: no panel on the Mac.
          t2: {
            activeKey: "",
            items: [],
            parked: {
              key: "artifact-2",
              url: "https://claude.ai/artifact/def",
              accountId: "main",
              title: null,
              nonce: 1,
            },
          },
        },
      }),
    );
    expect(snap.artifacts).toEqual({
      t1: {
        activeKey: "simulator:p1",
        items: [
          {
            key: "artifact-1",
            kind: "page",
            title: "Plan",
            url: "https://claude.ai/artifact/abc",
          },
          { key: "simulator:p1", kind: "simulator", title: "iPhone 17 Pro" },
          {
            key: "simulator:p2",
            kind: "simulator",
            title: "iPhone Duo",
            udid: "79BD3AD2-9911-4935-B7F0-61DCD4D1C1DF",
          },
          // Anything but a UDID never reaches the Mac's frame.
          { key: "simulator:p3", kind: "simulator", title: null },
          { key: "chrome:p1", kind: "chrome", title: null },
          // Claude in the Mac's Chrome: its browser, a valid id only.
          {
            key: "chrome:p2",
            kind: "chrome",
            title: "Chrome, Minifashion",
            macDevice: "43992401-827e-44a5-86b9-b79253c0cc09",
          },
          { key: "chrome:p3", kind: "chrome", title: null },
          { key: "opencli:p1", kind: "opencli", title: "X / Reddit" },
        ],
      },
    });
    expect(buildRemoteSnapshot(input({})).artifacts).toBeUndefined();
  });

  it("carries the « Rappels » signal as it is, and none when there is none", () => {
    const reminders = { due: 2, stamp: "1a2b3c4d" };
    expect(buildRemoteSnapshot(input({ reminders })).reminders).toEqual(
      reminders,
    );
    expect(buildRemoteSnapshot(input({})).reminders).toBeUndefined();
  });

  it("sends a chat's lock as the desktop input shows it", () => {
    const t = tab("t1", "arkadia", ["Gardé", "Libre"]);
    t.panes["t1-p0"].chat = { cwd: "C:/a", keepAccount: "main" };
    t.panes["t1-p1"].chat = { cwd: "C:/a" };
    const credits = tab("t2", "arkadia", ["Crédits", "pwsh"]);
    credits.panes["t2-p0"].chat = { cwd: "C:/a" };
    credits.panes["t2-p0"].accountId = "api";
    const local = tab("t3", "arkadia", ["Local"]);
    local.panes["t3-p0"].chat = { cwd: "C:/a" };
    local.panes["t3-p0"].accountId = "local";
    const snap = buildRemoteSnapshot(
      input({
        projects: [project("arkadia")],
        tabs: [t, credits, local],
        activeProjectIds: new Set(["arkadia"]),
      }),
    );
    // No lock on the credits nor the local model unless kept, none on a terminal.
    expect(
      snap.active[0].tabs.flatMap((x) => x.panes.map((p) => p.keep)),
    ).toEqual([true, false, undefined, undefined, undefined]);
  });

  it("names a tab by its fixed name, not by its terminal's title", () => {
    const t = tab("t1", "arkadia", ["C:\\WINDOWS\\system32\\cmd.exe"]);
    t.panes["t1-p0"].label = "Serveur dev";
    const snap = buildRemoteSnapshot(
      input({
        projects: [project("arkadia")],
        tabs: [t],
        activeProjectIds: new Set(["arkadia"]),
      }),
    );
    expect(snap.active[0].tabs[0].title).toBe("Serveur dev");
    expect(snap.active[0].tabs[0].panes[0].title).toBe("Serveur dev");
  });

  it("orders the other projects like the sidebar", () => {
    const workspaces: Workspace[] = [
      { id: "w2", name: "Clients", order: 2, collapsed: false },
      { id: "w1", name: "Perso", order: 0, collapsed: false },
      { id: "w3", name: "Empty", order: 3, collapsed: false },
    ];
    const snap = buildRemoteSnapshot(
      input({
        projects: [
          project("b", { workspaceId: "w1", order: 1 }),
          project("a", { workspaceId: "w1", order: 0 }),
          project("c", { workspaceId: "w2" }),
          project("placed", { rootOrder: 1 }),
          project("loose"),
        ],
        workspaces,
      }),
    );
    expect(
      snap.groups.map((g) => [g.name, g.projects.map((p) => p.id)]),
    ).toEqual([
      ["Perso", ["a", "b"]],
      [null, ["placed"]],
      ["Clients", ["c"]],
      [null, ["loose"]],
    ]);
  });

  it("sends the buttons in display order, and no prompt bar when it is off", () => {
    const buttons: ToolbarButton[] = [
      {
        id: "b",
        kind: "action",
        label: "Claude",
        icon: "bot",
        command: "ccd",
        order: 1,
      },
      {
        id: "f",
        kind: "folder",
        label: "Git",
        icon: "git-branch",
        order: 0,
        children: [
          {
            id: "c",
            kind: "action",
            label: "Push",
            icon: "",
            command: "git push",
            order: 0,
          },
        ],
      },
    ];
    const snap = buildRemoteSnapshot(
      input({
        toolbarButtons: buttons,
        promptButtons: buttons,
        promptBarEnabled: false,
      }),
    );
    expect(snap.toolbar).toEqual([
      {
        id: "f",
        kind: "folder",
        label: "Git",
        icon: "git-branch",
        children: [{ id: "c", kind: "action", label: "Push", icon: "" }],
      },
      { id: "b", kind: "action", label: "Claude", icon: "bot" },
    ]);
    expect(snap.promptButtons).toBeNull();
  });

  it("carries the shared settings and their dates, and none from an input without", () => {
    const shared = { values: { paletteId: "wez" }, at: { paletteId: 5 } };
    expect(
      buildRemoteSnapshot(input({ sharedSettings: shared })).sharedSettings,
    ).toEqual(shared);
    expect(buildRemoteSnapshot(input({})).sharedSettings).toBeUndefined();
  });

  it("carries the buttons, folders and all, to the other machine's merge", () => {
    const buttons: ToolbarButton[] = [
      {
        id: "a",
        kind: "action",
        label: "A",
        icon: "play",
        command: "ls",
        order: 0,
      },
      {
        id: "f",
        kind: "folder",
        label: "F",
        icon: "folder",
        order: 1,
        children: [
          {
            id: "k",
            kind: "action",
            label: "Tab",
            icon: "",
            command: "",
            order: 0,
            mode: "keys",
            keys: [27, 91, 90],
            keysLabel: "Shift+Tab",
          },
        ],
      },
    ];
    const snap = buildRemoteSnapshot(
      input({
        sharedSettings: {
          values: { toolbarButtons: buttons, sleepAfterMs: null },
          at: { toolbarButtons: 1, sleepAfterMs: 1 },
        },
      }),
    );
    const wire = JSON.parse(JSON.stringify(snap)) as RemoteSnapshot;
    const merge = mergeSharedSettings(
      wire.sharedSettings,
      { toolbarButtons: [], sleepAfterMs: 15 * 60_000 },
      {},
      validateSharedSetting,
    );
    expect(merge.changes).toEqual({
      toolbarButtons: buttons,
      sleepAfterMs: null,
    });
  });

  it("carries the common project list, folderless projects included, to the other machine's merge", () => {
    const list = [
      project("a", { workspaceId: "w", rootOrder: 3 }),
      project("b", { path: "" }),
    ];
    const workspaces = [{ id: "w", name: "W", order: 1, collapsed: true }];
    const sync = { ...NO_PROJECT_SYNC, projects: { a: 5, b: 6 } };
    const snap = buildRemoteSnapshot(
      input({
        // The sidebar part lists the projects with a folder only.
        projects: [list[0]],
        workspaces,
        sharedProjects: projectsPayload(list, workspaces, sync),
      }),
    );
    expect(snap.groups.flatMap((g) => g.projects).map((p) => p.id)).toEqual([
      "a",
    ]);
    const wire = JSON.parse(JSON.stringify(snap)) as RemoteSnapshot;
    const merge = mergeSharedProjects(
      wire.sharedProjects,
      [],
      [],
      NO_PROJECT_SYNC,
      new Set(),
    );
    expect(merge?.projects).toEqual([
      {
        id: "a",
        name: "a",
        path: "",
        color: "#f00",
        order: 0,
        workspaceId: "w",
        rootOrder: 3,
      },
      {
        id: "b",
        name: "b",
        path: "",
        color: "#f00",
        order: 0,
        workspaceId: null,
      },
    ]);
    expect(merge?.workspaces).toEqual([
      { id: "w", name: "W", order: 1, collapsed: false },
    ]);
    expect(merge?.sync.projects).toEqual({ a: 5, b: 6 });
    expect(buildRemoteSnapshot(input({})).sharedProjects).toBeUndefined();
  });
});
