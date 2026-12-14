import { ChatPane } from "@/components/chat/chat-pane";
import type { ClientLink } from "@/client/clientLink";
import { paneStateOf } from "@/client/clientSidebar";
import { useClientChat } from "@/client/useClientChat";
import type { RemotePane } from "@/lib/remoteSnapshot";

// One identity each: the pane's effects depend on them.
function noop() {}
const noSessions = () => Promise.resolve(new Set<string>());
function warn(level: "info" | "error", message: string) {
  console.warn(`[${level}]`, message);
}

/**
 * The desktop's `ChatPane` on a conversation pane of pc1's, and the owner of
 * its chat on this page: once it unmounts, the chat is forgotten here and no
 * longer sent again after a reconnect (`useClientChat`). Session, label and
 * lock changes are the brain's to keep: nothing is sent back for them.
 */
export function ClientChatPane({
  link,
  pane,
  isActive,
  onActivate,
}: {
  link: ClientLink;
  pane: RemotePane;
  isActive: boolean;
  onActivate: () => void;
}) {
  useClientChat(link, pane.id);
  if (!pane.chatPane) return null;
  return (
    <ChatPane
      pane={paneStateOf(pane)}
      chat={pane.chatPane}
      isActive={isActive}
      onActivate={onActivate}
      onSession={noop}
      onLabel={noop}
      onKeepAccount={noop}
      liveSessions={noSessions}
      onToast={warn}
    />
  );
}
