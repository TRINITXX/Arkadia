import { hostName } from "@/lib/hostUi";
import type {
  FileParts,
  PeerUpload,
  PeerUploadRefusal,
} from "@/lib/peerUpload";
import { quotePathsForShell, type PaneShell } from "@/lib/shellQuote";
import type { Host } from "@/types";

/**
 * A file of this machine put in a pane of the other machine (lot 3b-2 of
 * « Égalité pc1 / Mac », `docs/portage-mac.md`): dropped, picked, copied as
 * an image, it is sent to the machine that holds the pane (`sendFileToPeer`),
 * and its path there is what the pane gets, as a local file's would be. The
 * decisions are here, free of the page; `sendToPaneOwner.ts` plugs in the
 * real reader and sender.
 */

/** A file waiting to go: its name on the other machine, and its bytes (a
 *  file of this machine is read part after part as it goes). */
export interface UploadSource {
  name: string;
  file: Blob | FileParts;
}

/** Why one file did not arrive. */
export type SendRefusal = PeerUploadRefusal;

export interface SendFailure {
  name: string;
  refusal: SendRefusal;
}

/** What a batch came to: the paths there, in the order the files were given,
 *  and the files that did not go. */
export interface SendOutcome {
  paths: string[];
  failures: SendFailure[];
}

/** The shell a pane types into: pc1 runs pwsh and the Mac zsh, and a pane
 *  of the other machine runs the other one's. */
export function paneShell(remote: boolean, mac: boolean): PaneShell {
  return remote === mac ? "pwsh" : "posix";
}

/** The text typed into a terminal for the files' paths there (a space
 *  after, to type on), and the paths its shell cannot take
 *  (`refusedPathsNotice` says which). */
export function pathsPrompt(
  paths: readonly string[],
  remote: boolean,
  mac: boolean,
): { text: string; refused: string[] } {
  const { text, refused } = quotePathsForShell(paths, paneShell(remote, mac));
  return { text: text ? `${text} ` : "", refused };
}

/** The toast shown while files go, `owner` being the machine they go to. */
export function sendingNotice(owner: Host): string {
  return `Envoi vers ${hostName(owner)}…`;
}

/** `Le Mac` / `pc1`, at the start of a sentence (pc1 keeps its lower case). */
function sentenceHost(owner: Host): string {
  return owner === "mac" ? "Le Mac" : "pc1";
}

/** What one refusal says, for files going to `owner`. */
export function refusalNotice(refusal: SendRefusal, owner: Host): string {
  switch (refusal) {
    case "tooBig":
      return "Fichier trop lourd pour passer d'une machine à l'autre (plus de 200 Mo).";
    case "unreachable":
      return `${sentenceHost(owner)} n'est pas joignable.`;
    case "refused":
      return `Envoi refusé par ${hostName(owner)}.`;
    case "folder":
      return "Un dossier ne passe pas d'une machine à l'autre.";
    case "unreadable":
      return "Fichier illisible, il n'a pas été envoyé.";
  }
}

/**
 * The toasts for the files that failed: one per kind of refusal, with the
 * names of the files when the batch held several.
 */
export function failureNotices(
  failures: readonly SendFailure[],
  owner: Host,
  batch: number,
): string[] {
  const byRefusal = new Map<SendRefusal, string[]>();
  for (const { name, refusal } of failures) {
    byRefusal.set(refusal, [...(byRefusal.get(refusal) ?? []), name]);
  }
  return [...byRefusal].map(([refusal, names]) => {
    const text = refusalNotice(refusal, owner);
    return batch > 1
      ? `${text} Fichiers concernés : ${names.join(", ")}.`
      : text;
  });
}

export interface SendDeps {
  /** `sendFileToPeer` for this pane. */
  send: (file: Blob | FileParts, name: string) => Promise<PeerUpload>;
}

/**
 * Sends `sources` one after the other, in order, and answers the paths of
 * those that arrived, in that order. A file that fails is listed and the
 * next goes on; once the other machine is unreachable the rest are listed
 * too, without trying each.
 */
export async function sendInOrder(
  sources: readonly UploadSource[],
  { send }: SendDeps,
): Promise<SendOutcome> {
  const paths: string[] = [];
  const failures: SendFailure[] = [];
  let down = false;
  for (const { name, file } of sources) {
    if (down) {
      failures.push({ name, refusal: "unreachable" });
      continue;
    }
    const sent = await send(file, name);
    if ("path" in sent) {
      paths.push(sent.path);
      continue;
    }
    failures.push({ name, refusal: sent.refused });
    if (sent.refused === "unreachable") down = true;
  }
  return { paths, failures };
}

/** The name a file of `path` goes under: its last part. */
export function nameOfPath(path: string): string {
  return path.split(/[\\/]/).pop() ?? "";
}
