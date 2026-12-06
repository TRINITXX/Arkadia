import { describe, it, expect, vi } from "vitest";
import { createPassageLookup } from "./useSessionPassage";
import type { ListedSession, SessionPassage } from "@/lib/sessionsIndex";

const passage = (at: number, text = `m${at}`): SessionPassage => ({
  role: "user",
  text,
  at,
  key: "",
});

const session = (passages: SessionPassage[] = []): ListedSession => ({
  id: "a",
  path: "C:\\x\\a.jsonl",
  cwd: "C:\\x",
  title: "t",
  from_prompt: false,
  mtime: 0,
  hit: { id: "a", excerpt: "", count: 1, passages },
});

describe("createPassageLookup", () => {
  it("answers a passage that came with the search without any call", async () => {
    const fetcher = vi.fn();
    const lookup = createPassageLookup(fetcher);
    const known = passage(2, "already here");
    expect(await lookup(session([known]), 2, "q")).toBe(known);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("asks the backend once per session, position and query", async () => {
    const fetcher = vi.fn().mockResolvedValue(passage(7));
    const lookup = createPassageLookup(fetcher);
    const s = session();
    await lookup(s, 7, "q");
    await lookup(s, 7, "q");
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(fetcher).toHaveBeenCalledWith(s.path, 7, "q");
    await lookup(s, 7, "other");
    await lookup(s, 8, "q");
    expect(fetcher).toHaveBeenCalledTimes(3);
  });

  it("does not keep a failure: the next hover retries", async () => {
    const fetcher = vi
      .fn()
      .mockRejectedValueOnce(new Error("boom"))
      .mockResolvedValueOnce(passage(7));
    const lookup = createPassageLookup(fetcher);
    const s = session();
    expect(await lookup(s, 7, "q")).toBeNull();
    expect(await lookup(s, 7, "q")).toEqual(passage(7));
    expect(fetcher).toHaveBeenCalledTimes(2);
  });
});
