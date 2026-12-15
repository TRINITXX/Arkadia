import { useCallback, useEffect } from "react";
import type { ClientLink } from "@/client/clientLink";
import type { AccountsState, BlockedUntil } from "@/lib/accounts";
import { publishAccountQuota } from "@/lib/accountQuota";
import { useCreditsPoll } from "@/lib/credits";
import { useLocalModelFeed } from "@/lib/localModel";
import type { RemoteAction } from "@/lib/remoteActions";
import { useAccounts } from "@/lib/useAccounts";
import { useMounted } from "@/lib/useMounted";

export interface ClientAccountsApi {
  /** Null until pc1 first answers. */
  state: AccountsState | null;
  onSelect: (id: string) => void;
  onRename: (id: string, label: string) => void;
  onRecolor: (id: string, color: string) => void;
}

/** This page knows no limit hit: pc1's chats report them, not the Mac's. */
const NO_BLOCKS: BlockedUntil = {};

/**
 * The sidebar's « Comptes » on the client page: pc1's accounts read through
 * the relayed commands (every 15 s, as the desktop), its credits and its
 * local model. Choosing, renaming and recolouring an account ask pc1
 * (`setAccount`, `updateAccount`), then read the state again. Adding,
 * logging in, the rotation switch and removing stay the desktop's.
 */
export function useClientAccounts(
  link: ClientLink,
  say: (message: string) => void,
): ClientAccountsApi {
  const { state, refresh } = useAccounts();
  const mounted = useMounted();
  useCreditsPoll();
  useLocalModelFeed();
  // The chats' footers read each account's Fable share from here.
  const accounts = state?.accounts;
  useEffect(() => {
    publishAccountQuota(accounts ?? [], NO_BLOCKS);
  }, [accounts]);

  const run = useCallback(
    async (action: RemoteAction) => {
      try {
        await link.act(action);
      } catch (e) {
        if (mounted.current) say(e instanceof Error ? e.message : String(e));
      }
      if (mounted.current) await refresh();
    },
    [link, say, mounted, refresh],
  );
  const onSelect = useCallback(
    (accountId: string) => void run({ kind: "setAccount", accountId }),
    [run],
  );
  const onRename = useCallback(
    (accountId: string, label: string) =>
      void run({ kind: "updateAccount", accountId, label }),
    [run],
  );
  const onRecolor = useCallback(
    (accountId: string, color: string) =>
      void run({ kind: "updateAccount", accountId, color }),
    [run],
  );

  return { state, onSelect, onRename, onRecolor };
}
