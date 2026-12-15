//! The two commands pc1's page may call: a native notification and the Dock
//! badge. A click on a notification brings the window to front and tells
//! the page which pane it was about.
//!
//! Only `capabilities/pc1.json` opens them, to pc1's origin in the main
//! window (`build.rs` puts them under the ACL); `guard` checks it again.

use std::sync::OnceLock;

use tauri::{AppHandle, Manager, Url, Webview};

use crate::MAIN;

/// pc1's remote server, the only origin that reaches these commands.
pub const PC1_ORIGIN: &str = "https://pc1.tailc880c9.ts.net";

const TITLE_MAX: usize = 120;
const BODY_MAX: usize = 500;
const PANE_ID_MAX: usize = 200;
const BADGE_MAX: u32 = 9999;

/// The app, for the notification delegate (an Objective-C object).
static APP: OnceLock<AppHandle> = OnceLock::new();

/// Whether `url` is a page of pc1's remote server.
pub fn is_pc1(url: &Url) -> bool {
    url.origin().ascii_serialization() == PC1_ORIGIN
}

/// Refuses any caller but pc1's page in the main window. The capability
/// already does; this holds if it is ever widened by mistake.
pub(crate) fn guard(webview: &Webview) -> Result<(), String> {
    let from_pc1 = webview.label() == MAIN && webview.url().is_ok_and(|url| is_pc1(&url));
    if from_pc1 {
        Ok(())
    } else {
        Err("refused: not pc1's page".into())
    }
}

/// Posts a native notification (default sound), if the user allowed them
/// (asked when the app opens, see `ask_permission`).
#[tauri::command]
pub fn mac_notify(
    webview: Webview,
    title: String,
    body: String,
    pane_id: String,
) -> Result<(), String> {
    guard(&webview)?;
    let note = Note::new(&title, &body, &pane_id)?;
    platform::post(note);
    Ok(())
}

/// Posts a notification of the app's own, about no pane: a click on it
/// tells the page nothing.
pub(crate) fn post_plain(title: &str, body: &str) {
    platform::post(Note {
        title: clip(&one_line(title), TITLE_MAX),
        body: clip(&strip_controls(body), BODY_MAX),
        pane_id: String::new(),
    });
}

/// Sets the Dock badge to `count`; 0 clears it.
#[tauri::command]
pub fn mac_set_badge(webview: Webview, count: u32) -> Result<(), String> {
    guard(&webview)?;
    let count = badge(count)?;
    webview
        .window()
        .set_badge_count(count)
        .map_err(|e| e.to_string())
}

/// What the page asked to notify, checked and clipped.
#[derive(Debug, PartialEq)]
pub struct Note {
    pub title: String,
    pub body: String,
    pub pane_id: String,
}

impl Note {
    fn new(title: &str, body: &str, pane_id: &str) -> Result<Self, String> {
        let title = clip(&one_line(title), TITLE_MAX);
        if title.trim().is_empty() {
            return Err("empty title".into());
        }
        if pane_id.is_empty()
            || pane_id.chars().count() > PANE_ID_MAX
            || pane_id.chars().any(char::is_control)
        {
            return Err("invalid paneId".into());
        }
        Ok(Self {
            title,
            body: clip(&strip_controls(body), BODY_MAX),
            pane_id: pane_id.to_owned(),
        })
    }
}

/// The badge for `count`: `None` clears it.
fn badge(count: u32) -> Result<Option<i64>, String> {
    match count {
        0 => Ok(None),
        n if n <= BADGE_MAX => Ok(Some(i64::from(n))),
        _ => Err(format!("count above {BADGE_MAX}")),
    }
}

/// Control characters go, line breaks become spaces.
fn one_line(text: &str) -> String {
    text.chars()
        .map(|c| if c.is_control() { ' ' } else { c })
        .collect()
}

/// Control characters go, line breaks stay.
fn strip_controls(text: &str) -> String {
    text.chars()
        .filter(|c| *c == '\n' || !c.is_control())
        .collect()
}

/// At most `max` characters, the last one an ellipsis when cut.
fn clip(text: &str, max: usize) -> String {
    if text.chars().count() <= max {
        return text.to_owned();
    }
    let mut out: String = text.chars().take(max - 1).collect();
    out.push('…');
    out
}

/// The script that tells the page a notification about `pane_id` was clicked.
pub fn click_script(pane_id: &str) -> String {
    let detail = serde_json::json!({ "paneId": pane_id });
    format!(
        "window.dispatchEvent(new CustomEvent(\"arkadia-mac-notification-click\", {{ detail: {detail} }}))"
    )
}

/// Sets the notification delegate up, so that clicks reach the app and
/// notifications show while it is in front. Call once, in `setup`.
pub fn init(app: &AppHandle) {
    let _ = APP.set(app.clone());
    platform::init();
}

/// Asks for the right to notify, so that macOS shows its prompt when the app
/// opens rather than at the first notification. Answers at once, without a
/// prompt, once the user has chosen. Call after Touch ID.
pub fn ask_permission() {
    platform::ask();
}

/// A notification was clicked: window to front, then the page is told.
fn clicked(pane_id: &str) {
    let Some(app) = APP.get() else {
        return;
    };
    // The app opened by the click is still behind Touch ID: no page to tell.
    let Some(window) = app.get_webview_window(MAIN) else {
        return;
    };
    let _ = window.unminimize();
    let _ = window.show();
    let _ = window.set_focus();
    if !window.url().is_ok_and(|url| is_pc1(&url)) {
        return;
    }
    if let Err(e) = window.eval(click_script(pane_id)) {
        eprintln!("[arkadia-mac] notification click: {e}");
    }
}

#[cfg(target_os = "macos")]
mod platform {
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::time::{SystemTime, UNIX_EPOCH};

    use block2::RcBlock;
    use objc2::rc::Retained;
    use objc2::runtime::{Bool, NSObject, NSObjectProtocol, ProtocolObject};
    use objc2::{define_class, msg_send, AllocAnyThread};
    use objc2_foundation::{NSBundle, NSDictionary, NSError, NSString};
    use objc2_user_notifications::{
        UNAuthorizationOptions, UNMutableNotificationContent, UNNotification,
        UNNotificationPresentationOptions, UNNotificationRequest, UNNotificationResponse,
        UNNotificationSound, UNUserNotificationCenter, UNUserNotificationCenterDelegate,
    };

    use super::Note;

    /// The `userInfo` key that carries the pane id.
    const PANE_KEY: &str = "paneId";

    define_class!(
        // SAFETY: NSObject has no subclassing requirements, and the class
        // has no `Drop`.
        #[unsafe(super(NSObject))]
        #[name = "ArkadiaNotificationDelegate"]
        struct Delegate;

        unsafe impl NSObjectProtocol for Delegate {}

        unsafe impl UNUserNotificationCenterDelegate for Delegate {
            // With the app in front, macOS shows nothing unless told to.
            #[unsafe(method(userNotificationCenter:willPresentNotification:withCompletionHandler:))]
            fn will_present(
                &self,
                _center: &UNUserNotificationCenter,
                _notification: &UNNotification,
                handler: &block2::DynBlock<dyn Fn(UNNotificationPresentationOptions)>,
            ) {
                handler.call((UNNotificationPresentationOptions::Banner
                    | UNNotificationPresentationOptions::List
                    | UNNotificationPresentationOptions::Sound,));
            }

            #[unsafe(method(userNotificationCenter:didReceiveNotificationResponse:withCompletionHandler:))]
            fn did_receive(
                &self,
                _center: &UNUserNotificationCenter,
                response: &UNNotificationResponse,
                handler: &block2::DynBlock<dyn Fn()>,
            ) {
                let info = response.notification().request().content().userInfo();
                let key = NSString::from_str(PANE_KEY);
                let pane = info
                    .objectForKey(&key)
                    .and_then(|value| value.downcast::<NSString>().ok());
                if let Some(pane) = pane {
                    super::clicked(&pane.to_string());
                }
                handler.call(());
            }
        }
    );

    impl Delegate {
        fn new() -> Retained<Self> {
            let this = Self::alloc().set_ivars(());
            // SAFETY: NSObject's plain initializer.
            unsafe { msg_send![super(this), init] }
        }
    }

    /// UserNotifications throws (and the app aborts) outside an app bundle:
    /// `cargo run`, or the bare binary started by hand.
    fn bundled() -> bool {
        let bundled = NSBundle::mainBundle().bundleIdentifier().is_some();
        if !bundled {
            eprintln!("[arkadia-mac] not in an app bundle: no notifications");
        }
        bundled
    }

    pub fn init() {
        if !bundled() {
            return;
        }
        let center = UNUserNotificationCenter::currentNotificationCenter();
        let delegate = Delegate::new();
        center.setDelegate(Some(ProtocolObject::from_ref(&*delegate)));
        // The center holds its delegate weakly: it lives as long as the app.
        std::mem::forget(delegate);
    }

    /// Unique per notification, so that none replaces another.
    fn identifier() -> String {
        static NEXT: AtomicU64 = AtomicU64::new(0);
        let ms = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |d| d.as_millis());
        format!("arkadia-{ms}-{}", NEXT.fetch_add(1, Ordering::Relaxed))
    }

    /// What the app asks for. Badge too, though the Dock's goes through
    /// NSDockTile: once an app has asked for notifications, macOS hides its
    /// Dock badge unless the badge was asked for as well (macOS 27.2, measured
    /// on 15/12/2026: label set, nothing in the Dock, no badge switch in
    /// Settings). Asked after an earlier grant, the switch comes in off.
    fn options() -> UNAuthorizationOptions {
        UNAuthorizationOptions::Alert
            | UNAuthorizationOptions::Sound
            | UNAuthorizationOptions::Badge
    }

    /// Why the right to notify was refused, for the log.
    fn refusal(error: *mut NSError) -> String {
        // SAFETY: UserNotifications passes null or a valid NSError.
        unsafe { error.as_ref() }
            .map(|e| e.localizedDescription().to_string())
            .unwrap_or_else(|| "not allowed in System Settings".into())
    }

    pub fn ask() {
        if !bundled() {
            return;
        }
        let reply = RcBlock::new(|granted: Bool, error: *mut NSError| {
            if !granted.as_bool() {
                eprintln!("[arkadia-mac] notifications refused: {}", refusal(error));
            }
        });
        UNUserNotificationCenter::currentNotificationCenter()
            .requestAuthorizationWithOptions_completionHandler(options(), &reply);
    }

    pub fn post(note: Note) {
        if !bundled() {
            return;
        }
        // Asked again on each post: macOS answers at once with the user's
        // choice (the prompt came when the app opened).
        let reply = RcBlock::new(move |granted: Bool, error: *mut NSError| {
            if !granted.as_bool() {
                eprintln!("[arkadia-mac] notification refused: {}", refusal(error));
                return;
            }
            add(&note);
        });
        UNUserNotificationCenter::currentNotificationCenter()
            .requestAuthorizationWithOptions_completionHandler(options(), &reply);
    }

    fn add(note: &Note) {
        let content = UNMutableNotificationContent::new();
        content.setTitle(&NSString::from_str(&note.title));
        content.setBody(&NSString::from_str(&note.body));
        content.setSound(Some(&UNNotificationSound::defaultSound()));
        // About no pane (`post_plain`): no pane id for the click to send.
        if !note.pane_id.is_empty() {
            let key = NSString::from_str(PANE_KEY);
            let pane = NSString::from_str(&note.pane_id);
            let info = NSDictionary::<NSString, NSString>::from_slices(&[&*key], &[&*pane]);
            // SAFETY: NSString keys and values, as `userInfo` must be (plist types).
            unsafe { content.setUserInfo(&Retained::cast_unchecked::<NSDictionary>(info)) };
        }
        let request = UNNotificationRequest::requestWithIdentifier_content_trigger(
            &NSString::from_str(&identifier()),
            &content,
            None,
        );
        let done = RcBlock::new(|error: *mut NSError| {
            // SAFETY: UserNotifications passes null or a valid NSError.
            if let Some(error) = unsafe { error.as_ref() } {
                eprintln!(
                    "[arkadia-mac] notification not posted: {}",
                    error.localizedDescription()
                );
            }
        });
        UNUserNotificationCenter::currentNotificationCenter()
            .addNotificationRequest_withCompletionHandler(&request, Some(&done));
    }
}

#[cfg(not(target_os = "macos"))]
mod platform {
    use super::Note;

    pub fn init() {}

    pub fn ask() {}

    pub fn post(_note: Note) {}
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_pc1_origin_passes() {
        let ok = |s: &str| is_pc1(&Url::parse(s).unwrap());
        assert!(ok("https://pc1.tailc880c9.ts.net/client.html"));
        assert!(ok("https://pc1.tailc880c9.ts.net:443/x?y#z"));
        // Userinfo is not part of the origin: still pc1.
        assert!(ok("https://evil@pc1.tailc880c9.ts.net/"));
        assert!(!ok("http://pc1.tailc880c9.ts.net/client.html"));
        assert!(!ok("https://pc1.tailc880c9.ts.net:8443/"));
        assert!(!ok("https://pc1.tailc880c9.ts.net.evil.com/"));
        assert!(!ok("https://pc1.tailc880c9.ts.net@evil.com/"));
        assert!(!ok("tauri://localhost/index.html"));
    }

    #[test]
    fn note_is_checked_and_clipped() {
        let note = Note::new("Fini\n", "ligne 1\nligne 2\u{7}", "pane-3").unwrap();
        assert_eq!(note.title, "Fini ");
        assert_eq!(note.body, "ligne 1\nligne 2");
        assert_eq!(note.pane_id, "pane-3");

        let long = Note::new(&"é".repeat(300), &"b".repeat(900), "p").unwrap();
        assert_eq!(long.title.chars().count(), TITLE_MAX);
        assert!(long.title.ends_with('…'));
        assert_eq!(long.body.chars().count(), BODY_MAX);

        assert!(Note::new(" \n", "b", "p").is_err());
        assert!(Note::new("t", "b", "").is_err());
        assert!(Note::new("t", "b", "a\u{0}b").is_err());
        assert!(Note::new("t", "b", &"p".repeat(PANE_ID_MAX + 1)).is_err());
    }

    #[test]
    fn badge_range() {
        assert_eq!(badge(0), Ok(None));
        assert_eq!(badge(7), Ok(Some(7)));
        assert_eq!(badge(BADGE_MAX), Ok(Some(9999)));
        assert!(badge(BADGE_MAX + 1).is_err());
    }

    #[test]
    fn click_script_escapes_the_pane_id() {
        assert_eq!(
            click_script("p\"1</script>"),
            r#"window.dispatchEvent(new CustomEvent("arkadia-mac-notification-click", { detail: {"paneId":"p\"1</script>"} }))"#
        );
    }
}
