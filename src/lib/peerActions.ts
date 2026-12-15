/**
 * Actions on the other machine's window over the peer link (`peer_act`),
 * besides `peerCloseTab` (`paneTransport.ts`). Same shape as the phone's
 * (`remoteActions.ts`): the other machine runs them as its own `newTab`.
 */

import { invoke } from "@tauri-apps/api/core";
import { peerCloseTab } from "@/lib/paneTransport";

/**
 * Asks the other machine to open a tab in `projectId` (a project both have, or
 * its own). `chat`: a chat asleep, as a project opened on the desktop; else a
 * shell. Resolves with what its window answered (`{ tabId }` when it names the
 * tab), rejects with the link's error (« the Mac is not connected », « the Mac
 * did not answer in time »).
 */
export async function peerNewTab(
  projectId: string,
  chat: boolean,
): Promise<unknown> {
  const id = await invoke<number>("peer_act", {
    action: { kind: "newTab", projectId, chat },
  });
  return invoke("peer_result", { id });
}

/**
 * Closes tabs of the other machine, each through the link. Resolves with how
 * many it did not take (the link down, no answer): a closed one leaves the
 * page by the other machine's next snapshot, not by this call.
 */
export async function closeRemoteTabs(
  tabIds: readonly string[],
): Promise<number> {
  const results = await Promise.allSettled(
    tabIds.map((id) => peerCloseTab(id)),
  );
  return results.filter((r) => r.status === "rejected").length;
}
