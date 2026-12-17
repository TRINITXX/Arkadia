import type { RefObject } from "react";
import { Check, ChevronRight, CircleCheck } from "lucide-react";
import type { SentAnswer } from "@/lib/chat/chatAnswerLines";
import type { RoundQuestion } from "@/lib/chat/chatQuestionRound";
import { messageTime } from "@/lib/messageTime";

/**
 * Claude's questions the user's messages answered, every one: a line
 * each, its answer in a green pill (the user's pick B of 17/12/2026).
 * « Revoir les questions » opens them again, to answer otherwise.
 */
export function ChatRoundRecap({
  questions,
  sent,
  boxRef,
  onReview,
}: {
  questions: RoundQuestion[];
  /** Each question's last answer sent, in its order. */
  sent: readonly SentAnswer[];
  /** Its card: where the focus goes when it comes back. */
  boxRef: RefObject<HTMLDivElement>;
  onReview: () => void;
}) {
  const n = questions.length;
  // When the last answer went: a correction's time, if one came.
  const last = Math.max(...sent.map((a) => a.at ?? -1));
  const time = last < 0 ? null : messageTime(new Date(last).toISOString());
  return (
    <div className="chat-sheet-q chat-inline-q chat-recap-q" ref={boxRef}>
      <div className="hd">
        <span className="title">
          <CircleCheck />
          Tu as répondu
        </span>
        <span className="pos">
          {n} sur {n}
          {time && ` · ${n > 1 ? "envoyées" : "envoyée"} à ${time}`}
        </span>
      </div>
      <div className="recap">
        {questions.map((q, i) => (
          <div className="row" key={q.key}>
            <span className="n">{q.id}</span>
            <span className="t" title={q.title}>
              {q.title}
            </span>
            <span className="a">
              <Check />
              {sent[i].said}
            </span>
          </div>
        ))}
      </div>
      <div className="ft">
        Pour changer d’avis, rouvre les questions
        <button type="button" className="nx" onClick={onReview}>
          Revoir les questions
          <ChevronRight />
        </button>
      </div>
    </div>
  );
}
