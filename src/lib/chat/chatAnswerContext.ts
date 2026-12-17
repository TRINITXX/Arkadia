import { createContext } from "react";
import {
  NO_INPUT_ANSWERS,
  type InputAnswers,
} from "@/lib/chat/chatAnswerLines";
import type { RoundQuestion } from "@/lib/chat/chatQuestionRound";

/**
 * Claude's questions answered from his message (`ChatInlineRound`): a pick
 * goes into the pane's input. None given (the sessions' preview, a
 * subagent's sheet, a chat that ended): his questions stay as he wrote them.
 */
export interface ChatAnswers {
  /** The question's line in the input picks `pick` (an option's key,
   *  `reco`), or none. False: refused (a command in the input). */
  pick: (q: RoundQuestion, pick: string | null) => boolean;
}

/** Stable: every reply reads it, none draws again as the user types. */
export const ChatAnswerContext = createContext<ChatAnswers | null>(null);

/** The input as the questions read it: only they and the sheet read it. */
export const ChatInputAnswersContext =
  createContext<InputAnswers>(NO_INPUT_ANSWERS);
