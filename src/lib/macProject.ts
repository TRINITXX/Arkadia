/** Where the Mac keeps what Syncthing brings from pc1's Desktop. */
const MAC_PROJECTS = "~/Projets";

/** `C:\Users\x\Desktop\...` in forward slashes, no trailing slash. */
function slashed(path: string): string {
  return path.replace(/\\/g, "/").replace(/\/+$/, "");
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
