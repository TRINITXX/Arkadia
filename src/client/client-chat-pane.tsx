import { ChatPane } from "@/components/chat/chat-pane";
import {
  failuresNotice,
  filesOf,
  messageOf,
  uploadFiles,
} from "@/client/clientFiles";
import type { ClientLink } from "@/client/clientLink";
import { paneStateOf } from "@/client/clientSidebar";
import { useClientChat } from "@/client/useClientChat";
import { dropPathsInChat } from "@/lib/chat/chatDrop";
import { IMAGE_TYPES } from "@/lib/chat/pastedImages";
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
 *
 * Files pasted in its input with no image among them (a PDF copied in the
 * Finder) are sent to pc1 and become cards, as a drop (`useClientDrop`). A
 * pasted image stays the input's own: it goes with the message, as on the
 * desktop.
 */
export function ClientChatPane({
  link,
  pane,
  isActive,
  onActivate,
  say,
}: {
  link: ClientLink;
  pane: RemotePane;
  isActive: boolean;
  onActivate: () => void;
  /** The page's notice: why a pasted file did not reach pc1. */
  say: (message: string) => void;
}) {
  useClientChat(link, pane.id);
  if (!pane.chatPane) return null;

  const pasteFiles = (e: React.ClipboardEvent<HTMLDivElement>) => {
    const area = e.target;
    if (!(area instanceof HTMLTextAreaElement) || !area.closest(".chat-box"))
      return;
    const files = filesOf(e.clipboardData);
    if (files.length === 0 || files.some((f) => IMAGE_TYPES.includes(f.type)))
      return;
    e.preventDefault();
    e.stopPropagation();
    void uploadFiles(files)
      .then(({ paths, failures }) => {
        const notice = failuresNotice(failures);
        if (notice) say(notice);
        if (paths.length > 0)
          dropPathsInChat(pane.id, paths, area, area.isConnected);
      })
      .catch((err: unknown) => say(messageOf(err)));
  };

  return (
    // `contents`: the chat still fills the pane's box.
    <div className="contents" onPasteCapture={pasteFiles}>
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
    </div>
  );
}
