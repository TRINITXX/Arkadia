import { describe, it, expect, vi } from "vitest";
import {
  isLibraryPhoto,
  resolvePickedPaths,
  type PhotoExporter,
} from "./photoExport";

const REAL = "C:\\Users\\T\\Downloads\\log.txt";

describe("isLibraryPhoto", () => {
  it("tells a library photo from a real path", () => {
    expect(isLibraryPhoto("photos:ABCD-1234/L0/001")).toBe(true);
    expect(isLibraryPhoto(REAL)).toBe(false);
    expect(isLibraryPhoto("/Users/me/photos:x.png")).toBe(false);
  });
});

describe("resolvePickedPaths", () => {
  it("exports library photos only, and keeps the order picked", async () => {
    const exportPhoto = vi.fn<PhotoExporter>(async (_cmd, { path }) =>
      path === "photos:A" ? "/tmp/a.jpg" : "/tmp/b.jpg",
    );
    const out = await resolvePickedPaths(
      ["photos:A", "/Users/me/doc.pdf", "photos:B"],
      exportPhoto,
    );
    expect(out).toEqual({
      paths: ["/tmp/a.jpg", "/Users/me/doc.pdf", "/tmp/b.jpg"],
      errors: [],
    });
    expect(exportPhoto).toHaveBeenCalledTimes(2);
  });

  it("brings the photos down one after the other", async () => {
    const started: string[] = [];
    const pending: Array<() => void> = [];
    const exportPhoto: PhotoExporter = (_cmd, { path }) => {
      started.push(path);
      return new Promise((resolve) => {
        pending.push(() => resolve(`/tmp/${path.slice(-1)}.jpg`));
      });
    };
    const out = resolvePickedPaths(["photos:A", "photos:B"], exportPhoto);
    await Promise.resolve();
    expect(started).toEqual(["photos:A"]);
    pending.shift()?.();
    await vi.waitFor(() => expect(started).toEqual(["photos:A", "photos:B"]));
    pending.shift()?.();
    expect((await out).paths).toEqual(["/tmp/A.jpg", "/tmp/B.jpg"]);
  });

  it("never calls the backend when nothing is a library photo", async () => {
    const exportPhoto = vi.fn<PhotoExporter>();
    const out = await resolvePickedPaths([REAL], exportPhoto);
    expect(out.paths).toEqual([REAL]);
    expect(exportPhoto).not.toHaveBeenCalled();
  });

  it("leaves a failed photo out, keeps the others and tells why once", async () => {
    const exportPhoto: PhotoExporter = async (_cmd, { path }) => {
      if (path === "photos:A") return "/tmp/a.jpg";
      throw "La photo n'a pas pu venir d'iCloud.";
    };
    const out = await resolvePickedPaths(
      ["photos:A", "photos:B", REAL, "photos:C"],
      exportPhoto,
    );
    expect(out.paths).toEqual(["/tmp/a.jpg", REAL]);
    expect(out.errors).toEqual(["La photo n'a pas pu venir d'iCloud."]);
  });

  it("answers no path at all when every photo fails", async () => {
    const exportPhoto: PhotoExporter = async () => {
      throw new Error("Accès aux photos refusé : non autorisé");
    };
    const out = await resolvePickedPaths(["photos:A"], exportPhoto);
    expect(out.paths).toEqual([]);
    expect(out.errors).toEqual(["Accès aux photos refusé : non autorisé"]);
  });
});
