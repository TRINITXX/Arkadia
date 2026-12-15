import { Globe } from "lucide-react";
import { toggleChromeOf, useChromePaneState } from "@/lib/chromePanes";

/**
 * A « Chrome » chip under the input while Claude drives a Chrome window for
 * this chat, beside the shells' one (Alexis, 05/11/2026): the window may be
 * hidden, parked off-screen. A click shows it in the panel, or hides it.
 * « Chrome du Mac » while Claude browses in the Mac's Chrome (Alexis,
 * 15/12/2026): pc1 has no window of it, the click does nothing.
 */
export function ChatChromeChip({ paneId }: { paneId: string }) {
  const state = useChromePaneState(paneId);
  if (state === "off") return null;
  if (state === "mac") {
    return (
      <span
        className="chat-chip chrome static"
        title="Claude navigue dans le Chrome du Mac"
      >
        <Globe /> Chrome du Mac
      </span>
    );
  }
  return (
    <span
      className="chat-chip chrome"
      onClick={() => toggleChromeOf(paneId)}
      title="Claude pilote une fenêtre Chrome : clic pour l'afficher ou la cacher"
    >
      <Globe /> Chrome
    </span>
  );
}
