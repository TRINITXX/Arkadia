#!/usr/bin/env node
/* global console, process */
// One-shot import of what Alexis set up on pc1 into the Arkadia of the Mac
// (docs/portage-mac.md, « Projets : au premier lancement, le Mac copie la liste
// de pc1 avec les dossiers du Mac »). Run from pc1:
//
//   node scripts/mac-import-from-pc1.mjs [--dry-run] [--host mac]
//
// Copies, into the Mac's store (~/Library/Application Support/com.trinitx.arkadia/
// store.json, shared by the debug build and the installed app) and registry
// (~/Library/Application Support/Arkadia/accounts.json):
//   1. projects, workspaces, colours and order, each folder translated to the
//      Mac (`Desktop\X` -> `~/Projets/X`, the rule of « Sur le Mac »,
//      src/lib/macProject.ts); only projects whose Mac folder exists;
//   2. the accounts registry, only the accounts whose config dir
//      (`~/.claude-accounts/<id>`) exists on the Mac, the main one always;
//   3. prompt buttons, and the toolbar buttons that are not PowerShell's;
//   4. Alexis's tastes (`SHARED_SETTINGS`: look, notifications, session
//      restore at launch), pc1's value over the Mac's. What depends on the
//      machine (font size for its screen, WebGPU, new-tab host) stays.
// The Mac's own keys and entries stay. The Mac files are backed up first
// (store.avant-import.json, accounts.avant-import.json; an existing backup is
// kept: it is the state before the first import) and written whole through a
// temp file and a rename, like the app does. Refuses to run while Arkadia runs
// on the Mac. pc1's files are only read.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { macFolderFor } from "../src/lib/macProject.ts";

const STORE_DIR = "Library/Application Support/com.trinitx.arkadia";
const ARKADIA_DIR = "Library/Application Support/Arkadia";

// ─── Pure functions ─────────────────────────────────────────────────

/** `C:\a\b\` in forward slashes, no trailing slash. */
function slashed(path) {
  return String(path).replace(/\\/g, "/").replace(/\/+$/, "");
}

/**
 * The Mac folder of a pc1 project, or null when the path is not in a place
 * Syncthing brings to the Mac (`macFolderFor` would guess `~/Projets/<name>`
 * for it: right for the dialog's first guess, wrong for an import that must
 * not pick up an unrelated folder of the same name).
 */
export function macPathFor(pc1Path, macHome) {
  const p = slashed(pc1Path.trim());
  const synced =
    /^[a-z]:\/Users\/[^/]+\/Desktop\/.+/i.test(p) ||
    /^d:\/Assets IA(\/|$)/i.test(p) ||
    /^[a-z]:\/Users\/[^/]+\/\.claude(\/|$)/i.test(p);
  if (!synced) return null;
  const mac = macFolderFor(pc1Path);
  return mac.startsWith("~") ? macHome + mac.slice(1) : mac;
}

// What only a Windows shell understands.
const WINDOWS_ONLY = [
  /\.ps1\b/i,
  /\bpwsh\b/i,
  /\bpowershell\b/i,
  /\$env:/i,
  /\$\?/,
  /\b(?:Get|Set|New|Remove|Invoke|Start|Stop|Write|Test|Select|Where|ForEach|Out|Import|Export|Copy|Move|Add|Clear)-[A-Z][A-Za-z]+/,
  /;\s*if\s*\(/i,
  /\s-(?:ErrorAction|Recurse|Force|NoNewline)\b/,
  /\.(?:exe|bat|cmd)\b/i,
  /\b[A-Za-z]:\\/,
];

/** True when the command needs PowerShell or another Windows-only thing. */
export function isWindowsOnlyCommand(command) {
  return WINDOWS_ONLY.some((re) => re.test(command));
}

/**
 * The buttons a Mac can run: actions with a Windows-only command are dropped,
 * folders keep what is left (none left = the folder goes too). `skipped` lists
 * the dropped ones as `Folder / Label`.
 */
export function filterToolbarButtons(buttons, trail = []) {
  const kept = [];
  const skipped = [];
  for (const b of buttons) {
    const name = [...trail, b.label].join(" / ");
    if (b.kind === "folder") {
      const inner = filterToolbarButtons(b.children ?? [], [...trail, b.label]);
      skipped.push(...inner.skipped);
      if (inner.kept.length > 0) kept.push({ ...b, children: inner.kept });
      else if (inner.skipped.length === 0) kept.push(b);
      else skipped.push(`${name} (dossier vide)`);
    } else if (isWindowsOnlyCommand(String(b.command ?? ""))) {
      skipped.push(`${name} : ${b.command}`);
    } else {
      kept.push(b);
    }
  }
  return { kept, skipped };
}

/** The Mac's own buttons first, then the imported ones not already there (by id). */
export function mergeButtons(own, imported) {
  const ids = new Set(own.map((b) => b.id));
  const fresh = imported.filter((b) => !ids.has(b.id));
  const base = own.reduce((m, b) => Math.max(m, b.order ?? 0), -1) + 1;
  const sorted = [...fresh].sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
  return {
    buttons: [...own, ...sorted.map((b, i) => ({ ...b, order: base + i }))],
    added: fresh.length,
  };
}

/**
 * Which pc1 projects come to the Mac. `exists(macPath)` says whether the
 * folder is there. Workspaces come along when one of their projects does.
 */
export function planProjects(projects, workspaces, exists, macHome) {
  const imported = [];
  const skipped = [];
  for (const p of projects) {
    const mac = macPathFor(p.path, macHome);
    if (!mac) {
      skipped.push({
        name: p.name,
        path: p.path,
        reason: "hors des dossiers synchronisés",
      });
    } else if (!exists(mac)) {
      skipped.push({
        name: p.name,
        path: p.path,
        reason: `dossier absent du Mac (${mac})`,
      });
    } else {
      // « Sur le Mac » is meaningless on the Mac itself.
      const rest = { ...p, path: mac };
      delete rest.onMac;
      delete rest.macPath;
      imported.push(rest);
    }
  }
  const used = new Set(imported.map((p) => p.workspaceId).filter(Boolean));
  const known = new Set(workspaces.map((w) => w.id));
  for (const p of imported)
    if (p.workspaceId && !known.has(p.workspaceId)) p.workspaceId = null;
  return {
    projects: imported,
    workspaces: workspaces.filter((w) => used.has(w.id)),
    skipped,
  };
}

/**
 * The Mac's store with the plan merged in. A project already on the Mac (same
 * folder) or a workspace already there (same id) is left as the Mac has it.
 * Where something new lands, the Mac's own entries of that group move after
 * it, so no two share a position.
 */
export function mergeStore(macStore, plan, imported) {
  const store = { ...macStore };
  const macProjects = Array.isArray(store.projects) ? store.projects : [];
  const macWorkspaces = Array.isArray(store.workspaces) ? store.workspaces : [];
  const folders = new Set(
    macProjects.map((p) => slashed(p.path).toLowerCase()),
  );
  const projectIds = new Set(macProjects.map((p) => p.id));
  const workspaceIds = new Set(macWorkspaces.map((w) => w.id));

  const newWorkspaces = plan.workspaces.filter((w) => !workspaceIds.has(w.id));
  const newProjects = [];
  const clashes = [];
  for (const p of plan.projects) {
    if (folders.has(slashed(p.path).toLowerCase())) continue;
    if (projectIds.has(p.id)) {
      clashes.push(p);
      continue;
    }
    newProjects.push(p);
  }

  // The Mac's workspaces move after the new ones; its root-level projects
  // (`rootOrder`, compared against workspace `order`) move the same way.
  const wsTop =
    newWorkspaces.reduce((m, w) => Math.max(m, w.order ?? 0), -1) + 1;
  const movedWorkspaces = macWorkspaces.map((w) =>
    newWorkspaces.length > 0 ? { ...w, order: wsTop + (w.order ?? 0) } : w,
  );
  const keys = new Set(newProjects.map((p) => p.workspaceId ?? null));
  const movedProjects = macProjects.map((x) => {
    const key = x.workspaceId ?? null;
    if (!keys.has(key)) return x;
    const top =
      newProjects
        .filter((p) => (p.workspaceId ?? null) === key)
        .reduce((m, p) => Math.max(m, p.order ?? 0), -1) + 1;
    const moved = { ...x, order: top + (x.order ?? 0) };
    if (newWorkspaces.length > 0 && typeof x.rootOrder === "number")
      moved.rootOrder = wsTop + x.rootOrder;
    return moved;
  });

  store.workspaces = [...movedWorkspaces, ...newWorkspaces];
  store.projects = [...movedProjects, ...newProjects];
  if (imported.promptButtons) {
    const own = Array.isArray(store.promptButtons) ? store.promptButtons : [];
    store.promptButtons = mergeButtons(own, imported.promptButtons).buttons;
  }
  if (imported.toolbarButtons) {
    const own = Array.isArray(store.toolbarButtons) ? store.toolbarButtons : [];
    store.toolbarButtons = mergeButtons(own, imported.toolbarButtons).buttons;
  }
  return {
    store,
    addedProjects: newProjects.length,
    addedWorkspaces: newWorkspaces.length,
    keptProjects: plan.projects.length - newProjects.length - clashes.length,
    clashes,
  };
}

/**
 * Store keys (src/store.ts) that are Alexis's tastes, the same on every
 * machine. Left out on purpose: `font` (its size suits pc1's screen), `useWebGPU`
 * (per GPU), `autoSwitchOnLimit` (account rotation runs on pc1 only), the legacy
 * `popupEnabled` (read only when `notifStyle` is absent), and every
 * state key (projects, tabs, open panel, quota, new-tab host).
 */
export const SHARED_SETTINGS = [
  "autoRestoreSession",
  "autoScrollReplyEnabled",
  "backgroundId",
  "customPalette",
  "editorProtocol",
  "messageFramesEnabled",
  "navRailEnabled",
  "notifFullscreen",
  "notifStyle",
  "notifWidth",
  "paletteId",
  "promptBarEnabled",
  "scrollbackLines",
  "toolDensity",
];

/** pc1's tastes copied over the Mac's store; keys pc1 lacks stay as they are. */
export function copySettings(macStore, pc1Store) {
  const store = { ...macStore };
  const changed = [];
  for (const key of SHARED_SETTINGS) {
    if (!(key in pc1Store)) continue;
    if (JSON.stringify(store[key]) === JSON.stringify(pc1Store[key])) continue;
    store[key] = pc1Store[key];
    changed.push(key);
  }
  return { store, changed };
}

/** The registry restricted to the accounts whose config dir exists on the Mac. */
export function planAccounts(registry, hasDir) {
  const accounts = Array.isArray(registry?.accounts) ? registry.accounts : [];
  const kept = [];
  const skipped = [];
  for (const a of accounts) {
    if (a.id === "main" || hasDir(a.id)) kept.push(a);
    else skipped.push(a);
  }
  const current = kept.some((a) => a.id === registry?.current)
    ? registry.current
    : "main";
  return { accounts: kept, current, skipped };
}

/** The Mac registry with the planned accounts added; its own entries and `current` stay. */
export function mergeAccounts(macRegistry, plan) {
  if (!macRegistry) {
    return {
      registry: { accounts: plan.accounts, current: plan.current },
      added: plan.accounts.length,
    };
  }
  const own = Array.isArray(macRegistry.accounts) ? macRegistry.accounts : [];
  const ids = new Set(own.map((a) => a.id));
  const fresh = plan.accounts.filter((a) => !ids.has(a.id));
  return {
    registry: { ...macRegistry, accounts: [...own, ...fresh] },
    added: fresh.length,
  };
}

/**
 * The Arkadia apps running in a `ps -axo pid=,command=` listing: a build in
 * `target/{debug,release}` or the installed `Arkadia.app`'s `arkadia` (not
 * `arkadia-mac`, the old app: another identifier and store).
 */
export function findArkadiaProcesses(psOutput) {
  const found = [];
  for (const line of psOutput.split("\n")) {
    const m = /^\s*(\d+)\s+(.+)$/.exec(line);
    if (!m) continue;
    const command = m[2];
    if (
      /\/target[^/]*\/(?:[^/]+\/)?(?:debug|release)\/arkadia(?:\s|$)/.test(
        command,
      )
    ) {
      found.push({ pid: Number(m[1]), kind: "debug", command });
    } else if (
      /\/Arkadia\.app\/Contents\/MacOS\/arkadia(?:\s|$)/.test(command)
    ) {
      found.push({ pid: Number(m[1]), kind: "installed", command });
    }
  }
  return found;
}

// ─── Mac and pc1 access ─────────────────────────────────────────────

function ssh(host, command, input) {
  const r = spawnSync("ssh", ["-o", "ConnectTimeout=20", host, command], {
    input,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  if (r.error) throw r.error;
  return { status: r.status ?? 1, out: r.stdout ?? "", err: r.stderr ?? "" };
}

/** The Mac file's text, or null when it is missing. */
function readRemote(host, rel) {
  // Status 3 is « no such file »; any other failure (ssh dropped...) must not
  // read as an empty store, which the write would then put over the real one.
  const r = ssh(
    host,
    `if [ -f "$HOME/${rel}" ]; then cat "$HOME/${rel}"; else exit 3; fi`,
  );
  if (r.status === 3) return null;
  if (r.status !== 0)
    throw new Error(`lecture de ${rel} sur le Mac : ${r.err.trim()}`);
  return r.out.replace(/^\uFEFF/, "");
}

/** Whole-file write on the Mac: backup once, temp file, flush, rename. */
function writeRemote(host, dirRel, name, backupName, text) {
  const cmd = [
    "set -e",
    `d="$HOME/${dirRel}"`,
    'mkdir -p "$d"',
    `if [ -f "$d/${name}" ] && [ ! -e "$d/${backupName}" ]; then cp -p "$d/${name}" "$d/${backupName}"; fi`,
    `cat > "$d/.${name}.import.tmp"`,
    "sync",
    `mv "$d/.${name}.import.tmp" "$d/${name}"`,
  ].join("; ");
  const r = ssh(host, cmd, text);
  if (r.status !== 0)
    throw new Error(`écriture de ${name} sur le Mac : ${r.err.trim()}`);
}

function existingOnMac(host, paths) {
  if (paths.length === 0) return new Set();
  const r = ssh(
    host,
    'while IFS= read -r p; do if [ -d "$p" ]; then printf "%s\\n" "$p"; fi; done',
    paths.join("\n") + "\n",
  );
  if (r.status !== 0)
    throw new Error(`vérification des dossiers sur le Mac : ${r.err.trim()}`);
  return new Set(r.out.split("\n").filter(Boolean));
}

function readJson(text, what) {
  try {
    return JSON.parse(text.replace(/^\uFEFF/, ""));
  } catch (e) {
    throw new Error(`${what} n'est pas un JSON valide : ${e.message}`);
  }
}

// ─── Main ───────────────────────────────────────────────────────────

function main() {
  const args = process.argv.slice(2);
  const dryRun = args.includes("--dry-run");
  const opt = (name, fallback) => {
    const i = args.indexOf(name);
    return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
  };
  const host = opt("--host", "mac");
  const pc1Store = opt(
    "--pc1-store",
    join(process.env.APPDATA ?? "", "com.trinitx.arkadia", "store.json"),
  );
  const pc1Accounts = opt(
    "--pc1-accounts",
    join(process.env.LOCALAPPDATA ?? "", "Arkadia", "accounts.json"),
  );

  const store = readJson(readFileSync(pc1Store, "utf8"), pc1Store);
  const registry = readJson(readFileSync(pc1Accounts, "utf8"), pc1Accounts);

  const home = ssh(host, 'printf %s "$HOME"');
  if (home.status !== 0 || !home.out.startsWith("/"))
    throw new Error(`Mac injoignable (ssh ${host}) : ${home.err.trim()}`);
  const macHome = home.out;

  const running = () => {
    const r = ssh(host, "ps -axww -o pid=,command=");
    if (r.status !== 0)
      throw new Error(`liste des processus du Mac : ${r.err.trim()}`);
    return findArkadiaProcesses(r.out);
  };
  const procs = running();
  for (const p of procs) {
    const which = p.kind === "debug" ? "la version debug" : "l'appli installée";
    console.log(`Arkadia tourne sur le Mac (${which}, pid ${p.pid}).`);
  }
  if (procs.length > 0 && !dryRun) {
    console.log(
      "Rien n'a été modifié. Arrêtez-la (scripts/mac-check.sh stop pour la version debug), puis relancez.",
    );
    process.exit(1);
  }

  // Projects.
  const pcProjects = Array.isArray(store.projects) ? store.projects : [];
  const pcWorkspaces = Array.isArray(store.workspaces) ? store.workspaces : [];
  const candidates = pcProjects
    .map((p) => macPathFor(p.path, macHome))
    .filter(Boolean);
  const present = existingOnMac(host, candidates);
  const plan = planProjects(
    pcProjects,
    pcWorkspaces,
    (p) => present.has(p),
    macHome,
  );

  // Accounts.
  const ids = (registry.accounts ?? []).map(
    (a) => `${macHome}/.claude-accounts/${a.id}`,
  );
  const presentDirs = existingOnMac(host, ids);
  const accountPlan = planAccounts(registry, (id) =>
    presentDirs.has(`${macHome}/.claude-accounts/${id}`),
  );

  // Buttons.
  const prompts = Array.isArray(store.promptButtons) ? store.promptButtons : [];
  const toolbar = filterToolbarButtons(
    Array.isArray(store.toolbarButtons) ? store.toolbarButtons : [],
  );

  // Merge.
  const macStoreText = readRemote(host, `${STORE_DIR}/store.json`);
  const macStore =
    macStoreText === null ? {} : readJson(macStoreText, "le store du Mac");
  const merged = mergeStore(macStore, plan, {
    promptButtons: prompts,
    toolbarButtons: toolbar.kept,
  });
  const settings = copySettings(merged.store, store);
  merged.store = settings.store;
  const macRegText = readRemote(host, `${ARKADIA_DIR}/accounts.json`);
  const macRegistry =
    macRegText === null
      ? null
      : readJson(macRegText, "le registre des comptes du Mac");
  const mergedAccounts = mergeAccounts(macRegistry, accountPlan);

  const promptAdded = mergeButtons(
    Array.isArray(macStore.promptButtons) ? macStore.promptButtons : [],
    prompts,
  ).added;
  const toolbarAdded = mergeButtons(
    Array.isArray(macStore.toolbarButtons) ? macStore.toolbarButtons : [],
    toolbar.kept,
  ).added;
  console.log(`${dryRun ? "[dry-run] Serait importé" : "Importé"} :`);
  console.log(
    `  projets : ${merged.addedProjects} ajoutés (${merged.keptProjects} déjà sur le Mac, ${plan.skipped.length} ignorés)`,
  );
  console.log(`  groupes : ${merged.addedWorkspaces} ajoutés`);
  console.log(
    `  comptes : ${mergedAccounts.added} ajoutés (${accountPlan.skipped.length} ignorés)`,
  );
  console.log(`  boutons de prompt : ${promptAdded} ajoutés`);
  console.log(
    `  boutons de barre : ${toolbarAdded} ajoutés (${toolbar.skipped.length} ignorés)`,
  );
  console.log(
    `  réglages : ${settings.changed.length > 0 ? settings.changed.join(", ") : "déjà comme pc1"}`,
  );
  for (const s of plan.skipped)
    console.log(`  ignoré, projet « ${s.name} » : ${s.reason}`);
  for (const c of merged.clashes)
    console.log(
      `  ignoré, projet « ${c.name} » : identifiant déjà pris par un autre dossier du Mac`,
    );
  for (const a of accountPlan.skipped)
    console.log(
      `  ignoré, compte ${a.id} (${a.label}) : pas de ~/.claude-accounts/${a.id} sur le Mac`,
    );
  for (const s of toolbar.skipped)
    console.log(`  ignoré, bouton de barre : ${s}`);

  if (dryRun) {
    console.log("[dry-run] Rien n'a été écrit.");
    return;
  }
  const again = running();
  if (again.length > 0) {
    console.log(
      `Arkadia vient de démarrer sur le Mac (pid ${again[0].pid}) : rien n'a été écrit.`,
    );
    process.exit(1);
  }
  writeRemote(
    host,
    STORE_DIR,
    "store.json",
    "store.avant-import.json",
    JSON.stringify(merged.store, null, 2),
  );
  writeRemote(
    host,
    ARKADIA_DIR,
    "accounts.json",
    "accounts.avant-import.json",
    JSON.stringify(mergedAccounts.registry, null, 2),
  );
  console.log(
    "Écrit sur le Mac (sauvegardes : store.avant-import.json, accounts.avant-import.json).",
  );
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  try {
    main();
  } catch (e) {
    console.error(`Échec : ${e.message}`);
    process.exit(1);
  }
}
