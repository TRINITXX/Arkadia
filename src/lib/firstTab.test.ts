import { describe, expect, it } from "vitest";

import { shouldOpenFirstTab } from "./firstTab";

const empty = { projectChanged: true, restoring: false };

describe("shouldOpenFirstTab", () => {
  it("opens nothing at launch, even in an empty project", () => {
    expect(shouldOpenFirstTab({ ...empty, atLaunch: true })).toBe(false);
  });

  it("opens a chat when the user switches to an empty project", () => {
    expect(shouldOpenFirstTab({ ...empty, atLaunch: false })).toBe(true);
  });

  it("opens nothing after the project's last tab was closed", () => {
    expect(
      shouldOpenFirstTab({ ...empty, atLaunch: false, projectChanged: false }),
    ).toBe(false);
  });

  it("opens nothing while the project's tabs are restored", () => {
    expect(
      shouldOpenFirstTab({ ...empty, atLaunch: false, restoring: true }),
    ).toBe(false);
  });
});
