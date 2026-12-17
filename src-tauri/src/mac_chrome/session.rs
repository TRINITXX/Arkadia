//! A session of this Mac about to use Claude in Chrome (lot 9 of
//! `docs/portage-mac.md`, decisions 5 and 6): its account's profile of
//! Claude's Chrome is started in the background on demand and the session
//! waits for its extension; an account without a profile gets one, opened
//! on the extension's page for its sign-in. Asked by `chrome_view_prepare`
//! (a terminal's hook, a chat's server, through `chrome-inbox`), which
//! answers with the profile's browser: the pane's Chrome tab is marked with
//! it and shows it live. Before answering, the account is paired with that
//! browser (`chrome_pairing::pair_own_account`), only when the profile's
//! browser id is known: a session of the Mac takes the Mac's Chrome, never
//! pc1's (16/12/2026). A profile with no id yet (extension not signed in)
//! writes no pairing; the next request pairs.

use std::time::{Duration, Instant};

use super::{log, profiles, stuck, view};

/// How long a profile just started has for its extension to run.
const EXTENSION_WAIT: Duration = Duration::from_secs(15);
const EXTENSION_POLL: Duration = Duration::from_millis(500);

/// What a session of the Mac is told.
#[derive(Debug, Default, PartialEq)]
pub(crate) struct Ready {
    /// The account's browser in Claude's Chrome, once its profile is signed
    /// in there.
    pub device_id: Option<String>,
    /// Its profile was not running: its extension is only starting.
    pub profile_started: bool,
}

/// What to do for an account, given the profiles of Claude's Chrome.
#[derive(Debug, PartialEq)]
enum Plan {
    /// Its signed-in profile `dir`, browser `device` when known.
    Start { dir: String, device: Option<String> },
    /// No profile of it, every profile read: one is made.
    SetUp,
    /// A profile unread may be its own: nothing made, nothing started.
    Nothing,
}

fn plan(account_uuid: &str, profiles: Vec<profiles::ProfileView>) -> Plan {
    let mut unread = false;
    for p in profiles {
        unread |= p.unread;
        if p.account_uuid.as_deref() == Some(account_uuid) {
            return Plan::Start {
                dir: p.dir,
                device: p.device_id,
            };
        }
    }
    if unread {
        Plan::Nothing
    } else {
        Plan::SetUp
    }
}

/// The Claude account of Arkadia account `account`, from its `.claude.json`.
fn account_uuid(account: &str) -> Option<String> {
    let json = crate::claude_config::read(&crate::accounts::claude_json_of(account)?)?;
    let uuid = json
        .get("oauthAccount")?
        .get("accountUuid")?
        .as_str()?
        .trim()
        .to_lowercase();
    profiles::is_uuid(&uuid).then_some(uuid)
}

/// Its profile's name for a new one: as pc1 names it, else the email.
fn profile_name(email: &str) -> String {
    crate::chrome_profile::paired_name_for_email(email).unwrap_or_else(|| email.to_owned())
}

/// Account `account`'s profile of Claude's Chrome, made ready for one of its
/// sessions (pane `user`). `on_start` runs before a profile is started (the
/// waiting hook then waits longer). Never fails: what goes wrong is logged,
/// and the session goes on without a browser named, but for a Chrome stuck
/// mid-restart (`stuck`): its browser is named, so that the pane's tab
/// shows why it does not load.
pub(crate) async fn prepare(account: &str, user: &str, on_start: impl FnOnce()) -> Ready {
    let Some(uuid) = account_uuid(account) else {
        log(&format!("{account}: no Claude account read"));
        return Ready::default();
    };
    let Ok(ud) = profiles::user_data_dir() else {
        return Ready::default();
    };
    // A child per profile reads its store: off the async runtime.
    let read = {
        let ud = ud.clone();
        tauri::async_runtime::spawn_blocking(move || profiles::profiles(&ud)).await
    };
    let Ok(list) = read else {
        return Ready::default();
    };
    match plan(&uuid, list) {
        Plan::Start { dir, device } => {
            // The Mac's sessions take the Mac's Chrome (16/12/2026): the
            // account is paired with its profile's browser before the
            // session's first Chrome call, when that browser's id is known
            // (`device`): else nothing is written, and the next request
            // pairs.
            if let (Some(device), Some(file)) =
                (device.clone(), crate::accounts::claude_json_of(account))
            {
                let _ = tauri::async_runtime::spawn_blocking(move || {
                    crate::chrome_pairing::pair_own_account(&file, &device)
                })
                .await;
            }
            if let Some(device) = &device {
                if view::loaded(device).await {
                    stuck::note_use(user);
                    return Ready {
                        device_id: Some(device.clone()),
                        profile_started: false,
                    };
                }
            }
            on_start();
            let launched = {
                let (ud, dir, user) = (ud.clone(), dir.clone(), user.to_owned());
                tauri::async_runtime::spawn_blocking(move || {
                    profiles::launch(&ud, &dir, None, &user)
                })
                .await
            };
            match launched {
                Ok(Ok(())) => {
                    stuck::note_use(user);
                    log(&format!("{dir}: started for a session of {account}"));
                }
                Ok(Err(e)) if e == stuck::BLOCKED => {
                    log(&format!("{dir}: not started, Chrome blocked"));
                    return Ready {
                        device_id: device,
                        profile_started: false,
                    };
                }
                Ok(Err(e)) => {
                    log(&format!("{dir}: not started: {e}"));
                    return Ready::default();
                }
                Err(e) => {
                    log(&format!("{dir}: not started: {e}"));
                    return Ready::default();
                }
            }
            if let Some(device) = &device {
                let deadline = Instant::now() + EXTENSION_WAIT;
                while !view::loaded(device).await && Instant::now() < deadline {
                    tokio::time::sleep(EXTENSION_POLL).await;
                }
            }
            Ready {
                device_id: device,
                profile_started: true,
            }
        }
        Plan::SetUp => {
            let Some(email) = crate::accounts::account_email(account) else {
                return Ready::default();
            };
            let name = profile_name(&email);
            let user = user.to_owned();
            let made =
                tauri::async_runtime::spawn_blocking(move || profiles::setup(&email, &name, &user))
                    .await;
            match made {
                Ok(Ok(made)) => log(&format!(
                    "{}: set up for {account} (created {}, sign-in window {})",
                    made.dir, made.created, made.opened
                )),
                Ok(Err(e)) => log(&format!("{account}: no profile set up: {e}")),
                Err(e) => log(&format!("{account}: no profile set up: {e}")),
            }
            Ready::default()
        }
        Plan::Nothing => {
            log(&format!("{account}: a profile unread, nothing started"));
            Ready::default()
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use profiles::ProfileView;

    const ACCOUNT: &str = "0e66a1b2-3c4d-4e5f-8a9b-0c1d2e3f4a5b";
    const OTHER: &str = "6df14d86-3c4d-4e5f-8a9b-0c1d2e3f4a5b";
    const DEVICE: &str = "f583e94f-1111-4222-8333-944455556666";

    fn profile(
        dir: &str,
        account: Option<&str>,
        device: Option<&str>,
        unread: bool,
    ) -> ProfileView {
        ProfileView {
            dir: dir.into(),
            account_uuid: account.map(Into::into),
            device_id: device.map(Into::into),
            unread,
        }
    }

    #[test]
    fn starts_the_account_s_profile_and_makes_one_only_when_all_are_read() {
        assert_eq!(
            plan(
                ACCOUNT,
                vec![
                    profile("Profile 1", Some(OTHER), Some(DEVICE), false),
                    profile("Profile 2", None, None, true),
                    profile("Profile 3", Some(ACCOUNT), Some(DEVICE), false),
                ]
            ),
            Plan::Start {
                dir: "Profile 3".into(),
                device: Some(DEVICE.into())
            }
        );
        // Signed in, its browser id not yet written: started all the same.
        assert_eq!(
            plan(
                ACCOUNT,
                vec![profile("Profile 2", Some(ACCOUNT), None, false)]
            ),
            Plan::Start {
                dir: "Profile 2".into(),
                device: None
            }
        );
        assert_eq!(
            plan(
                ACCOUNT,
                vec![
                    profile("Profile 1", Some(OTHER), Some(DEVICE), false),
                    profile("Profile 2", None, None, false),
                ]
            ),
            Plan::SetUp
        );
        assert_eq!(plan(ACCOUNT, vec![]), Plan::SetUp);
        // Alexis's own profile unread may hold the account: none made.
        assert_eq!(
            plan(ACCOUNT, vec![profile("Profile 1", None, None, true)]),
            Plan::Nothing
        );
    }
}
