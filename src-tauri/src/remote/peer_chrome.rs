//! Claude's Chrome of the Mac, kept for pc1 by the unified app over its peer
//! link (lot 9 of `docs/portage-mac.md`): the port of the thin client's
//! `watchMacChrome` (`src/client/macChrome.ts`), same steps and timings.
//!
//! - While Alexis is in front of the Mac (`mac_presence`): the signed-in
//!   profiles are loaded, windowless (`profiles::start_signed_in`), read
//!   every `PROFILES_POLL` and told to pc1 when the list changed (always the
//!   first after an arrival, and per socket: a new socket runs a new watch),
//!   never a read with a profile unread. Chrome stopped (Cmd+Q, a crash)
//!   with a profile signed in: started again.
//! - The report is the thin client's own call, `chrome_mac_report`, sent as
//!   a client `invoke` that pc1 runs as the `peer` webview. Its ids are the
//!   watch's own (`owns`), apart from the page's calls (`PeerLink`).
//! - pc1 asks for an account's profile (`chrome_pairing::LINK_SETUP_EVENT`,
//!   only while the thin client is not there to do it): made or opened on
//!   the extension's page (`profiles::setup`), then read every `SETUP_POLL`
//!   for `SETUP_WATCH` until it signs in, then loaded and told to pc1.

#![cfg_attr(not(target_os = "macos"), allow(dead_code))]

use std::sync::Arc;
use std::time::{Duration, Instant};

use axum::extract::ws::Message;
use serde::Serialize;
use serde_json::Value;
use tokio::sync::{mpsc, watch};

use super::peer_client::Host;
use super::peer_link::Answer;

/// A profile of Claude's Chrome of the Mac, as `mac_chrome::profiles` reads
/// it (macOS only); declared here so pc1 builds and tests the watch too.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProfileView {
    pub dir: String,
    pub account_uuid: Option<String>,
    pub device_id: Option<String>,
    /// Its store did not read and nothing is known of it: both ids null,
    /// which says nothing (the page drops such a report).
    pub unread: bool,
}

/// Whether Claude's Chrome of the Mac runs, and its profiles' ids
/// (`mac_chrome::profiles::read_state`).
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProfilesView {
    pub running: bool,
    pub profiles: Vec<ProfileView>,
}

/// How often the profiles are read while Alexis is in front of the Mac.
pub const PROFILES_POLL: Duration = Duration::from_secs(60);
/// How often a profile being set up is read, and for how long.
pub const SETUP_POLL: Duration = Duration::from_secs(10);
pub const SETUP_WATCH: Duration = Duration::from_secs(10 * 60);
/// How long a report waits for pc1's answer (`peer_link::CALL_TIMEOUT`).
const REPORT_WAIT: Duration = Duration::from_secs(10);
/// The watch's call ids start here: the page's (`PeerLink`) count from 1.
pub const FIRST_ID: u64 = 1 << 48;
/// Profiles being set up at once, at most.
const MAX_SETUPS: usize = 16;
/// The command pc1 takes the report with (`chrome_pairing`).
const REPORT_CMD: &str = "chrome_mac_report";

/// Whether pc1's answer `id` is the watch's (a report's).
pub fn owns(id: u64) -> bool {
    id >= FIRST_ID
}

fn log(msg: &str) {
    crate::popup::log_line(&format!("[peer chrome] {msg}"));
}

/// A signed-in profile, as `chrome_mac_report` takes it.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Reported {
    account_uuid: String,
    device_id: String,
}

/// Whether a read may be told to pc1: no profile unread. One unread could
/// be a signed-in profile left out, and pc1 would unready its account.
fn read_whole(state: &ProfilesView) -> bool {
    !state.profiles.iter().any(|p| p.unread)
}

/// The profiles with both ids, in a stable order: what pc1 is told.
fn signed_in(profiles: &[ProfileView]) -> Vec<Reported> {
    let mut list: Vec<Reported> = profiles
        .iter()
        .filter_map(|p| {
            Some(Reported {
                account_uuid: p.account_uuid.clone()?,
                device_id: p.device_id.clone()?,
            })
        })
        .collect();
    list.sort_by(|a, b| (&a.account_uuid, &a.device_id).cmp(&(&b.account_uuid, &b.device_id)));
    list
}

/// Claude's Chrome stopped while a profile of it is signed in.
fn must_restart(state: &ProfilesView) -> bool {
    !state.running && !signed_in(&state.profiles).is_empty()
}

/// Whether pc1 applied a report whole: only `{ complete: false }` says no;
/// an error (pc1 unreachable, refused) has it told again.
fn report_complete(answer: &Answer) -> bool {
    match answer {
        Ok(v) => v.get("complete") != Some(&Value::Bool(false)),
        Err(_) => false,
    }
}

/// pc1's setup payload, `{ email, name }`: the name defaults to the email.
/// `profiles::setup` checks both again.
fn parse_setup(payload: &str) -> Option<(String, String)> {
    let v: Value = serde_json::from_str(payload).ok()?;
    let email = v.get("email")?.as_str().filter(|e| !e.is_empty())?;
    let name = v
        .get("name")
        .and_then(Value::as_str)
        .filter(|n| !n.is_empty())
        .unwrap_or(email);
    Some((email.to_owned(), name.to_owned()))
}

/// A profile being set up, watched until it signs in.
struct Setup {
    email: String,
    dir: String,
    until: Instant,
}

struct Watch<H: Host> {
    host: Arc<H>,
    out: mpsc::Sender<Message>,
    replies: mpsc::Receiver<(u64, Answer)>,
    /// The list pc1 last took; None: tell it the next one whatever it is.
    last_sent: Option<Vec<Reported>>,
    next_id: u64,
    setups: Vec<Setup>,
}

impl<H: Host> Watch<H> {
    async fn read(&self) -> Option<ProfilesView> {
        let host = self.host.clone();
        tokio::task::spawn_blocking(move || host.chrome_profiles())
            .await
            .ok()
            .flatten()
    }

    async fn start(&self) {
        let host = self.host.clone();
        let _ = tokio::task::spawn_blocking(move || host.chrome_start()).await;
    }

    /// Tells pc1 `state` when it is whole and changed, and waits for its
    /// answer: one report at a time.
    async fn report(&mut self, state: &ProfilesView) {
        if !read_whole(state) {
            return;
        }
        let next = signed_in(&state.profiles);
        if self.last_sent.as_ref() == Some(&next) {
            return;
        }
        let id = self.next_id;
        self.next_id += 1;
        let call = serde_json::json!({
            "t": "invoke",
            "id": id,
            "cmd": REPORT_CMD,
            "args": { "profiles": next },
        });
        if self
            .out
            .send(Message::Text(call.to_string().into()))
            .await
            .is_err()
        {
            self.last_sent = None;
            return;
        }
        let replies = &mut self.replies;
        let answer = tokio::time::timeout(REPORT_WAIT, async {
            while let Some((got, answer)) = replies.recv().await {
                if got == id {
                    return Some(answer);
                }
            }
            None
        })
        .await;
        self.last_sent = match answer {
            Ok(Some(answer)) if report_complete(&answer) => Some(next),
            Ok(Some(Err(e))) => {
                log(&format!("report refused by pc1: {e}"));
                None
            }
            // Applied in part, or no answer: told again at the next read.
            _ => None,
        };
    }

    async fn tick(&mut self) {
        let mut state = self.read().await;
        if state.as_ref().is_some_and(must_restart) {
            self.start().await;
            state = self.read().await;
        }
        if let Some(state) = state {
            self.report(&state).await;
        }
    }

    /// Alexis is in front of the Mac: profiles loaded, then read and told.
    async fn arrive(&mut self) {
        self.last_sent = None;
        self.start().await;
        self.tick().await;
    }

    async fn set_up(&mut self, payload: &str) {
        let Some((email, name)) = parse_setup(payload) else {
            return;
        };
        let known = self.setups.iter().any(|s| s.email == email);
        if !known && self.setups.len() >= MAX_SETUPS {
            return;
        }
        let host = self.host.clone();
        let asked = email.clone();
        let made = tokio::task::spawn_blocking(move || host.chrome_setup(&asked, &name)).await;
        let Ok(Some(dir)) = made else {
            return;
        };
        self.setups.retain(|s| s.email != email);
        self.setups.push(Setup {
            email,
            dir,
            until: Instant::now() + SETUP_WATCH,
        });
        self.check_setups().await;
    }

    /// The profiles being set up that signed in: loaded and told.
    async fn check_setups(&mut self) {
        let now = Instant::now();
        self.setups.retain(|s| s.until > now);
        if self.setups.is_empty() {
            return;
        }
        let Some(state) = self.read().await else {
            return;
        };
        let signed = |dir: &str| {
            state
                .profiles
                .iter()
                .any(|p| p.dir == dir && p.account_uuid.is_some() && p.device_id.is_some())
        };
        // Another profile unread: no report yet, read again later.
        if !self.setups.iter().any(|s| signed(&s.dir)) || !read_whole(&state) {
            return;
        }
        self.setups.retain(|s| !signed(&s.dir));
        self.start().await;
        self.report(&state).await;
    }
}

/// One socket's watch, until the socket ends (the session aborts it).
/// `out`: the link's outbox; `setups`: pc1's setup payloads; `replies`:
/// pc1's answers to the watch's own ids (`owns`).
pub(super) async fn run<H: Host>(
    host: Arc<H>,
    out: mpsc::Sender<Message>,
    mut presence: watch::Receiver<bool>,
    mut setups: mpsc::Receiver<String>,
    replies: mpsc::Receiver<(u64, Answer)>,
) {
    let mut w = Watch {
        host,
        out,
        replies,
        last_sent: None,
        next_id: FIRST_ID,
        setups: Vec::new(),
    };
    let mut present = false;
    presence.mark_changed();
    let mut poll = tokio::time::interval(PROFILES_POLL);
    let mut setup_poll = tokio::time::interval(SETUP_POLL);
    loop {
        tokio::select! {
            changed = presence.changed() => {
                if changed.is_err() {
                    return;
                }
                let now = *presence.borrow_and_update();
                if now == present {
                    continue;
                }
                present = now;
                if present {
                    w.arrive().await;
                    poll.reset();
                }
            }
            _ = poll.tick(), if present => w.tick().await,
            _ = setup_poll.tick(), if !w.setups.is_empty() => w.check_setups().await,
            payload = setups.recv() => match payload {
                Some(payload) => {
                    w.set_up(&payload).await;
                    setup_poll.reset();
                }
                None => return,
            },
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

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
    fn tells_pc1_the_signed_in_profiles_of_a_whole_read() {
        let state = ProfilesView {
            running: true,
            profiles: vec![
                profile("Profile 2", Some(OTHER), Some(DEVICE), false),
                profile("Profile 1", Some(ACCOUNT), Some(DEVICE), false),
                // Signed in without a browser id yet, or not signed in.
                profile("Profile 3", Some(ACCOUNT), None, false),
                profile("Profile 4", None, Some(DEVICE), false),
            ],
        };
        assert!(read_whole(&state));
        let told = signed_in(&state.profiles);
        assert_eq!(
            serde_json::to_value(&told).unwrap(),
            serde_json::json!([
                {"accountUuid": ACCOUNT, "deviceId": DEVICE},
                {"accountUuid": OTHER, "deviceId": DEVICE},
            ])
        );
        assert!(!must_restart(&state));
        let stopped = ProfilesView {
            running: false,
            profiles: vec![profile("Profile 1", Some(ACCOUNT), Some(DEVICE), true)],
        };
        assert!(!read_whole(&stopped));
        assert!(must_restart(&stopped));
        let empty = ProfilesView {
            running: false,
            profiles: vec![profile("Profile 1", None, None, false)],
        };
        assert!(!must_restart(&empty));
    }

    #[test]
    fn only_complete_false_or_an_error_has_the_report_told_again() {
        assert!(report_complete(&Ok(serde_json::json!({"complete": true}))));
        assert!(report_complete(&Ok(Value::Null)));
        assert!(!report_complete(&Ok(
            serde_json::json!({"complete": false})
        )));
        assert!(!report_complete(&Err("pc1 left".into())));
    }

    #[test]
    fn reads_pc1_s_setup() {
        assert_eq!(
            parse_setup(r#"{"email":"a@b.fr","name":"A (claude)"}"#),
            Some(("a@b.fr".into(), "A (claude)".into()))
        );
        assert_eq!(
            parse_setup(r#"{"email":"a@b.fr","name":""}"#),
            Some(("a@b.fr".into(), "a@b.fr".into()))
        );
        for bad in [r#"{"email":""}"#, r#"{"name":"x"}"#, r#""a@b.fr""#, "nope"] {
            assert_eq!(parse_setup(bad), None, "{bad}");
        }
        assert!(owns(FIRST_ID) && !owns(1));
    }
}
