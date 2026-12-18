import { useMemo, type RefObject } from "react";
import { Images } from "lucide-react";
import { FilePicker, prefetchPhotos } from "@/components/FilePicker";
import type { ChatDraft } from "@/lib/chat/chatDrafts";
import {
  PICKER_GAP_PX,
  useDraftFilePicker,
} from "@/lib/chat/useDraftFilePicker";
import { useChatLayer } from "@/lib/chat/useChatLayers";
import { LOCAL_MEDIA, PaneMediaContext, usePaneMedia } from "@/lib/peerMedia";
import type { Notify } from "@/lib/sendToPaneOwner";

/**
 * The terminal rail's buttons (`PaneInputRail`) in the chat's input, with
 * their icons and accents: insert files. Code is copied from each block and
 * each reply instead; « Messages seuls » is gone (the user's ask of
 * 26/11/2026). Kept together so the group can move.
 */
export function ChatRailActions({
  onDraft,
  areaRef,
  active,
  onToast,
}: {
  onDraft: React.Dispatch<React.SetStateAction<ChatDraft>>;
  /** The input: it keeps the focus, the picked files go above it as cards. */
  areaRef: RefObject<HTMLTextAreaElement | null>;
  /** The pane is the active one and on screen (the file picker closes otherwise). */
  active: boolean;
  /** Where a file's trip to the other machine is told. */
  onToast?: Notify;
}) {
  // A chat of the other machine: the files picked go over to it.
  const { remoteId } = usePaneMedia();
  const remote = useMemo(
    () =>
      remoteId
        ? { paneId: remoteId, notify: onToast ?? (() => {}) }
        : undefined,
    [remoteId, onToast],
  );
  const {
    open: picking,
    room,
    wrapRef,
    show,
    close,
    insert,
  } = useDraftFilePicker(areaRef, onDraft, active, remote);
  // Esc with the focus back in the input closes it, not Claude's turn.
  useChatLayer(picking, close);

  return (
    <span
      ref={wrapRef}
      className="chat-rail"
      // The input keeps the focus (the picker panel stops this, it wants it).
      onMouseDown={(e) => e.preventDefault()}
    >
      {picking && (
        // This machine's files (`list_recent_files`), in a chat of the other
        // machine too: its hover preview reads them here.
        <PaneMediaContext.Provider value={LOCAL_MEDIA}>
          <FilePicker
            onInsert={insert}
            onClose={close}
            bottom={PICKER_GAP_PX}
            maxHeight={room}
            above
            onNotify={onToast}
          />
        </PaneMediaContext.Provider>
      )}
      <button
        type="button"
        className={`chat-ib sky${picking ? " on" : ""}`}
        title="Insérer des fichiers (photos, téléchargements)"
        aria-label="Insérer des fichiers"
        aria-pressed={picking}
        // Warm the listing while the pointer travels (the rail does too; not in
        // the Mac's app, where `prefetchPhotos` waits for the click).
        onMouseEnter={prefetchPhotos}
        onClick={picking ? close : show}
      >
        <Images />
      </button>
    </span>
  );
}
