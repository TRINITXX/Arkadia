import { useEffect, useRef, useState } from "react";
import { CircleDollarSign, Pause, X } from "lucide-react";
import { closeLimitNotice, useLimitNotice } from "@/lib/chat/chatLimitNotice";
import { useCredits } from "@/lib/credits";
import { LOCAL_MODEL } from "@/lib/pseudoAccounts";

/**
 * Above a chat's input while the usage limit holds it with no other account
 * free (the user's pick C of 13/11/2026): what happens next, and a way on
 * now. While the local mode can run, « Continuer avec Flash-Next » (its
 * « LOCAL » tag, the pick C « citron étiquette » of 05/12/2026); else the
 * API credits, shown only with a key on disk, and saying why they can't
 * when the last Console read found them used up.
 */
export function ChatLimitBanner({ chatId }: { chatId: string }) {
  const notice = useLimitNotice(chatId);
  const credits = useCredits();
  const [going, setGoing] = useState(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  if (!notice) return null;
  const { onLocal, onCredits } = notice;
  const go = (move: () => Promise<boolean>) => {
    setGoing(true);
    // Moved: this pane is gone. Failed: the wait goes on, try again.
    void move()
      .catch(() => false)
      .then((moved) => {
        if (!moved && mounted.current) setGoing(false);
      });
  };
  return (
    <div className="chat-limit-banner" role="status">
      <Pause />
      <span>{notice.text}</span>
      {onLocal ? (
        <button
          type="button"
          className="chat-btn chat-local-go"
          disabled={going}
          title={`Reprendre ce chat tout de suite sur ${LOCAL_MODEL.fullName}, sur ce PC, sans quota`}
          onClick={() => go(onLocal)}
        >
          <i className="tag" aria-hidden="true">
            LOCAL
          </i>
          {going ? (
            "Bascule…"
          ) : (
            <span>
              Continuer avec <b>{LOCAL_MODEL.name}</b>
            </span>
          )}
        </button>
      ) : (
        onCredits &&
        credits.keyPresent && (
          <button
            type="button"
            className="chat-btn primary"
            disabled={going || credits.exhausted}
            title={
              credits.exhausted
                ? "La Console dit les crédits API épuisés"
                : "Reprendre ce chat tout de suite sur les crédits API, en Opus 5.5"
            }
            onClick={() => go(onCredits)}
          >
            <CircleDollarSign />
            {credits.exhausted
              ? "Crédits API épuisés"
              : going
                ? "Bascule…"
                : "Continuer sur les crédits"}
          </button>
        )
      )}
      <button
        type="button"
        className="chat-limit-close"
        title="Fermer (l'attente continue)"
        aria-label="Fermer le bandeau"
        onClick={() => closeLimitNotice(chatId)}
      >
        <X />
      </button>
    </div>
  );
}
