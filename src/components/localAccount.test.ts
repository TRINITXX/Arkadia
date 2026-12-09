// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import { AccountChip } from "@/components/AccountChip";
import { ChatLimitBanner } from "@/components/chat/chat-limit-banner";
import { ChatLocalLine } from "@/components/chat/chat-local-line";
import { ChatStatusBar } from "@/components/chat/chat-status-bar";
import { setLimitNotice } from "@/lib/chat/chatLimitNotice";
import { EMPTY_CHAT } from "@/lib/chat/chatState";
import { NO_CREDITS, publishCredits } from "@/lib/credits";
import {
  LOCAL_BOOT_LINE,
  LOCAL_SLOW_NOTICE,
  publishLocalModel,
} from "@/lib/localModel";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
function render(element: React.ReactElement): HTMLElement {
  const host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => root?.render(element));
  return host;
}

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  document.body.innerHTML = "";
  publishLocalModel(null);
});

const LIMITS = {
  fiveHour: { utilization: 0.4, resetsAt: Date.now() / 1000 + 3600 },
};

describe("ChatStatusBar on the local model", () => {
  it("shows the Qwen badge where the quota rings were", () => {
    const host = render(
      createElement(ChatStatusBar, {
        state: { ...EMPTY_CHAT, limits: LIMITS },
        accountId: "local",
      }),
    );
    const badge = host.querySelector(".chat-local-badge");
    expect(badge?.querySelector("img")).not.toBeNull();
    expect(badge?.textContent).toBe("Flash-Next");
    expect(host.textContent).not.toContain("Session");
  });

  it("keeps the rings on a subscription", () => {
    const host = render(
      createElement(ChatStatusBar, {
        state: { ...EMPTY_CHAT, limits: LIMITS },
        accountId: "main",
      }),
    );
    expect(host.querySelector(".chat-local-badge")).toBeNull();
    expect(host.textContent).toContain("Session");
  });
});

describe("AccountChip with new tabs on the local model", () => {
  const state = {
    current: "local",
    max: 5,
    accounts: [
      {
        id: "main",
        label: "1 Perso",
        customLabel: true,
        color: "#a78bfa",
        rotation: true,
        email: null,
        plan: null,
        loggedIn: true,
        usage: null,
        stale: false,
      },
    ],
    local: { id: "local", label: "Local (Flash-Next)", color: "#a3e635" },
  };

  it("stays, named after it, and lists it with its state", () => {
    publishLocalModel({ state: "ready", startedAt: 1, message: null });
    const host = render(
      createElement(AccountChip, { state, onSelect: () => {} }),
    );
    const button = host.querySelector("button");
    expect(button?.textContent).toContain("Local (Flash-Next)");
    act(() => button?.click());
    const rows = [...document.body.querySelectorAll(".fixed button")];
    expect(rows.map((r) => r.textContent)).toEqual([
      expect.stringContaining("1 Perso"),
      "Local (Flash-Next)prêt",
    ]);
    expect(
      rows[1]?.querySelector('img[alt="Local (Flash-Next)"]'),
    ).not.toBeNull();
  });
});

describe("ChatLocalLine above a local chat's input", () => {
  it("says the model's start only in a chat whose message waits on it", () => {
    publishLocalModel({
      state: "starting",
      startedAt: Date.now() - 15_000,
      message: null,
    });
    const host = render(createElement(ChatLocalLine, { holding: false }));
    expect(host.textContent).toBe("");
    act(() => root?.render(createElement(ChatLocalLine, { holding: true })));
    expect(host.querySelector(".chat-live .what")?.textContent).toBe(
      LOCAL_BOOT_LINE,
    );
    expect(host.querySelector(".chat-live .figures")).not.toBeNull();
  });

  it("keeps the slow note in every local chat, waiting or not", () => {
    publishLocalModel({ state: "slow", startedAt: 1, message: null });
    const host = render(createElement(ChatLocalLine, { holding: false }));
    expect(host.querySelector(".chat-local-note")?.textContent).toContain(
      LOCAL_SLOW_NOTICE,
    );
  });
});

describe("ChatLimitBanner at the limit, no account free", () => {
  const TEXT = "Limite atteinte sur 1 Perso · aucun autre compte libre";

  afterEach(() => {
    setLimitNotice("banner", null);
    publishCredits(NO_CREDITS);
  });

  it("offers « Continuer avec Flash-Next » while the local mode can run, moving on a click", () => {
    publishCredits({ ...NO_CREDITS, keyPresent: true });
    let clicks = 0;
    setLimitNotice("banner", {
      text: TEXT,
      onLocal: () => {
        clicks++;
        return Promise.resolve(false);
      },
    });
    const host = render(createElement(ChatLimitBanner, { chatId: "banner" }));
    const button = host.querySelector<HTMLButtonElement>(".chat-local-go");
    expect(button?.querySelector(".tag")?.textContent).toBe("LOCAL");
    expect(button?.textContent).toBe("LOCALContinuer avec Flash-Next");
    expect(host.textContent).not.toContain("crédits");
    // Never on its own: only the click moves it.
    expect(clicks).toBe(0);
    act(() => button?.click());
    expect(clicks).toBe(1);
  });

  it("keeps « Continuer sur les crédits » when the local mode can't run", () => {
    publishCredits({ ...NO_CREDITS, keyPresent: true });
    setLimitNotice("banner", {
      text: TEXT,
      onCredits: () => Promise.resolve(false),
    });
    const host = render(createElement(ChatLimitBanner, { chatId: "banner" }));
    expect(host.querySelector(".chat-local-go")).toBeNull();
    expect(host.querySelector(".chat-btn.primary")?.textContent).toBe(
      "Continuer sur les crédits",
    );
  });
});
