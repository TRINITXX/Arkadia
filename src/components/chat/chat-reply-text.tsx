import { useContext, useMemo } from "react";
import { CircleHelp } from "lucide-react";
import type { LightboxContent } from "@/components/modern/ImageThumb";
import {
  MarkdownContent,
  type ToastFn,
} from "@/components/modern/MarkdownContent";
import { ChatGallery } from "@/components/chat/chat-gallery";
import { ChatInlineRound } from "@/components/chat/chat-inline-round";
import { ChatAnswerContext } from "@/lib/chat/chatAnswerContext";
import { lastSentAnswer, type SentReply } from "@/lib/chat/chatAnswerLines";
import { drawnImageKeys, stripRefs } from "@/lib/chat/chatImages";
import { endsWithHourglass } from "@/lib/chat/chatHourglass";
import {
  parseQuestionRound,
  withoutQuestions,
  type RoundQuestion,
} from "@/lib/chat/chatQuestionRound";
import { splitTechDetail } from "@/lib/chat/chatTechDetail";
import type { ImageRef } from "@/lib/imageGallery";
import { usePaneMedia } from "@/lib/peerMedia";

const NO_QUESTIONS: RoundQuestion[] = [];

/**
 * Claude's reply in its frame. `bare`: the question sheet shows its
 * questions, so they leave the message while it does, Claude's other words
 * in place (`withoutQuestions`), and a line says where they went. Else,
 * finished, they show as a card to click under his words (`ChatInlineRound`),
 * with what the user's messages after it answered (`sent`).
 * Under it, the strip of the images its words name but don't show as minis
 * (in a code block, in the sheet's questions) and of its videos.
 */
export function ChatReplyText({
  id,
  text,
  bare,
  streaming = false,
  sent,
  cwd,
  refs,
  onOpen,
  onToast,
}: {
  /** The item's id, as `data-chat-id`: where the sessions overlay jumps to. */
  id?: string;
  text: string;
  bare: boolean;
  /** Still being written: its questions as they come, a card once finished. */
  streaming?: boolean;
  /** The user's messages after it (`sentAfter`): their answers to its questions. */
  sent?: readonly SentReply[];
  cwd: string | null;
  /** Its images (`chatGallery`), for the strip. */
  refs: ImageRef[];
  onOpen: (content: LightboxContent) => void;
  onToast?: ToastFn;
}) {
  const answers = useContext(ChatAnswerContext);
  const { platform } = usePaneMedia();
  const clickable = !bare && !streaming && answers !== null;
  const questions = useMemo(
    () => (clickable ? parseQuestionRound(text, id) : NO_QUESTIONS),
    [clickable, text, id],
  );
  const asked = questions.length > 0;
  const sentAnswers = useMemo(
    () => (sent ? questions.map((q) => lastSentAnswer(sent, q)) : undefined),
    [sent, questions],
  );
  const shown = useMemo(
    () => (bare || asked ? withoutQuestions(text) : text),
    [bare, asked, text],
  );
  const strip = useMemo(
    () => stripRefs(refs, drawnImageKeys(shown, cwd, platform), platform),
    [refs, shown, cwd, platform],
  );
  // « Détail technique » after the last rule: greyed, apart (03/11/2026).
  const parts = useMemo(() => splitTechDetail(shown), [shown]);
  return (
    <>
      {((!bare && !asked) || shown) && (
        <div
          className="reading-md"
          data-chat-prose=""
          data-chat-id={id}
          data-hourglass={endsWithHourglass(shown) ? "" : undefined}
        >
          <MarkdownContent
            text={(parts ? parts.main : shown) || " "}
            baseDir={cwd}
            onOpen={onOpen}
            onToast={onToast}
            inlineImages={false}
          />
          {parts && (
            <div className="chat-tech">
              <MarkdownContent
                text={parts.tech}
                baseDir={cwd}
                onOpen={onOpen}
                onToast={onToast}
                inlineImages={false}
              />
            </div>
          )}
        </div>
      )}
      {asked && answers && (
        <ChatInlineRound
          questions={questions}
          answers={answers}
          sent={sentAnswers}
        />
      )}
      {bare && (
        <div className="chat-bare-note">
          <CircleHelp /> Ses questions sont dans la fiche, sous la conversation
        </div>
      )}
      <ChatGallery refs={strip} onOpen={onOpen} />
    </>
  );
}
