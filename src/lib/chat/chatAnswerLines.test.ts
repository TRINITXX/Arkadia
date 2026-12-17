import { describe, expect, it } from "vitest";
import {
  holdsCommand,
  inputLine,
  liveOwners,
  lastSentAnswer,
  readAnswerLine,
  sentAfter,
  sentAnswer,
  withAnswerLine,
  withReplyLines,
  withSheetAnswers,
} from "@/lib/chat/chatAnswerLines";
import { EMPTY_DRAFT, type DraftImage } from "@/lib/chat/chatDrafts";
import type { ChatItem } from "@/lib/chat/chatState";
import {
  parseQuestionRound,
  roundReplyLines,
} from "@/lib/chat/chatQuestionRound";

const [q1, q2] = parseQuestionRound(
  [
    "❓ Question 1 sur 2.",
    "",
    "Quelle version du mail gardes-tu ?",
    "",
    "a) La 1 b) La 10 c) La 3",
    "",
    "Je pencherais pour b) : la plus claire.",
    "",
    "❓ Question 2 sur 2.",
    "",
    "Je mets le crédit ?",
    "",
    "a) Oui b) Non",
  ].join("\n"),
  "r1",
);

const image = (n: number): DraftImage => ({
  id: `img${n}`,
  url: "",
  mediaType: "image/png",
  data: "",
  n,
});

describe("a pick from Claude's message", () => {
  it("goes on its own line after what the input holds", () => {
    expect(withAnswerLine("Envoie-le ce matin.", q1, "b")).toBe(
      "Envoie-le ce matin.\nQ1 : b) La 10",
    );
    expect(withAnswerLine("", q2, "a")).toBe("Q2 : a) Oui");
  });

  it("takes the place of the question's line, the user's words kept", () => {
    const text = "Envoie-le.\nQ1 : a) La 1, sans la signature\nQ2 : a) Oui";
    expect(withAnswerLine(text, q1, "c")).toBe(
      "Envoie-le.\nQ1 : c) La 3, sans la signature\nQ2 : a) Oui",
    );
  });

  it("picked again leaves the input, the user's words staying", () => {
    expect(withAnswerLine("Envoie-le.\nQ1 : b) La 10", q1, null)).toBe(
      "Envoie-le.",
    );
    expect(withAnswerLine("Q1 : b) La 10, sans la signature", q1, null)).toBe(
      "Q1 : sans la signature",
    );
  });

  it("is read back from the input, never an option that only starts the same", () => {
    expect(readAnswerLine("Q1 : b) La 10", q1)).toEqual({
      pick: "b",
      words: "",
    });
    expect(readAnswerLine("Q1 : a) La 10", q1)).toEqual({
      pick: null,
      words: "a) La 10",
    });
    expect(readAnswerLine("Q1 : a) La 1, court", q1)).toEqual({
      pick: "a",
      words: "court",
    });
    expect(readAnswerLine("Envoie-le.", q1)).toBeNull();
  });

  it("stays read as the user types after it, never doubled by the next pick", () => {
    expect(readAnswerLine("Q1 : a) La 1 (plutôt celle-ci)", q1)).toEqual({
      pick: "a",
      words: "(plutôt celle-ci)",
    });
    expect(withAnswerLine("Q1 : a) La 1. Sans signature", q1, "c")).toBe(
      "Q1 : c) La 3, Sans signature",
    );
  });

  it("belongs to the reply it was picked from, else to the round asked last", () => {
    const [old] = parseQuestionRound(
      "❓ Question 1 sur 1.\n\nOn garde ?\n\na) Oui b) Non",
      "r0",
    );
    const text = withAnswerLine("", q2, "a");
    // Typed by hand: the round asked since the user's last message.
    const typed = { text: "Q1 : a) Oui", owners: {}, live: ["r1"] };
    expect(inputLine(typed, old)).toBeNull();
    // Picked in the old reply: its card, not the live round's.
    const picked = { ...typed, owners: { "Q1 : ": "r0" } };
    expect(inputLine(picked, old)?.pick).toBe("a");
    expect(inputLine({ text, owners: {}, live: ["r1"] }, q2)?.pick).toBe("a");
  });

  it("replaces whole a line another reply's question wrote", () => {
    expect(withAnswerLine("Q1 : a) La 1", q2, "b", false)).toBe(
      "Q1 : a) La 1\nQ2 : b) Non",
    );
    const [old] = parseQuestionRound(
      "❓ Question 1 sur 1.\n\nOn garde ?\n\na) Oui b) Non",
      "r0",
    );
    expect(withAnswerLine("Q1 : a) La 1, court", old, "b", false)).toBe(
      "Q1 : b) Non",
    );
    expect(
      withAnswerLine(
        "Q1 : a) La 1 [Texte collé #2 · 40 mots]",
        old,
        "b",
        false,
      ),
    ).toBe("Q1 : b) Non, [Texte collé #2 · 40 mots]");
  });

  it("forgets the reply of a line erased", () => {
    const owners = { "Q1 : ": "r0", "Q2 : ": "r1" };
    expect(liveOwners(owners, "Q2 : a) Oui")).toEqual({ "Q2 : ": "r1" });
    expect(liveOwners(owners, "Q1 : x\nQ2 : y")).toBe(owners);
  });

  it("names an unnumbered question by its title, its own reco a pick", () => {
    const [q] = parseQuestionRound(
      "❓ **Q** - **Expiration** : combien de temps ?\n\n➡️ Une semaine.",
    );
    const line = withAnswerLine("", q, "reco");
    expect(line).toMatch(/ : OK pour ta reco$/);
    expect(readAnswerLine(line, q)?.pick).toBe("reco");
  });
});

describe("the sheet's send", () => {
  it("puts its answers after the input's words, in place of a line it answers too", () => {
    const lines = roundReplyLines([q1, q2], {
      [q1.key]: { option: "c" },
      [q2.key]: { option: "b" },
    });
    expect(withReplyLines("Envoie-le.\nQ1 : a) La 1", lines)).toBe(
      "Envoie-le.\nQ1 : c) La 3\nQ2 : b) Non",
    );
    expect(withReplyLines("", lines)).toBe("Q1 : c) La 3\nQ2 : b) Non");
  });

  it("keeps the tags of a line it replaces", () => {
    const [line] = roundReplyLines([q1], { [q1.key]: { option: "c" } });
    expect(
      withReplyLines("Q1 : a) La 1 [Image #1] [Texte collé #2 · 40 mots]", [
        line,
      ]),
    ).toBe("Q1 : c) La 3 [Image #1] [Texte collé #2 · 40 mots]");
  });

  it("leaves a command in the input alone", () => {
    expect(holdsCommand({ ...EMPTY_DRAFT, text: "  /compact" })).toBe(true);
    expect(holdsCommand({ ...EMPTY_DRAFT, text: "!ls" })).toBe(true);
    expect(holdsCommand({ ...EMPTY_DRAFT, text: "Envoie-le." })).toBe(false);
  });

  it("numbers its images after the input's", () => {
    const lines = roundReplyLines([q1], {
      [q1.key]: { text: "comme ça [Image #1]", images: [image(1)] },
    });
    const draft = {
      ...EMPTY_DRAFT,
      text: "Vois [Image #1]",
      images: [image(1)],
    };
    const whole = withSheetAnswers(draft, lines, [image(1)]);
    expect(whole.text).toBe("Vois [Image #1]\nQ1 : comme ça [Image #2]");
    expect(whole.images.map((img) => img.n)).toEqual([1, 2]);
  });
});

describe("the answers sent after a reply", () => {
  const text = (id: string, said = ""): ChatItem => ({
    kind: "text",
    id,
    text: said,
    streaming: false,
  });
  const user = (id: string, said: string, more = {}): ChatItem =>
    ({ kind: "user", id, text: said, images: 0, at: 5, ...more }) as ChatItem;
  const asking = "❓ Question 1 sur 1.\n\nOn y va ?\n\na) Oui b) Non";

  it("takes the messages Claude has, until he asks again after one", () => {
    const sent = sentAfter([
      text("r1", asking),
      text("r2"),
      user("u1", "Q1 : a) Oui"),
      text("r3"),
      user("u2", "Q1 : b) Non", { at: 9 }),
      text("r4", asking),
      user("u3", "Q1 : a) Oui", { queued: true }),
    ]);
    expect(sent.get("r1")).toEqual([
      { text: "Q1 : a) Oui", at: 5 },
      { text: "Q1 : b) Non", at: 9 },
    ]);
    expect(sent.get("r2")).toBe(sent.get("r1"));
    expect(sent.get("r3")).toEqual([{ text: "Q1 : b) Non", at: 9 }]);
    expect(sent.has("r4")).toBe(false);
  });

  it("parts rounds at a command, skips what Claude never had", () => {
    const sent = sentAfter([
      text("r1", asking),
      {
        kind: "command",
        id: "c1",
        name: "context",
        args: "",
        absorbed: [],
      },
      text("r2", asking),
      user("u1", "Q1 : b) Non", { dropped: true }),
      user("u2", "Q1 : b) Non", { held: true }),
      user("u3", "Q1 : a) Oui"),
    ]);
    expect(sent.has("r1")).toBe(false);
    expect(sent.get("r2")).toEqual([{ text: "Q1 : a) Oui", at: 5 }]);
  });

  it("keeps a round asked over two replies whole", () => {
    const sent = sentAfter([
      text("r1", asking),
      text("r2", asking),
      user("u1", "Q1 : a) Oui"),
    ]);
    expect(sent.get("r1")).toBe(sent.get("r2"));
  });

  it("reads each question's line: its pick, or words of its own", () => {
    const said = "Envoie-le.\nQ1 : b) La 10, ce matin\r\nQ2 : plutôt 10 €";
    expect(sentAnswer(said, q1)).toEqual({
      said: "b) La 10, ce matin",
      pick: "b",
    });
    expect(sentAnswer(said, q2)).toEqual({ said: "plutôt 10 €", pick: null });
    expect(sentAnswer("Q1 : ", q1)).toBeNull();
    expect(sentAnswer("Envoie-le.", q2)).toBeNull();
  });

  it("lets a correction win, with its time", () => {
    const msgs = [
      { text: "Q1 : a) La 1\nQ2 : a) Oui", at: 5 },
      { text: "Pardon :\nQ1 : c) La 3", at: 9 },
    ];
    expect(lastSentAnswer(msgs, q1)).toEqual({
      said: "c) La 3",
      pick: "c",
      at: 9,
    });
    expect(lastSentAnswer(msgs, q2)?.at).toBe(5);
  });
});
