import { useEffect, useState } from "react";
import { Snail, TriangleAlert } from "lucide-react";
import { elapsedLabel } from "@/lib/chat/chatLabels";
import { useChatShown } from "@/lib/chat/useChatShown";
import {
  LOCAL_BOOT_LINE,
  LOCAL_SLOW_NOTICE,
  useLocalModel,
  useLocalModelStop,
} from "@/lib/localModel";

/**
 * Above a local chat's input, what the local model does that the chat waits
 * on: loading (« Démarrage de Flash-Next… » and its seconds, as the live
 * line says a step), slow for lack of free RAM (« Arrêter le modèle »: the
 * next message starts it again), failed (Rust's message). Ready, asleep or
 * not read yet: nothing. The loading line only in a chat that waits on it
 * (`holding`: a message or answer held, `chatHolds`); the others keep the
 * status bar's tag.
 */
export function ChatLocalLine({ holding }: { holding: boolean }) {
  const model = useLocalModel();
  const { stop, stopping, failed } = useLocalModelStop();
  const starting = model?.state === "starting" && holding;
  const [now, setNow] = useState(() => Date.now());
  // Its clock stops while the tab is hidden, and is right again on return.
  const shown = useChatShown();
  useEffect(() => {
    if (!starting || !shown) return;
    setNow(Date.now());
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [starting, shown]);

  if (model?.state === "starting") {
    if (!starting) return null;
    const since = model.startedAt;
    return (
      <div className="chat-live">
        <span className="chat-live-now">
          <span className="spin" />
          <span className="what" title={LOCAL_BOOT_LINE}>
            {LOCAL_BOOT_LINE}
          </span>
          {since !== null && (
            <span className="figures">{` · ${elapsedLabel(now - since)}`}</span>
          )}
        </span>
      </div>
    );
  }
  if (model?.state === "slow") {
    return (
      <div className="chat-local-note" role="status">
        <Snail />
        <span>{failed ?? LOCAL_SLOW_NOTICE}</span>
        <button
          type="button"
          className="chat-btn"
          disabled={stopping}
          title="Le prochain message relance le modèle"
          onClick={stop}
        >
          {stopping ? "Arrêt…" : "Arrêter le modèle"}
        </button>
      </div>
    );
  }
  if (model?.state === "error") {
    return (
      <div className="chat-local-note error" role="alert">
        <TriangleAlert />
        <span>{model.message ?? "Le modèle local s'est arrêté."}</span>
      </div>
    );
  }
  return null;
}
