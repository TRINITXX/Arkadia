import { describe, expect, it } from "vitest";
import {
  chatHolds,
  heldForModel,
  holdAnswer,
  holdMessage,
  releaseHeld,
  takeHeld,
} from "@/lib/chat/chatHeld";
import type { ChatCommand, ChatEvent } from "@/lib/chat/chatProtocol";
import { EMPTY_CHAT, reduceChat, type ChatState } from "@/lib/chat/chatState";

const PNG = { mediaType: "image/png", data: "iVBORw0KGgo=" };

/** A message sent to a local chat, held by Rust (`runHeld`). */
const hold = (
  state: ChatState,
  key: string,
  text: string,
  images: (typeof PNG)[] = [],
) => holdMessage(state, key, { type: "send", chatId: "c", text, images }, 100);

/** Its server's echo once the model took it. */
const sent = (text: string, images = 0, uuid = text): ChatEvent => ({
  type: "user_sent",
  chatId: "c",
  text,
  images,
  uuid,
});

const users = (s: ChatState) =>
  s.items.flatMap((i) =>
    i.kind === "user"
      ? [{ id: i.id, held: i.held === true, dropped: i.dropped === true }]
      : [],
  );

describe("what Rust holds for the local model (heldForModel)", () => {
  const answer: ChatCommand = {
    type: "answer",
    chatId: "c",
    requestId: "r1",
    result: { behavior: "allow" },
  };
  const elicit: ChatCommand = {
    type: "elicit_answer",
    chatId: "c",
    requestId: "r2",
    result: { action: "accept" },
  };
  const send: ChatCommand = { type: "send", chatId: "c", text: "salut" };

  it("holds a local chat's message and answers, nothing else", () => {
    expect(heldForModel("local", send)).toBe(true);
    expect(heldForModel("local", answer)).toBe(true);
    expect(heldForModel("local", elicit)).toBe(true);
    // Esc and the close go at once; an artifact's reply is never the user's.
    expect(heldForModel("local", { type: "interrupt", chatId: "c" })).toBe(
      false,
    );
    expect(
      heldForModel("local", { type: "artifact_reply", chatId: "c", url: "u" }),
    ).toBe(false);
  });

  it("never holds a subscription's or the API credits' chat", () => {
    for (const account of [undefined, null, "main", "1e37cada", "api"])
      expect(heldForModel(account, send)).toBe(false);
  });
});

describe("a held message given way to its user_sent (takeHeld)", () => {
  it("is matched by its words and its images, never by order", () => {
    let state = hold(EMPTY_CHAT, "1", "corrige", [PNG]);
    state = hold(state, "2", "relis");
    // The same words without the image: another message.
    expect(takeHeld(state, "corrige", 0)).toBe(state);
    expect(users(takeHeld(state, "relis", 0)).map((u) => u.id)).toEqual([
      "held:1",
    ]);
    expect(users(takeHeld(state, "corrige", 1)).map((u) => u.id)).toEqual([
      "held:2",
    ]);
  });

  it("takes the oldest of the same words first", () => {
    let state = hold(EMPTY_CHAT, "1", "oui");
    state = hold(state, "2", "oui");
    state = reduceChat(state, sent("oui", 0, "u1"), 200);
    expect(users(state).map((u) => u.id)).toEqual(["held:2", "sent:u1"]);
  });

  it("leaves it alone for a message it never held (a slash action, an artifact's reply)", () => {
    const state = reduceChat(
      hold(EMPTY_CHAT, "1", "corrige"),
      sent("Fais le", 0, "u1"),
      200,
    );
    expect(users(state)).toEqual([
      { id: "held:1", held: true, dropped: false },
      { id: "sent:u1", held: false, dropped: false },
    ]);
    expect(chatHolds(state)).toBe(true);
  });
});

describe("a held message when the chat ends", () => {
  it("shows « non envoyé », and still gives way if Rust sends it after all", () => {
    let state = reduceChat(
      hold(EMPTY_CHAT, "1", "corrige"),
      { type: "closed", chatId: "c" },
      200,
    );
    expect(users(state)).toEqual([
      { id: "held:1", held: false, dropped: true },
    ]);
    expect(chatHolds(state)).toBe(false);
    // Its server restarted meanwhile: Rust held it all along.
    state = reduceChat(state, sent("corrige", 0, "u1"), 300);
    expect(users(state).map((u) => u.id)).toEqual(["sent:u1"]);
  });

  it("leaves an ended chat ended when the phone sends to it: « Reprendre » stays", () => {
    const ended = reduceChat(
      EMPTY_CHAT,
      { type: "closed", chatId: "c", error: "Le serveur du chat s'est arrêté" },
      100,
    );
    expect(hold(ended, "1", "corrige").closed).toBe(ended.closed);
  });

  it("stays « non envoyé » once refused from the phone, the same words sent again taking their own", () => {
    let state = releaseHeld(hold(EMPTY_CHAT, "1", "oui"), "1", true);
    expect(users(state)).toEqual([
      { id: "refused:1", held: false, dropped: true },
    ]);
    state = hold(state, "2", "oui");
    state = reduceChat(state, sent("oui", 0, "u1"), 300);
    expect(users(state)).toEqual([
      { id: "refused:1", held: false, dropped: true },
      { id: "sent:u1", held: false, dropped: false },
    ]);
    expect(chatHolds(state)).toBe(false);
  });
});

describe("a held answer (holdAnswer)", () => {
  it("counts while held, never below none", () => {
    const state = holdAnswer(EMPTY_CHAT, 1);
    expect(chatHolds(state)).toBe(true);
    expect(chatHolds(holdAnswer(state, -1))).toBe(false);
    expect(holdAnswer(EMPTY_CHAT, -1)).toBe(EMPTY_CHAT);
  });
});
