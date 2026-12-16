/**
 * Whether Arkadia opens a chat by itself in the project it shows, which has
 * no tab (the caller checks the tabs): only when the user switches to it.
 * Never at launch (Alexis, 16/12/2026: each launch of the Mac app left a new
 * empty chat, and pc1 sometimes did the same), never when the user just
 * closed the project's last tab (same project), never while its tabs are
 * being restored.
 */
export function shouldOpenFirstTab(state: {
  /** The first look at the shown project since the store loaded. */
  atLaunch: boolean;
  /** The shown project differs from the one of the previous look. */
  projectChanged: boolean;
  /** Its last session is being restored. */
  restoring: boolean;
}): boolean {
  return !state.atLaunch && state.projectChanged && !state.restoring;
}
