/** Where the Mac keeps what Syncthing brings from pc1's Desktop. */
const MAC_PROJECTS = "~/Projets";

/** `C:\Users\x\Desktop\...` in forward slashes, no trailing slash. */
function slashed(path: string): string {
  return path.replace(/\\/g, "/").replace(/\/+$/, "");
}

/** A `..` step would climb out of the synced place the path seems to be in. */
function climbs(slashedPath: string): boolean {
  return slashedPath.split("/").some((part) => part.trim() === "..");
}

/**
 * The folder a pc1 project has on the Mac (Syncthing, see
 * docs/portage-mac.md): `Desktop\X` is `~/Projets/X`. The few synced folders
 * that are not under the Desktop have their own place. Only a guess,
 * used by scripts/mac-import-from-pc1.mjs.
 */
export function macFolderFor(pc1Path: string): string {
  const p = slashed(pc1Path.trim());
  const desktop = /^[a-z]:\/Users\/[^/]+\/Desktop\/(.+)$/i.exec(p);
  if (desktop) {
    const rel = desktop[1];
    // `Desktop\Transferts` is the shared drop folder, in the Mac's home.
    if (/^transferts(\/|$)/i.test(rel)) return `~/${rel}`;
    return `${MAC_PROJECTS}/${rel}`;
  }
  const assets = /^d:\/Assets IA(\/.*)?$/i.exec(p);
  if (assets)
    return `${MAC_PROJECTS}/Claude Desktop/Assets IA${assets[1] ?? ""}`;
  const claude = /^[a-z]:\/Users\/[^/]+\/(\.claude(?:\/.*)?)$/i.exec(p);
  if (claude) return `~/${claude[1]}`;
  // Not a synced place: the folder's own name under Projets.
  const name = p.split("/").filter(Boolean).pop();
  return name ? `${MAC_PROJECTS}/${name}` : MAC_PROJECTS;
}

/**
 * The Mac folder of a pc1 project, or null when the path is not in a place
 * Syncthing brings to the Mac (`macFolderFor` would guess `~/Projets/<name>`
 * for it: right for a first guess, wrong when the folder is taken as the
 * project's without asking, an unrelated folder of the same name). `macHome`
 * replaces the `~`. The rule of scripts/mac-import-from-pc1.mjs, and of a
 * project that pc1 adds to the common list (`sharedProjects.ts`).
 */
export function syncedMacFolder(
  pc1Path: string,
  macHome: string,
): string | null {
  const p = slashed(pc1Path.trim());
  if (climbs(p)) return null;
  const synced =
    /^[a-z]:\/Users\/[^/]+\/Desktop\/.+/i.test(p) ||
    /^d:\/Assets IA(\/|$)/i.test(p) ||
    /^[a-z]:\/Users\/[^/]+\/\.claude(\/|$)/i.test(p);
  if (!synced) return null;
  const mac = macFolderFor(pc1Path);
  return mac.startsWith("~") ? slashed(macHome) + mac.slice(1) : mac;
}

/**
 * The pc1 folder of a Mac project: the same rule read backwards
 * (`~/Projets/X` is `Desktop\X`, `~/Transferts` and `~/.claude` too), null
 * outside those places. `desktop` and `home` are pc1's, as Windows writes
 * them (`C:\Users\x\Desktop`): the folder comes back with backslashes, as
 * pc1's own projects hold theirs.
 */
export function syncedPc1Folder(
  macPath: string,
  desktop: string,
  home: string,
): string | null {
  const p = slashed(macPath.trim());
  if (climbs(p)) return null;
  const back = (base: string, rel: string) =>
    `${base.replace(/[\\/]+$/, "")}\\${rel.replace(/\//g, "\\")}`;
  const projets = /^\/Users\/[^/]+\/Projets\/(.+)$/.exec(p);
  if (projets) return back(desktop, projets[1]);
  const transferts = /^\/Users\/[^/]+\/(Transferts(?:\/.*)?)$/.exec(p);
  if (transferts) return back(desktop, transferts[1]);
  const claude = /^\/Users\/[^/]+\/(\.claude(?:\/.*)?)$/.exec(p);
  if (claude) return back(home, claude[1]);
  return null;
}
