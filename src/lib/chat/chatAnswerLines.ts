import type { ChatDraft, DraftImage } from "@/lib/chat/chatDrafts";
import type { ChatItem } from "@/lib/chat/chatState";
import {
  answerName,
  RECO_PICK_WORDS,
  replyQuestions,
  type ReplyLine,
  type RoundQuestion,
} from "@/lib/chat/chatQuestionRound";
import { lastImageNumber, shiftImageTags } from "@/lib/chat/pastedImages";

/**
 * Claude's questions answered in the input, a line each (`Q1 : b) La 2`),
 * as the sheet sends them (`roundReplyLines`): the questions in his message
 * put their picks there (`ChatInlineRound`, the user's pick C of
 * 17/12/2026), and the sheet's send joins what the input holds.
 */

/** A question's line in the input: the pick it starts with (an option's
 *  key, or `reco` for Claude's own recommendation), the words after it. */
export interface AnswerLine {
  pick: string | null;
  words: string;
}

/**
 * The input as Claude's questions read it: its text, and which reply each
 * line's question belongs to (`Q1 : ` heads, by the reply a pick came
 * from). A line no pick wrote (typed, or picked in a pane since remounted)
 * answers the round asked since the user's last message (`live`): every
 * past round has its Q1 too.
 */
export interface InputAnswers {
  text: string;
  owners: Readonly<Record<string, string>>;
  live: readonly string[];
}

export const NO_INPUT_ANSWERS: InputAnswers = {
  text: "",
  owners: {},
  live: [],
};

/** The reply that asked `q`: its `key` is `<reply>#<n>` (`parseQuestionRound`). */
export const replyOf = (q: RoundQuestion): string =>
  q.key.slice(0, q.key.lastIndexOf("#"));

/** The recommendation is a pick of its own when it names no option, as in the sheet. */
const ownReco = (q: RoundQuestion) =>
  !!q.recommendation && !q.options.some((o) => o.key === q.recommendedKey);

/** The question offers picks: options, or a reco of its own. */
export const hasChoices = (q: RoundQuestion): boolean =>
  q.options.length > 0 || ownReco(q);

/** Each pick and the words it writes. */
function picks(q: RoundQuestion): [string, string][] {
  const all = q.options.map((o): [string, string] => [
    o.key,
    `${o.key}) ${o.label}`,
  ]);
  return ownReco(q) ? [...all, ["reco", RECO_PICK_WORDS]] : all;
}

export const headOf = (q: RoundQuestion): string => `${answerName(q)} : `;

/** What may follow a pick's words: « a) La 1 » never reads « a) La 10 ». */
const AFTER_PICK = /^[\s,.;:!?(]/;

function readLine(line: string, q: RoundQuestion): AnswerLine {
  const rest = line.slice(headOf(q).length);
  for (const [key, said] of picks(q)) {
    if (rest === said) return { pick: key, words: "" };
    if (rest.startsWith(said) && AFTER_PICK.test(rest.slice(said.length)))
      return {
        pick: key,
        words: rest.slice(said.length).replace(/^[\s,.;:!?]+/, ""),
      };
  }
  return { pick: null, words: rest };
}

/** The question's line in `text`, or null when the input answers it nowhere. */
export function readAnswerLine(
  text: string,
  q: RoundQuestion,
): AnswerLine | null {
  const line = text.split("\n").find((l) => l.startsWith(headOf(q)));
  return line === undefined ? null : readLine(line, q);
}

/** The input's line for `q`, if it answers this question and not another
 *  reply's of the same name. */
export function inputLine(
  input: InputAnswers,
  q: RoundQuestion,
): AnswerLine | null {
  const owner = input.owners[headOf(q)];
  const mine =
    owner !== undefined
      ? owner === replyOf(q)
      : input.live.includes(replyOf(q));
  return mine ? readAnswerLine(input.text, q) : null;
}

/**
 * `text` with the question's line picking `pick` (null: no pick), the
 * user's words after it kept: in its place when the input has one, else
 * after what it holds. A line left with nothing goes. `own` false: the
 * line there answers another reply's question of the same name
 * (`inputLine`), replaced whole, never its words read as the user's.
 */
export function withAnswerLine(
  text: string,
  q: RoundQuestion,
  pick: string | null,
  own = true,
): string {
  const head = headOf(q);
  const lines = text.split("\n");
  const at = lines.findIndex((l) => l.startsWith(head));
  // Another reply's line keeps only its tags: its image or pasted text
  // still goes, named.
  const words =
    at < 0
      ? ""
      : own
        ? readLine(lines[at], q).words.trim()
        : (lines[at].match(TAGS) ?? []).join(" ");
  const said = picks(q).find(([key]) => key === pick)?.[1] ?? null;
  const body = [said, words || null].filter(Boolean).join(", ");
  if (at >= 0) {
    if (body) lines[at] = head + body;
    else lines.splice(at, 1);
    return lines.join("\n");
  }
  if (!body) return text;
  const before = text.trimEnd();
  return before ? `${before}\n${head}${body}` : head + body;
}

/** An image's or a pasted text's tag: what a line stands for beyond its words. */
const TAGS = /\[Image #\d+\]|\[Texte collé #\d+ · \d+ mots?\]/g;

/**
 * The sheet's lines into the input's text: a question the input already
 * answers takes the sheet's answer in place of its line, the others go
 * after what it holds. The tags of a line replaced stay, after the
 * sheet's answer: its image or pasted text still goes, named.
 */
export function withReplyLines(
  text: string,
  replies: readonly ReplyLine[],
): string {
  const lines = text ? text.split("\n") : [];
  const after: string[] = [];
  for (const { head, line } of replies) {
    const at = lines.findIndex((l) => l.startsWith(head));
    if (at < 0) {
      after.push(line);
      continue;
    }
    const kept = (lines[at].match(TAGS) ?? []).filter(
      (tag) => !line.includes(tag),
    );
    lines[at] = [line, ...kept].join(" ");
  }
  const before = lines.join("\n").trimEnd();
  return [before, ...after].filter(Boolean).join("\n");
}

/**
 * The input's draft with the sheet's answers joined (the user's ask of
 * 17/12/2026: what he typed went missing). The sheet's images, numbered
 * from 1 in their round, follow the draft's, their tags with them.
 */
export function withSheetAnswers(
  draft: ChatDraft,
  replies: readonly ReplyLine[],
  images: readonly DraftImage[],
): ChatDraft {
  const by = images.length ? lastImageNumber([draft.text], draft.images) : 0;
  const moved = replies.map((r) => ({
    head: r.head,
    line: r.head + shiftImageTags(r.line.slice(r.head.length), by),
  }));
  return {
    ...draft,
    text: withReplyLines(draft.text, moved),
    images: [
      ...draft.images,
      ...images.map((img) => (img.n ? { ...img, n: img.n + by } : img)),
    ],
  };
}

/** A message of the user's after a reply of Claude's: what answered its questions. */
export interface SentReply {
  text: string;
  at?: number;
}

/** A finished reply of Claude's that asks questions: a new round starts there. */
const asks = (item: ChatItem): boolean =>
  item.kind === "text" &&
  !item.streaming &&
  !item.error &&
  replyQuestions(item).length > 0;

/**
 * Each reply's messages from the user that answer its questions, oldest
 * first: those Claude has (neither queued, dropped nor held), until a reply
 * asks again after one of them (`asks`): a later `Q1 : ` answers that new
 * round. Replies with no message nor command between share their round, as
 * in the sheet (`lastReplyRound`). A later message corrects an earlier one
 * (`lastSentAnswer`).
 */
export function sentAfter(
  items: readonly ChatItem[],
): ReadonlyMap<string, readonly SentReply[]> {
  const after = new Map<string, readonly SentReply[]>();
  let msgs: SentReply[] = [];
  // A reply that asks lies after: the next message back starts a new list.
  let cut = false;
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i];
    if (item.kind === "user") {
      if (item.queued || item.dropped || item.held) continue;
      const msg = { text: item.text, at: item.at };
      msgs = cut ? [msg] : [msg, ...msgs];
      cut = false;
    } else if (item.kind === "command") {
      // A command parts rounds as a message does (`lastReplyRound`).
      if (cut) msgs = [];
      cut = false;
    } else if (item.kind === "text") {
      if (msgs.length > 0) after.set(item.id, msgs);
      if (asks(item)) cut = true;
    }
  }
  return after;
}

/** A question as the user's message answered it: its line's words, the pick they start with, when it went. */
export interface SentAnswer {
  said: string;
  pick: string | null;
  at?: number;
}

/** The user's sent answer to `q` in `text`, or null: no line, or an empty one. */
export function sentAnswer(text: string, q: RoundQuestion): SentAnswer | null {
  const line = text
    .split("\n")
    .map((l) => l.trimEnd())
    .find((l) => l.startsWith(headOf(q)));
  const said = line?.slice(headOf(q).length).trim();
  return line && said ? { said, pick: readLine(line, q).pick } : null;
}

/** The last answer to `q` among the messages `sentAfter` gives a reply: a correction wins. */
export function lastSentAnswer(
  msgs: readonly SentReply[],
  q: RoundQuestion,
): SentAnswer | null {
  for (let i = msgs.length - 1; i >= 0; i--) {
    const answer = sentAnswer(msgs[i].text, q);
    if (answer) return { ...answer, at: msgs[i].at };
  }
  return null;
}

/** The heads of `owners` the text still has a line for: a line erased forgets its reply. */
export function liveOwners(
  owners: Readonly<Record<string, string>>,
  text: string,
): Readonly<Record<string, string>> {
  const lines = text.split("\n");
  const kept = Object.entries(owners).filter(([head]) =>
    lines.some((l) => l.startsWith(head)),
  );
  return kept.length === Object.keys(owners).length
    ? owners
    : Object.fromEntries(kept);
}

/** The input holds a command (`!ls`, `/compact`): answers joined would break it. */
export const holdsCommand = (draft: ChatDraft): boolean =>
  /^[!/]/.test(draft.text.trimStart());
