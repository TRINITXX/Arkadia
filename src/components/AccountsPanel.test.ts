// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Account, AccountsState } from "@/lib/accounts";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("@tauri-apps/api/core", () => ({
  invoke: () => Promise.reject(new Error("outside the app")),
}));

const { AccountsPanel } = await import("@/components/AccountsPanel");
const { NO_CREDITS, publishCredits } = await import("@/lib/credits");
// Signed out of the Console: the credits' card offers its sign-in.
publishCredits({ ...NO_CREDITS, keyPresent: true, console: "disconnected" });

const account = (id: string): Account => ({
  id,
  label: id,
  customLabel: false,
  color: "#60a5fa",
  rotation: true,
  email: null,
  plan: null,
  loggedIn: true,
  usage: null,
  stale: false,
});

const STATE: AccountsState = {
  current: "main",
  max: 5,
  accounts: [account("main"), account("1e37cada")],
};

let root: Root | null = null;
let host: HTMLDivElement | null = null;

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
});

/** The panel opened, then the second account's menu: the page's text. */
function menuText(desktop: boolean): string {
  const handlers = desktop
    ? {
        onAdd: () => {},
        onLogin: () => {},
        onRotation: () => {},
        onRemove: () => {},
      }
    : {};
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  act(() =>
    root?.render(
      createElement(AccountsPanel, {
        state: STATE,
        onSelect: () => {},
        onRename: () => {},
        onRecolor: () => {},
        openPanesByAccount: {},
        ...handlers,
      }),
    ),
  );
  act(() => host?.querySelector("button")?.click());
  const row = [...document.querySelectorAll('[role="button"]')].find((el) =>
    el.textContent?.includes("1e37cada"),
  );
  act(() => {
    row?.dispatchEvent(
      new MouseEvent("contextmenu", { bubbles: true, clientX: 5, clientY: 5 }),
    );
  });
  return document.body.textContent ?? "";
}

/** The account menu's « Se reconnecter », not the Console's button. */
const hasLoginEntry = () =>
  [...document.querySelectorAll("button")].some(
    (b) => b.textContent === "Se reconnecter",
  );

describe("the « Comptes » menu", () => {
  it("offers everything on the desktop", () => {
    const text = menuText(true);
    expect(document.querySelector('[aria-label="Ajouter un compte"]')).not.toBe(
      null,
    );
    expect(hasLoginEntry()).toBe(true);
    for (const entry of [
      "Renommer",
      "Rotation automatique",
      "Retirer ce compte",
      "Se reconnecter à la Console",
    ]) {
      expect(text).toContain(entry);
    }
  });

  it("keeps adding, login, rotation and removal off the Mac page", () => {
    const text = menuText(false);
    expect(document.querySelector('[aria-label="Ajouter un compte"]')).toBe(
      null,
    );
    expect(text).toContain("Renommer");
    expect(text).toContain("Console déconnectée · connexion depuis le PC");
    expect(hasLoginEntry()).toBe(false);
    for (const entry of [
      "Se reconnecter",
      "Rotation automatique",
      "Retirer ce compte",
      "Se reconnecter à la Console",
    ]) {
      expect(text).not.toContain(entry);
    }
  });
});
