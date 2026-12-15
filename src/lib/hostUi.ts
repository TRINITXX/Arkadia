/**
 * What the sidebar and tab bar say of a machine: its name for a screen
 * reader, which tabs count as away. Pure, so it is tested without a screen.
 */

import { localHost } from "@/lib/remoteTabs";
import type { Host } from "@/types";

/** « pc1 » / « le Mac », for a sentence (« Sur pc1 », « Sur le Mac »). */
export function hostName(host: Host): string {
  return host === "mac" ? "le Mac" : "pc1";
}

/** The switch's accessible name for a machine's button. */
export function newSessionsLabel(host: Host): string {
  return `Nouvelles sessions sur ${hostName(host)}`;
}

/** The machine a tab or project lives on: absent = this one. */
export function hostOf(host: Host | undefined, mac?: boolean): Host {
  return host ?? localHost(mac);
}

/**
 * Whether a tab or project of `host` (absent = this machine) is greyed: it
 * belongs to the other machine and the link to it is down. A local one never
 * is, whatever the link does.
 */
export function isHostUnreachable(
  host: Host | undefined,
  connected: boolean,
  mac?: boolean,
): boolean {
  return host !== undefined && host !== localHost(mac) && !connected;
}
