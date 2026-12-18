import { isMacOS } from "@/lib/platform";

/**
 * Photos of the Mac's library (Photos app) reach the picker as `photos:` plus
 * their PhotoKit identifier: no file exists yet, and the path means nothing to a
 * shell, a chat draft or the other machine. Before a picked path goes anywhere,
 * `photo_export` (`src-tauri/src/mac_photos.rs`) brings the photo down from
 * iCloud if need be and answers a real file's path. Windows never lists such an
 * entry.
 */
export const LIBRARY_PHOTO_PREFIX = "photos:";

/**
 * Whether this page's « Photos » tab is the Mac's own library: the Mac's
 * desktop app. Not the thin client (`client.html`), which runs on the Mac too
 * but lists pc1's folders (`leavePhotoLibrary`).
 */
let photoLibraryPage = isMacOS;

export function hasPhotoLibrary(): boolean {
  return photoLibraryPage;
}

/** Called by the thin client before it renders (`src/client/install.ts`). */
export function leavePhotoLibrary(): void {
  photoLibraryPage = false;
}

/** True for a library photo's path, which is no file's. */
export function isLibraryPhoto(path: string): boolean {
  return path.startsWith(LIBRARY_PHOTO_PREFIX);
}

/** What `photo_export` is called through: the Tauri `invoke`, or a stand-in. */
export type PhotoExporter = (
  cmd: "photo_export",
  args: { path: string },
) => Promise<string>;

export interface ResolvedPaths {
  /** The picked paths that are real files now, in the order picked. */
  paths: string[];
  /** What went wrong for the others, one line each, same text told once. */
  errors: string[];
}

/**
 * `picked` with every library photo turned into a real file, the rest
 * untouched. The photos come down one after the other, as the uploads to the
 * other machine: a dozen iCloud downloads at once would only slow each other.
 * A photo that failed is left out, its reason in `errors`: the others still go.
 */
export async function resolvePickedPaths(
  picked: readonly string[],
  exportPhoto: PhotoExporter,
): Promise<ResolvedPaths> {
  const paths: string[] = [];
  const errors: string[] = [];
  for (const path of picked) {
    if (!isLibraryPhoto(path)) {
      paths.push(path);
      continue;
    }
    try {
      paths.push(await exportPhoto("photo_export", { path }));
    } catch (e) {
      // Tauri rejects with the backend's French sentence as a plain string.
      const text = e instanceof Error ? e.message : String(e);
      if (!errors.includes(text)) errors.push(text);
    }
  }
  return { paths, errors };
}
