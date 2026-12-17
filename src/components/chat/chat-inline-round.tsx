import { useContext, useEffect, useRef, useState } from "react";
import { ChevronRight, CircleHelp, ListChecks } from "lucide-react";
import { ChatRoundOptions } from "@/components/chat/chat-round-options";
import { ChatRoundRecap } from "@/components/chat/chat-round-recap";
import {
  ChatInputAnswersContext,
  type ChatAnswers,
} from "@/lib/chat/chatAnswerContext";
import {
  hasChoices,
  inputLine,
  type SentAnswer,
} from "@/lib/chat/chatAnswerLines";
import {
  nextQuestionLeft,
  type RoundQuestion,
} from "@/lib/chat/chatQuestionRound";

const NOTHING_SENT: readonly (SentAnswer | null)[] = [];

/**
 * Claude's questions in his message while the sheet doesn't show them
 * (folded, closed, a past round): the sheet's look, one question at a time
 * under its bar (the user's pick C of 17/12/2026). A click puts the answer
 * in the input, a line per question (`withAnswerLine`): another pick takes
 * its place, the one picked again takes it out. What the input holds says
 * which is picked (`inputLine`), and a pick moves on to a question left.
 * Every question answered by the user's messages after it (`sent`): a
 * recap of his answers instead (`ChatRoundRecap`), until he opens them
 * again; one left unanswered keeps them all to click, the sent ones marked.
 */
export function ChatInlineRound({
  questions,
  answers,
  sent = NOTHING_SENT,
}: {
  questions: RoundQuestion[];
  answers: ChatAnswers;
  /** Each question's last answer sent (`lastSentAnswer`), in its order. */
  sent?: readonly (SentAnswer | null)[];
}) {
  const input = useContext(ChatInputAnswersContext);
  const lines = questions.map((q) => inputLine(input, q));
  const answered = lines.map((l) => l !== null);
  const sentOf = (i: number) => sent[i] ?? null;
  const done = answered.map((a, i) => a || sentOf(i) !== null);
  // Opens on the first question answered nowhere yet.
  const [step, setStep] = useState(() => Math.max(0, done.indexOf(false)));
  const [review, setReview] = useState(false);
  // A new answer sent (a correction): its recap again.
  const sentKey = sent.map((a) => a?.said ?? "").join("\n");
  const [seenKey, setSeenKey] = useState(sentKey);
  if (seenKey !== sentKey) {
    setSeenKey(sentKey);
    setReview(false);
  }
  // One view takes the other's place: the focus goes to the new one, not
  // lost on the page.
  const box = useRef<HTMLDivElement>(null);
  const switched = useRef(false);
  const showReview = (on: boolean) => {
    switched.current = true;
    setReview(on);
  };
  useEffect(() => {
    if (!switched.current) return;
    switched.current = false;
    box.current
      ?.querySelector<HTMLButtonElement>(
        review ? '[role="tab"][aria-selected="true"]' : ".nx",
      )
      ?.focus();
  }, [review]);
  const allSent = questions.every((_, i) => sentOf(i) !== null);
  // A new answer in the input shows where it goes, never under the recap.
  const reviewing = review || answered.some(Boolean);
  if (allSent && !reviewing)
    return (
      <ChatRoundRecap
        questions={questions}
        sent={questions.map((_, i) => sentOf(i) as SentAnswer)}
        boxRef={box}
        onReview={() => showReview(true)}
      />
    );

  const at = Math.min(step, questions.length - 1);
  const q = questions[at];
  const picked = lines[at]?.pick ?? null;
  const went = sentOf(at);
  const after = (at + 1) % questions.length;

  const pick = (key: string) => {
    const again = picked === key;
    // Refused (a command in the input): it stays on this question.
    if (!answers.pick(q, again ? null : key) || again) return;
    const next = nextQuestionLeft(
      done.map((d, i) => d || i === at),
      at,
    );
    if (next !== null) setStep(next);
  };

  return (
    <div className="chat-sheet-q chat-inline-q" ref={box}>
      <div className="hd">
        <span className="title">
          <CircleHelp />
          Questions de Claude
        </span>
        <div className="steps" role="tablist" aria-label="Questions">
          {questions.map((x, i) => (
            <button
              key={x.key}
              type="button"
              role="tab"
              aria-selected={i === at}
              aria-label={`${x.id} : ${x.title}`}
              className={`seg${i === at ? " on" : ""}${done[i] ? " done" : ""}`}
              title={`${x.id} · ${x.title}${answered[i] ? " (dans la saisie)" : sentOf(i) ? " (envoyée)" : ""}`}
              onClick={() => setStep(i)}
            />
          ))}
        </div>
        <span className="pos">
          {at + 1} sur {questions.length}
        </span>
        {allSent && !answered.some(Boolean) && (
          <button
            type="button"
            className="x"
            title="Revenir au récapitulatif"
            aria-label="Revenir au récapitulatif"
            onClick={() => showReview(false)}
          >
            <ListChecks />
          </button>
        )}
      </div>
      <div className="qs" role="tabpanel">
        <div className="q">
          <div className="qt">{q.title}</div>
          {/* Always whole, as in the sheet: a line hidden is a line missed. */}
          {q.body && (
            <div className="qb">
              {q.body.charAt(0).toUpperCase() + q.body.slice(1)}
            </div>
          )}
          <ChatRoundOptions
            q={q}
            picked={picked}
            sent={went?.pick ?? null}
            onPick={pick}
          />
          {/* Words of his own, no option: they show as he sent them. */}
          {went && went.pick === null && (
            <div className="sent-words">
              Envoyée : <b>{went.said}</b>
            </div>
          )}
        </div>
      </div>
      <div className="ft">
        {hasChoices(q)
          ? "Un clic met la réponse dans la saisie"
          : "Réponds dans la saisie"}
        {questions.length > 1 && (
          <button type="button" className="nx" onClick={() => setStep(after)}>
            Question {after + 1}
            <ChevronRight />
          </button>
        )}
      </div>
    </div>
  );
}
