import { describe, expect, it } from "vitest";
import {
  holdsCommand,
  inputLine,
  liveOwners,
  readAnswerLine,
  withAnswerLine,
  withReplyLines,
  withSheetAnswers,
} from "@/lib/chat/chatAnswerLines";
import { EMPTY_DRAFT, type DraftImage } from "@/lib/chat/chatDrafts";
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
