import { useContext, useState } from "react";
import { ChevronRight, CircleHelp } from "lucide-react";
import { ChatRoundOptions } from "@/components/chat/chat-round-options";
import {
  ChatInputAnswersContext,
  type ChatAnswers,
} from "@/lib/chat/chatAnswerContext";
import { hasChoices, inputLine } from "@/lib/chat/chatAnswerLines";
import {
  nextQuestionLeft,
  type RoundQuestion,
} from "@/lib/chat/chatQuestionRound";

/**
 * Claude's questions in his message while the sheet doesn't show them
 * (folded, closed, a past round): the sheet's look, one question at a time
 * under its bar (the user's pick C of 17/12/2026). A click puts the answer
 * in the input, a line per question (`withAnswerLine`): another pick takes
 * its place, the one picked again takes it out. What the input holds says
 * which is picked (`inputLine`), and a pick moves on to a question left.
 */
export function ChatInlineRound({
  questions,
  answers,
}: {
  questions: RoundQuestion[];
  answers: ChatAnswers;
}) {
  const input = useContext(ChatInputAnswersContext);
  const lines = questions.map((q) => inputLine(input, q));
  const answered = lines.map((l) => l !== null);
  // Opens on the first question the input doesn't answer yet.
  const [step, setStep] = useState(() => Math.max(0, answered.indexOf(false)));
  const at = Math.min(step, questions.length - 1);
  const q = questions[at];
  const picked = lines[at]?.pick ?? null;
  const after = (at + 1) % questions.length;

  const pick = (key: string) => {
    const again = picked === key;
    // Refused (a command in the input): it stays on this question.
    if (!answers.pick(q, again ? null : key) || again) return;
    const next = nextQuestionLeft(
      answered.map((done, i) => done || i === at),
      at,
    );
    if (next !== null) setStep(next);
  };

  return (
    <div className="chat-sheet-q chat-inline-q">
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
              className={`seg${i === at ? " on" : ""}${answered[i] ? " done" : ""}`}
              title={`${x.id} · ${x.title}${answered[i] ? " (dans la saisie)" : ""}`}
              onClick={() => setStep(i)}
            />
          ))}
        </div>
        <span className="pos">
          {at + 1} sur {questions.length}
        </span>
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
          <ChatRoundOptions q={q} picked={picked} onPick={pick} />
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
