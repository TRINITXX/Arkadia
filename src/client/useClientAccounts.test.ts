// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ClientLink } from "@/client/clientLink";
import type { Account, AccountsState } from "@/lib/accounts";
import type { RemoteAction } from "@/lib/remoteActions";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

/** What the page asks pc1, in order. */
const invoked: string[] = [];
let accountsState: AccountsState;
vi.mock("@tauri-apps/api/core", () => ({
  invoke: (cmd: string) => {
    invoked.push(cmd);
    return cmd === "accounts_state"
      ? Promise.resolve(accountsState)
      : Promise.reject(new Error("not in this test"));
  },
}));
vi.mock("@tauri-apps/api/event", () => ({
  listen: () => Promise.resolve(() => {}),
}));

const { useClientAccounts } = await import("@/client/useClientAccounts");
const { modelQuota } = await import("@/lib/accountQuota");

const account = (id: string, fablePct: number): Account => ({
  id,
  label: id,
  customLabel: false,
  color: "#60a5fa",
  rotation: true,
  email: null,
  plan: null,
  loggedIn: true,
  usage: {
    models: [{ model: "Fable", pct: fablePct, resetsAt: 1_900_000_000 }],
    updatedAt: 0,
    source: "poll",
  },
  stale: false,
});

let root: Root | null = null;

function mount(act_: (action: RemoteAction) => Promise<object>) {
  const actions: RemoteAction[] = [];
  const said: string[] = [];
  const link = {
    act: (action: RemoteAction) => {
      actions.push(action);
      return act_(action);
    },
  } as unknown as ClientLink;
  const api: { current: ReturnType<typeof useClientAccounts> | null } = {
    current: null,
  };
  function Probe() {
    api.current = useClientAccounts(link, (m) => said.push(m));
    return null;
  }
  root = createRoot(document.createElement("div"));
  act(() => root?.render(createElement(Probe)));
  return { actions, said, api };
}

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  invoked.length = 0;
});

describe("the Mac page's accounts", () => {
  it("reads pc1's accounts and publishes their Fable share for the chats", async () => {
    accountsState = {
      current: "main",
      max: 5,
      accounts: [account("main", 42)],
    };
    const { api } = mount(() => Promise.resolve({}));
    await vi.waitFor(() => expect(api.current?.state).toEqual(accountsState));
    expect(modelQuota("main", "fable")?.pct).toBe(42);
    expect(invoked).toContain("credits_state");
    expect(invoked).toContain("local_model_state");
  });

  it("asks pc1 to choose or rename an account, then reads the state again", async () => {
    accountsState = { current: "main", max: 5, accounts: [account("main", 0)] };
    const { actions, api } = mount(() => Promise.resolve({}));
    await vi.waitFor(() => expect(api.current?.state).not.toBeNull());
    const reads = () => invoked.filter((c) => c === "accounts_state").length;
    const before = reads();
    act(() => api.current?.onSelect("1e37cada"));
    await vi.waitFor(() => expect(reads()).toBe(before + 1));
    act(() => api.current?.onRename("1e37cada", "Pro"));
    act(() => api.current?.onRecolor("1e37cada", "#f87171"));
    await vi.waitFor(() => expect(reads()).toBe(before + 3));
    expect(actions).toEqual([
      { kind: "setAccount", accountId: "1e37cada" },
      { kind: "updateAccount", accountId: "1e37cada", label: "Pro" },
      { kind: "updateAccount", accountId: "1e37cada", color: "#f87171" },
    ]);
    // Never pc1's own commands: the brain runs them.
    expect(invoked).not.toContain("account_set_current");
    expect(invoked).not.toContain("account_update");
  });

  it("says pc1's refusal", async () => {
    accountsState = { current: "main", max: 5, accounts: [] };
    const { said, api } = mount(() => Promise.reject(new Error("hors ligne")));
    await vi.waitFor(() => expect(api.current?.state).not.toBeNull());
    act(() => api.current?.onSelect("main"));
    await vi.waitFor(() => expect(said).toEqual(["hors ligne"]));
  });
});
