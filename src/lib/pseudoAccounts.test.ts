import { describe, expect, it } from "vitest";
import {
  ANTIGRAVITY_ACCOUNT_ID,
  isAntigravityAccount,
  isLocalModel,
  isPseudoAccount,
  LOCAL_ACCOUNT_ID,
  pseudoAccountKind,
} from "@/lib/pseudoAccounts";

describe("pseudoAccountKind", () => {
  it("knows credits, local and antigravity, never a subscription", () => {
    expect(pseudoAccountKind("api")).toBe("credits");
    expect(pseudoAccountKind(LOCAL_ACCOUNT_ID)).toBe("local");
    expect(pseudoAccountKind(ANTIGRAVITY_ACCOUNT_ID)).toBe("antigravity");
    expect(pseudoAccountKind("main")).toBeNull();
    expect(pseudoAccountKind("1e37cada")).toBeNull();
    expect(pseudoAccountKind(undefined)).toBeNull();
    expect(isPseudoAccount("local")).toBe(true);
    expect(isPseudoAccount("api")).toBe(true);
    expect(isPseudoAccount("antigravity")).toBe(true);
    expect(isPseudoAccount(undefined)).toBe(false);
    expect(isAntigravityAccount("antigravity")).toBe(true);
    expect(isAntigravityAccount("local")).toBe(false);
  });
});

describe("isLocalModel", () => {
  it("knows the local model's id, a context suffix aside", () => {
    expect(isLocalModel("qwen3.8-flash-next-iq3_s")).toBe(true);
    expect(isLocalModel("qwen3.8-flash-next-iq3_s[1m]")).toBe(true);
    expect(isLocalModel("claude-opus-5-5")).toBe(false);
    expect(isLocalModel(null)).toBe(false);
  });
});
