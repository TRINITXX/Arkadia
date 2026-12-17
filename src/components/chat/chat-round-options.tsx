import { Check, Star } from "lucide-react";
import { recoReason, type RoundQuestion } from "@/lib/chat/chatQuestionRound";

/**
 * A question's options, as the sheet (`ChatQuestionSheet`) and Claude's
 * message (`ChatInlineRound`) show them: Claude's reco inside the option it
 * names, with its reason; a reco naming none is a choice of its own, `reco`.
 * The answer the user already sent wears « Envoyée ». Nothing when the
 * question offers no choice.
 */
export function ChatRoundOptions({
  q,
  picked,
  sent = null,
  onPick,
}: {
  q: RoundQuestion;
  /** The option's key picked, `reco`, or none. */
  picked: string | null;
  /** The pick the user's message after the round sent (`sentAnswer`). */
  sent?: string | null;
  onPick: (key: string) => void;
}) {
  const named = q.options.find((o) => o.key === q.recommendedKey);
  const why =
    named && q.recommendation ? recoReason(q.recommendation, named) : "";
  const ownReco = !named && q.recommendation ? q.recommendation : null;
  if (q.options.length === 0 && !ownReco) return null;
  return (
    <div className="opts" role="radiogroup" aria-label={q.title}>
      {q.options.map((o) => {
        const rec = q.recommendedKey === o.key;
        const on = picked === o.key;
        return (
          <button
            key={o.key}
            type="button"
            role="radio"
            aria-checked={on}
            className={`opt${on ? " on" : ""}${rec ? " rec" : ""}${sent === o.key ? " sent" : ""}`}
            onClick={() => onPick(o.key)}
          >
            <span className="radio" />
            <span className="k">{o.key})</span>
            <span className="v">{o.label}</span>
            {rec && (
              <span className="why">
                <span className="reco">
                  <Star /> Reco
                </span>
                {why}
              </span>
            )}
            {sent === o.key && <SentTag />}
          </button>
        );
      })}
      {ownReco && (
        <button
          type="button"
          role="radio"
          aria-checked={picked === "reco"}
          className={`opt rec${picked === "reco" ? " on" : ""}${sent === "reco" ? " sent" : ""}`}
          onClick={() => onPick("reco")}
        >
          <span className="radio" />
          <span className="reco">
            <Star /> Reco
          </span>
          <span className="v">{ownReco}</span>
          {sent === "reco" && <SentTag />}
        </button>
      )}
    </div>
  );
}

const SentTag = () => (
  <span className="sent-tag">
    <Check /> Envoyée
  </span>
);
