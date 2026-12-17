//! Claude's Chrome on the Mac, seen from Arkadia's page (lot 9d of
//! `docs/portage-mac.md`): a view streams one tab's live image, its window's
//! tabs, and takes back clicks, wheel and keys. The page draws the tabs and
//! the address bar; the app drives Chrome over CDP (`cdp`), on 127.0.0.1:9333
//! only.
//!
//! Measured on 15/12/2026 (Chrome 159): the extension's service worker (one
//! per loaded profile) gives its `bridgeDeviceId` (`chrome.storage.local`),
//! the tab → CDP target map (`chrome.debugger.getTargets()`), and acts
//! without focus (`chrome.tabs.update(id, {active:true})`,
//! `chrome.windows.update(id, {width, height})`, …). A hidden tab sends no
//! image; the active tab of an unfocused window does, by
//! `Page.startScreencast`, one image per change, each acknowledged.
//!
//! Nothing here brings Chrome to front (no `Target.activateTarget`, no
//! `Page.bringToFront`, no `focused: true`), but `mac_chrome_view_show_window`.
//! The page sends ids, sizes, an address and input events, all checked: never
//! a script, a path or a CDP method.

use std::collections::BTreeMap;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::ipc::Channel;
use tauri::{Manager, Url, Webview};
use tokio::sync::{mpsc, oneshot};

use super::cdp::{self, Cdp, Event, Fail};
use super::guard;
use super::{opencli, profiles, stuck};

const VIEWS_MAX: usize = 4;
const VIEW_ID_MAX: usize = 64;
const SIZE_MIN: f64 = 200.0;
const SIZE_MAX: f64 = 4000.0;
const URL_MAX: usize = 2048;
const KEY_MAX: usize = 32;
const TEXT_MAX: usize = 2000;
const FIND_MAX: usize = 200;
const POINT_MAX: f64 = 10_000.0;
const DELTA_MAX: f64 = 10_000.0;
const MODIFIERS_MAX: u8 = 15;
const CLICKS_MAX: u8 = 3;
/// What a tab says of itself, clipped for the page.
const TITLE_MAX: usize = 300;
const TAB_URL_MAX: usize = 4096;
const ICON_MAX: usize = 100_000;
/// Chrome's own bars above the page: more is a measure gone wrong.
const CHROME_UI_MAX: i64 = 400;
/// How often a view reads its window's tabs again.
const REFRESH: Duration = Duration::from_secs(1);
/// How long a command waits for its view.
const ASK_TIMEOUT: Duration = Duration::from_secs(15);
const SEARCH: &str = "https://www.google.com/search";
const JPEG_QUALITY: u32 = 70;
/// The Mac's screens are Retina: images at twice the CSS size, at most.
const SCALE: u32 = 2;

/// CDP's modifier bits.
const ALT: u8 = 1;
const CTRL: u8 = 2;
const META: u8 = 4;
const SHIFT: u8 = 8;

const NOT_RUNNING: &str = "Le Chrome de Claude ne tourne pas sur ce Mac.";
const NO_PROFILE: &str = "Ce profil n'est pas chargé dans le Chrome de Claude.";
const NO_WINDOW: &str = "Aucune fenêtre ouverte dans ce profil du Chrome de Claude.";
const WINDOW_CLOSED: &str = "La fenêtre de Chrome a été fermée.";
const BROWSER_GONE: &str = "Le Chrome de Claude s'est arrêté, ou ce profil a été fermé.";
const NO_OPENCLI: &str = "Le profil d'OpenCLI n'est pas chargé dans le Chrome de Claude.";

fn log(msg: &str) {
    super::log(&format!("view: {msg}"));
}

// ─── Scripts run in the extension's service worker ──────────────────

/// Called as `(fn)(...args)`, args a JSON array (`cdp::run`).
const DEVICE_JS: &str =
    "() => chrome.storage.local.get('bridgeDeviceId').then((o) => o.bridgeDeviceId ?? null)";
const WINDOWS_JS: &str = "async () => {
  const all = await chrome.windows.getAll({ windowTypes: ['normal'] });
  const last = await chrome.windows.getLastFocused({ windowTypes: ['normal'] }).then((w) => w.id, () => null);
  return { ids: all.map((w) => w.id), last };
}";
const WINDOW_JS: &str = "(id) => chrome.windows.get(id, { populate: true }).then((w) => ({
  width: w.width, height: w.height, state: w.state,
  tabs: (w.tabs || []).map((t) => ({ tabId: t.id, index: t.index, title: t.title || '',
    url: t.url || t.pendingUrl || '', favIconUrl: t.favIconUrl || null, active: t.active })),
}))";
const TARGET_JS: &str = "(tabId) => chrome.debugger.getTargets().then((ts) => {
  const t = ts.find((t) => t.tabId === tabId && t.type === 'page');
  return t ? t.id : null;
})";
const ACTIVATE_JS: &str = "(tabId) => chrome.tabs.update(tabId, { active: true }).then(() => true)";
const RESIZE_JS: &str =
    "(id, width, height) => chrome.windows.update(id, { width, height }).then(() => true)";
const CLOSE_TAB_JS: &str = "(tabId) => chrome.tabs.remove(tabId).then(() => true)";
const NAVIGATE_JS: &str = "(tabId, url) => chrome.tabs.update(tabId, { url }).then(() => true)";
const HISTORY_JS: &str = "(tabId, action) => (action === 'back' ? chrome.tabs.goBack(tabId)
  : action === 'forward' ? chrome.tabs.goForward(tabId) : chrome.tabs.reload(tabId)).then(() => true)";
/// « Voir la vraie fenêtre » only.
/// Run in the shown page: `window.find` selects the match and scrolls to
/// it, wrapping around (case-insensitive, frames left out).
const FIND_JS: &str = "(text, backwards) => { window.find(text, false, backwards, true); }";
const FOCUS_JS: &str = "(id) => chrome.windows.update(id, { focused: true }).then(() => true)";

// ─── What the page sends, checked ───────────────────────────────────

/// Chosen by the page: 1 to 64 of `[A-Za-z0-9_-]`.
fn check_view_id(id: &str) -> Result<(), String> {
    let ok = (1..=VIEW_ID_MAX).contains(&id.len())
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-');
    ok.then_some(()).ok_or_else(|| "viewId invalide".into())
}

fn check_device_id(id: &str) -> Result<(), String> {
    profiles::is_uuid(id)
        .then_some(())
        .ok_or_else(|| "deviceId invalide".into())
}

/// The image area's CSS size, rounded: 200 to 4000 each way.
fn check_size(width: f64, height: f64) -> Result<(u32, u32), String> {
    let ok = |v: f64| (SIZE_MIN..=SIZE_MAX).contains(&v.round());
    if ok(width) && ok(height) {
        Ok((width.round() as u32, height.round() as u32))
    } else {
        Err(format!("taille hors de {SIZE_MIN}..{SIZE_MAX}"))
    }
}

#[derive(Debug, Clone, Copy, PartialEq)]
enum History {
    Back,
    Forward,
    Reload,
}

impl History {
    fn parse(action: &str) -> Result<Self, String> {
        match action {
            "back" => Ok(Self::Back),
            "forward" => Ok(Self::Forward),
            "reload" => Ok(Self::Reload),
            _ => Err("action inconnue".into()),
        }
    }

    fn as_str(self) -> &'static str {
        match self {
            Self::Back => "back",
            Self::Forward => "forward",
            Self::Reload => "reload",
        }
    }
}

/// What the address bar's text opens: an http(s) URL as typed, a domain
/// with `https://` in front, anything else a Google search. Any other
/// scheme is refused.
fn navigation_url(text: &str) -> Result<String, String> {
    let text = text.trim();
    if text.is_empty() {
        return Err("adresse vide".into());
    }
    if text.chars().count() > URL_MAX {
        return Err(format!("adresse de plus de {URL_MAX} caractères"));
    }
    let spaced = text.chars().any(char::is_whitespace);
    match scheme_of(text) {
        Some(s) if s.eq_ignore_ascii_case("http") || s.eq_ignore_ascii_case("https") => {
            return web_url(text)
        }
        Some(_) if !spaced => return Err("seules les adresses http et https s'ouvrent".into()),
        _ => {}
    }
    if !spaced && looks_like_domain(text) {
        if let Ok(url) = web_url(&format!("https://{text}")) {
            return Ok(url);
        }
    }
    Url::parse_with_params(SEARCH, &[("q", text)])
        .map(String::from)
        .map_err(|e| e.to_string())
}

/// The scheme `text` starts with, if any. `host:port` is no scheme.
fn scheme_of(text: &str) -> Option<&str> {
    let (scheme, rest) = text.split_once(':')?;
    let mut chars = scheme.chars();
    let valid = chars.next().is_some_and(|c| c.is_ascii_alphabetic())
        && chars.all(|c| c.is_ascii_alphanumeric() || matches!(c, '+' | '-' | '.'));
    if !valid {
        return None;
    }
    let digits = rest.bytes().take_while(u8::is_ascii_digit).count();
    let port = (1..=5).contains(&digits)
        && matches!(rest.as_bytes().get(digits), None | Some(b'/' | b'?' | b'#'));
    (!port).then_some(scheme)
}

fn web_url(text: &str) -> Result<String, String> {
    let url = Url::parse(text).map_err(|_| "adresse invalide".to_owned())?;
    let web =
        matches!(url.scheme(), "http" | "https") && url.host_str().is_some_and(|h| !h.is_empty());
    web.then(|| url.to_string())
        .ok_or_else(|| "adresse invalide".into())
}

/// `localhost`, an IPv4 address or a dotted name ending in letters, with
/// an optional port, before any path.
fn looks_like_domain(text: &str) -> bool {
    let end = text.find(['/', '?', '#']).unwrap_or(text.len());
    let authority = &text[..end];
    if authority.contains('@') {
        return false;
    }
    let host = match authority.rsplit_once(':') {
        Some((host, port)) => {
            if !(1..=5).contains(&port.len()) || !port.bytes().all(|b| b.is_ascii_digit()) {
                return false;
            }
            host
        }
        None => authority,
    };
    if host.eq_ignore_ascii_case("localhost") || is_ipv4(host) {
        return true;
    }
    let labels: Vec<&str> = host.split('.').collect();
    let label_ok = |l: &&str| {
        (1..=63).contains(&l.chars().count())
            && l.chars().all(|c| c.is_alphanumeric() || c == '-')
            && !l.starts_with('-')
            && !l.ends_with('-')
    };
    let tld_ok = |l: &str| {
        l.to_ascii_lowercase().starts_with("xn--")
            || (l.chars().count() >= 2 && l.chars().all(char::is_alphabetic))
    };
    labels.len() >= 2 && labels.iter().all(label_ok) && labels.last().is_some_and(|l| tld_ok(l))
}

fn is_ipv4(host: &str) -> bool {
    let parts: Vec<&str> = host.split('.').collect();
    parts.len() == 4
        && parts.iter().all(|p| {
            (1..=3).contains(&p.len())
                && p.bytes().all(|b| b.is_ascii_digit())
                && p.parse::<u16>().is_ok_and(|n| n <= 255)
        })
}

// ─── Input ──────────────────────────────────────────────────────────

#[derive(Debug, Clone, Copy, PartialEq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum MouseAction {
    Down,
    Up,
    Move,
}

#[derive(Debug, Clone, Copy, PartialEq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum MouseButton {
    Left,
    Right,
    Middle,
    None,
}

impl MouseButton {
    fn name(self) -> &'static str {
        match self {
            Self::Left => "left",
            Self::Right => "right",
            Self::Middle => "middle",
            Self::None => "none",
        }
    }

    /// Its bit in CDP's `buttons`.
    fn bit(self) -> u8 {
        match self {
            Self::Left => 1,
            Self::Right => 2,
            Self::Middle => 4,
            Self::None => 0,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum KeyAction {
    Down,
    Up,
}

/// An input event of the page, in CSS px of the page shown. Modifiers are
/// CDP's bits: Alt 1, Ctrl 2, Cmd 4, Shift 8.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "lowercase",
    rename_all_fields = "camelCase"
)]
pub enum InputEvent {
    Mouse {
        #[serde(rename = "type")]
        action: MouseAction,
        x: f64,
        y: f64,
        button: MouseButton,
        click_count: u8,
        modifiers: u8,
    },
    Wheel {
        x: f64,
        y: f64,
        dx: f64,
        dy: f64,
        modifiers: u8,
    },
    Key {
        #[serde(rename = "type")]
        action: KeyAction,
        key: String,
        code: String,
        modifiers: u8,
    },
    Text {
        text: String,
    },
    /// Cmd+F in the view: the next (or previous) match of `text` in the
    /// page, selected and scrolled to (Chrome's own find bar is not in the
    /// page's image).
    Find {
        text: String,
        backwards: bool,
    },
}

impl InputEvent {
    fn check(&self) -> Result<(), String> {
        let point =
            |x: f64, y: f64| (0.0..=POINT_MAX).contains(&x) && (0.0..=POINT_MAX).contains(&y);
        let name = |s: &str| s.chars().count() <= KEY_MAX && !s.chars().any(char::is_control);
        let ok = match self {
            Self::Mouse {
                x,
                y,
                click_count,
                modifiers,
                ..
            } => point(*x, *y) && *click_count <= CLICKS_MAX && *modifiers <= MODIFIERS_MAX,
            Self::Wheel {
                x,
                y,
                dx,
                dy,
                modifiers,
            } => {
                point(*x, *y)
                    && (-DELTA_MAX..=DELTA_MAX).contains(dx)
                    && (-DELTA_MAX..=DELTA_MAX).contains(dy)
                    && *modifiers <= MODIFIERS_MAX
            }
            Self::Key {
                key,
                code,
                modifiers,
                ..
            } => !key.is_empty() && name(key) && name(code) && *modifiers <= MODIFIERS_MAX,
            Self::Text { text } => !text.is_empty() && text.chars().count() <= TEXT_MAX,
            Self::Find { text, .. } => {
                !text.is_empty()
                    && text.chars().count() <= FIND_MAX
                    && !text.chars().any(char::is_control)
            }
        };
        ok.then_some(())
            .ok_or_else(|| "événement de saisie invalide".into())
    }
}

/// The CDP call for `event`. `buttons` holds the mouse buttons down, for a
/// drag's moves.
fn input_command(event: &InputEvent, buttons: &mut u8) -> (&'static str, Value) {
    match event {
        InputEvent::Mouse {
            action,
            x,
            y,
            button,
            click_count,
            modifiers,
        } => {
            let kind = match action {
                MouseAction::Down => {
                    *buttons |= button.bit();
                    "mousePressed"
                }
                MouseAction::Up => {
                    *buttons &= !button.bit();
                    "mouseReleased"
                }
                MouseAction::Move => "mouseMoved",
            };
            (
                "Input.dispatchMouseEvent",
                json!({ "type": kind, "x": x, "y": y, "button": button.name(),
                    "clickCount": click_count, "modifiers": modifiers, "buttons": *buttons }),
            )
        }
        InputEvent::Wheel {
            x,
            y,
            dx,
            dy,
            modifiers,
        } => (
            "Input.dispatchMouseEvent",
            json!({ "type": "mouseWheel", "x": x, "y": y, "deltaX": dx, "deltaY": dy,
                "modifiers": modifiers, "button": "none", "buttons": *buttons }),
        ),
        InputEvent::Key {
            action,
            key,
            code,
            modifiers,
        } => (
            "Input.dispatchKeyEvent",
            key_params(*action, key, code, *modifiers),
        ),
        InputEvent::Text { text } => ("Input.insertText", json!({ "text": text })),
        // The text goes as data (a JSON array), never as script.
        InputEvent::Find { text, backwards } => (
            "Runtime.evaluate",
            json!({ "expression": format!("({FIND_JS})(...{})", json!([text, backwards])) }),
        ),
    }
}

/// What a key types, as Chrome sends it: a printable key or Enter, without
/// Cmd or Ctrl.
fn key_text(key: &str, modifiers: u8) -> Option<String> {
    if modifiers & (CTRL | META) != 0 {
        return None;
    }
    if key == "Enter" {
        return Some("\r".into());
    }
    let mut chars = key.chars();
    match (chars.next(), chars.next()) {
        (Some(c), None) if !c.is_control() => Some(key.to_owned()),
        _ => None,
    }
}

/// Windows' key code of a physical key (`KeyboardEvent.code`), which Chrome
/// needs to act on Backspace, arrows, Enter, …
fn key_code(code: &str) -> Option<u32> {
    let one = |rest: &str| {
        let mut chars = rest.chars();
        chars.next().filter(|_| chars.next().is_none())
    };
    if let Some(c) = code.strip_prefix("Key").and_then(one) {
        return c.is_ascii_uppercase().then_some(u32::from(c));
    }
    if let Some(c) = code.strip_prefix("Digit").and_then(one) {
        return c.is_ascii_digit().then_some(u32::from(c));
    }
    if let Some(c) = code.strip_prefix("Numpad").and_then(one) {
        return c.to_digit(10).map(|d| 96 + d);
    }
    if let Some(n) = code.strip_prefix('F').and_then(|n| n.parse::<u32>().ok()) {
        return (1..=24).contains(&n).then_some(111 + n);
    }
    Some(match code {
        "Backspace" => 8,
        "Tab" => 9,
        "Enter" | "NumpadEnter" => 13,
        "ShiftLeft" | "ShiftRight" => 16,
        "ControlLeft" | "ControlRight" => 17,
        "AltLeft" | "AltRight" => 18,
        "CapsLock" => 20,
        "Escape" => 27,
        "Space" => 32,
        "PageUp" => 33,
        "PageDown" => 34,
        "End" => 35,
        "Home" => 36,
        "ArrowLeft" => 37,
        "ArrowUp" => 38,
        "ArrowRight" => 39,
        "ArrowDown" => 40,
        "Insert" => 45,
        "Delete" => 46,
        "MetaLeft" => 91,
        "MetaRight" => 93,
        "Semicolon" => 186,
        "Equal" => 187,
        "Comma" => 188,
        "Minus" => 189,
        "Period" => 190,
        "Slash" => 191,
        "Backquote" => 192,
        "BracketLeft" => 219,
        "Backslash" => 220,
        "BracketRight" => 221,
        "Quote" => 222,
        _ => return None,
    })
}

/// A key event sent by CDP skips macOS's key bindings: Cmd+A, C, X, V, Z
/// do nothing unless named as editing commands.
fn mac_commands(code: &str, modifiers: u8) -> Option<&'static str> {
    if modifiers & META == 0 || modifiers & (CTRL | ALT) != 0 {
        return None;
    }
    let shift = modifiers & SHIFT != 0;
    match (code, shift) {
        ("KeyA", false) => Some("selectAll"),
        ("KeyC", false) => Some("copy"),
        ("KeyX", false) => Some("cut"),
        ("KeyV", false) => Some("paste"),
        ("KeyZ", false) => Some("undo"),
        ("KeyZ", true) => Some("redo"),
        _ => None,
    }
}

fn key_params(action: KeyAction, key: &str, code: &str, modifiers: u8) -> Value {
    let text = key_text(key, modifiers);
    let kind = match action {
        KeyAction::Up => "keyUp",
        KeyAction::Down if text.is_some() => "keyDown",
        KeyAction::Down => "rawKeyDown",
    };
    let mut params = json!({ "type": kind, "key": key, "code": code, "modifiers": modifiers });
    if let Some(vk) = key_code(code) {
        params["windowsVirtualKeyCode"] = json!(vk);
    }
    if action == KeyAction::Down {
        if let Some(text) = text {
            params["text"] = json!(text);
            params["unmodifiedText"] = json!(text);
        }
        if let Some(command) = mac_commands(code, modifiers) {
            params["commands"] = json!([command]);
        }
    }
    params
}

// ─── What the view tells the page ───────────────────────────────────

/// A tab of the shown window, as the page draws it.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TabView {
    pub tab_id: i64,
    pub title: String,
    pub url: String,
    pub fav_icon_url: Option<String>,
    pub active: bool,
}

/// A view's events, through the page's `onEvent` channel.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(
    tag = "type",
    rename_all = "lowercase",
    rename_all_fields = "camelCase"
)]
pub enum ViewEvent {
    /// A JPEG (base64), and the CSS size of the page it shows.
    Frame {
        data: String,
        width: u32,
        height: u32,
    },
    Tabs {
        tabs: Vec<TabView>,
        shown_tab_id: i64,
    },
    Gone {
        reason: String,
    },
}

/// A tab as the service worker reads it.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct RawTab {
    tab_id: i64,
    index: i64,
    title: String,
    url: String,
    fav_icon_url: Option<String>,
    active: bool,
}

#[derive(Debug, Deserialize)]
struct RawWindow {
    width: i64,
    height: i64,
    #[serde(default)]
    state: String,
    #[serde(default)]
    tabs: Vec<RawTab>,
}

fn clip(text: &str, max: usize) -> String {
    text.chars().take(max).collect()
}

/// The tabs in Chrome's order, clipped; an icon the page can show or none.
fn tab_list(mut raw: Vec<RawTab>) -> Vec<TabView> {
    raw.sort_by_key(|t| t.index);
    raw.into_iter()
        .map(|t| TabView {
            tab_id: t.tab_id,
            title: clip(&t.title, TITLE_MAX),
            url: clip(&t.url, TAB_URL_MAX),
            fav_icon_url: t.fav_icon_url.filter(|u| {
                u.len() <= ICON_MAX
                    && (u.starts_with("https://")
                        || u.starts_with("http://")
                        || u.starts_with("data:image/"))
            }),
            active: t.active,
        })
        .collect()
}

/// The window a view opens on: the last focused normal one, else the newest.
fn pick_window(ids: &[i64], last_focused: Option<i64>) -> Option<i64> {
    match last_focused {
        Some(id) if ids.contains(&id) => Some(id),
        _ => ids.iter().copied().max(),
    }
}

/// The window size that gives the page `width` × `height`: Chrome's own
/// bars are the window's outer height less the page's.
fn fitted_size(width: u32, height: u32, outer: i64, inner: i64) -> (i64, i64) {
    let bars = (outer - inner).clamp(0, CHROME_UI_MAX);
    (i64::from(width), i64::from(height) + bars)
}

/// A `Page.screencastFrame` for the page, sized by its metadata.
fn frame_of(params: &Value) -> Option<ViewEvent> {
    let data = params.get("data")?.as_str()?.to_owned();
    let size = |key: &str| {
        params
            .pointer(&format!("/metadata/{key}"))
            .and_then(Value::as_f64)
            .filter(|v| v.is_finite() && *v >= 0.0)
            .map_or(0, |v| v.round().min(f64::from(u32::MAX)) as u32)
    };
    Some(ViewEvent::Frame {
        data,
        width: size("deviceWidth"),
        height: size("deviceHeight"),
    })
}

fn screencast_params(width: u32, height: u32) -> Value {
    json!({ "format": "jpeg", "quality": JPEG_QUALITY, "maxWidth": width * SCALE,
        "maxHeight": height * SCALE, "everyNthFrame": 1 })
}

// ─── Views ──────────────────────────────────────────────────────────

/// Where a view's events go: the page's channel, or a test's.
type Sink = Arc<dyn Fn(ViewEvent) -> Result<(), String> + Send + Sync>;

#[derive(Debug)]
enum Command {
    Resize(u32, u32),
    Select(i64),
    CloseTab(i64),
    Navigate(String),
    History(History),
    Input(InputEvent),
    Focus,
}

struct Ask {
    command: Command,
    reply: oneshot::Sender<Result<(), String>>,
}

struct Entry {
    generation: u64,
    state: State,
}

enum State {
    /// `View::start` runs. Dropped, the start stops (`open`).
    Starting {
        _cancel: oneshot::Sender<()>,
    },
    Running(mpsc::UnboundedSender<Ask>),
}

/// The views by id, those that start included: `VIEWS_MAX` at most.
/// Dropping an entry ends its view, or stops its start.
struct Views(BTreeMap<String, Entry>);

impl Views {
    /// Holds a place for view `view_id`, which starts, ending the view or
    /// the start of that id. The receiver ends when the start is called off.
    fn reserve(&mut self, view_id: &str, generation: u64) -> Result<oneshot::Receiver<()>, String> {
        // Ended here, before its replacement resizes the same window.
        drop(self.0.remove(view_id));
        if self.0.len() >= VIEWS_MAX {
            return Err(format!("{VIEWS_MAX} vues ouvertes au plus"));
        }
        let (cancel, cancelled) = oneshot::channel();
        self.0.insert(
            view_id.to_owned(),
            Entry {
                generation,
                state: State::Starting { _cancel: cancel },
            },
        );
        Ok(cancelled)
    }

    /// The view started by `generation` takes commands. false: its start
    /// was called off (closed, replaced, page reloaded).
    fn settle(&mut self, view_id: &str, generation: u64, asks: mpsc::UnboundedSender<Ask>) -> bool {
        match self.0.get_mut(view_id) {
            Some(entry) if entry.generation == generation => {
                entry.state = State::Running(asks);
                true
            }
            _ => false,
        }
    }

    /// Removes view `view_id` if it is still `generation`'s. false: it was
    /// already closed or replaced.
    fn release(&mut self, view_id: &str, generation: u64) -> bool {
        let current = self
            .0
            .get(view_id)
            .is_some_and(|e| e.generation == generation);
        if current {
            self.0.remove(view_id);
        }
        current
    }

    fn asks(&self, view_id: &str) -> Result<mpsc::UnboundedSender<Ask>, String> {
        match self.0.get(view_id).map(|e| &e.state) {
            Some(State::Running(asks)) => Ok(asks.clone()),
            Some(State::Starting { .. }) => Err("vue en cours d'ouverture".into()),
            None => Err("vue inconnue".into()),
        }
    }

    /// What to drop, out of the lock, to end view `view_id`.
    fn close(&mut self, view_id: &str) -> Option<Entry> {
        self.0.remove(view_id)
    }

    /// What to drop, out of the lock, to end every view.
    fn close_all(&mut self) -> BTreeMap<String, Entry> {
        std::mem::take(&mut self.0)
    }
}

static VIEWS: Mutex<Views> = Mutex::new(Views(BTreeMap::new()));
static GENERATION: AtomicU64 = AtomicU64::new(1);

fn views() -> std::sync::MutexGuard<'static, Views> {
    VIEWS.lock().unwrap_or_else(|e| e.into_inner())
}

/// How many views show a page now (`stuck`: Chrome is in use).
pub(crate) fn running_views() -> usize {
    views()
        .0
        .values()
        .filter(|e| matches!(e.state, State::Running(_)))
        .count()
}

/// Ends every view, those that start included: the page reloads, or the
/// app quits.
pub fn close_all() {
    let all = views().close_all();
    drop(all);
}

/// What a view's connections tell it.
enum Note {
    Page { generation: u64, event: Event },
    WorkerClosed,
}

/// Why a view ends.
#[derive(Debug)]
enum End {
    /// Told to the page (`gone`).
    Gone(String),
    /// The page cannot hear it any more. With Tauri 2 (2.10), `Channel::send`
    /// fails only once the webview is destroyed, never on a reload of the
    /// page, and not even then for a message sent by fetch (8 KB or more,
    /// an image): `close` and `close_all` end the views the page left.
    Deaf,
    /// Closed, or replaced, by the page.
    Closed,
}

/// The shown tab's own connection: image and input.
struct Page {
    cdp: Cdp,
    generation: u64,
}

impl Drop for Page {
    /// Its image stops, even in a start called off: queued before the
    /// socket closes (`cdp::pump`).
    fn drop(&mut self) {
        self.cdp.send("Page.stopScreencast", json!({}));
    }
}

/// Whose windows a view shows: a Claude account's profile, by its browser
/// (`bridgeDeviceId`), or OpenCLI's (`opencli`, the « X / Reddit » tab).
#[derive(Debug, Clone)]
enum Browser {
    Claude(String),
    OpenCli,
}

struct View {
    worker: Cdp,
    /// 0 while an « X / Reddit » view has no window to show.
    window_id: i64,
    shown: i64,
    page: Option<Page>,
    page_generation: u64,
    width: u32,
    height: u32,
    /// The last list sent, and its shown tab.
    tabs: Vec<TabView>,
    sent_shown: Option<i64>,
    buttons: u8,
    emit: Sink,
    notes: mpsc::UnboundedSender<Note>,
    end: Option<End>,
    last_error: Option<String>,
    /// OpenCLI's view: its windows at the last read (`opencli::follow`).
    follow: Option<BTreeMap<i64, String>>,
}

/// The service worker of `browser`'s profile: Claude in Chrome's whose
/// browser is its device id, or OpenCLI's (its extension runs in its own
/// profile only).
async fn find_worker(browser: &Browser, notes: mpsc::UnboundedSender<Note>) -> Result<Cdp, String> {
    let targets = cdp::list().await.map_err(|e| {
        log(&e);
        NOT_RUNNING.to_owned()
    })?;
    let extension = match browser {
        Browser::Claude(_) => profiles::EXTENSION,
        Browser::OpenCli => opencli::EXTENSION,
    };
    let prefix = format!("chrome-extension://{extension}/");
    for target in targets {
        if target.kind != "service_worker" || !target.url.starts_with(&prefix) {
            continue;
        }
        let Some(ws) = target
            .web_socket_debugger_url
            .as_deref()
            .and_then(cdp::local_ws)
        else {
            continue;
        };
        // Only the worker kept tells the view it closed.
        let kept = Arc::new(AtomicBool::new(false));
        let on_event: cdp::OnEvent = {
            let kept = kept.clone();
            let notes = notes.clone();
            Box::new(move |event| {
                if event == Event::Closed && kept.load(Ordering::SeqCst) {
                    let _ = notes.send(Note::WorkerClosed);
                }
            })
        };
        let Ok(worker) = Cdp::connect(&ws, on_event).await else {
            continue;
        };
        let ours = match browser {
            Browser::OpenCli => true,
            Browser::Claude(device_id) => matches!(
                cdp::run(&worker, DEVICE_JS, json!([])).await,
                Ok(Value::String(id)) if id == *device_id
            ),
        };
        if ours {
            kept.store(true, Ordering::SeqCst);
            return Ok(worker);
        }
    }
    // A Chrome stuck mid-restart loads no profile: said rather than « not
    // loaded » (`stuck`).
    if let Some(blocked) = stuck::message() {
        return Err(blocked.into());
    }
    Err(match browser {
        Browser::Claude(_) => NO_PROFILE.into(),
        Browser::OpenCli => NO_OPENCLI.into(),
    })
}

/// Whether the profile whose browser is `device_id` runs in Claude's Chrome
/// now: its extension's service worker answers (`session`).
pub(crate) async fn loaded(device_id: &str) -> bool {
    let (notes, _) = mpsc::unbounded_channel();
    find_worker(&Browser::Claude(device_id.to_owned()), notes)
        .await
        .is_ok()
}

impl View {
    /// The view of `browser`'s profile, on `window` or the one
    /// `pick_window` gives (OpenCLI's: the one `opencli::follow` gives, none
    /// yet included); its tabs sent, its image started. Err: why there is
    /// nothing to show.
    async fn start(
        browser: &Browser,
        (width, height): (u32, u32),
        window: Option<i64>,
        emit: Sink,
        notes: mpsc::UnboundedSender<Note>,
    ) -> Result<Self, String> {
        let worker = find_worker(browser, notes.clone()).await?;
        let follow = matches!(browser, Browser::OpenCli).then(BTreeMap::new);
        let window_id = match window {
            Some(id) => id,
            None if follow.is_some() => 0,
            None => {
                let windows = cdp::run(&worker, WINDOWS_JS, json!([]))
                    .await
                    .map_err(String::from)?;
                let ids: Vec<i64> = windows
                    .get("ids")
                    .and_then(Value::as_array)
                    .map(|ids| ids.iter().filter_map(Value::as_i64).collect())
                    .unwrap_or_default();
                let last = windows.get("last").and_then(Value::as_i64);
                pick_window(&ids, last).ok_or(NO_WINDOW)?
            }
        };
        let mut view = Self {
            worker,
            window_id,
            shown: 0,
            page: None,
            page_generation: 0,
            width,
            height,
            tabs: Vec::new(),
            sent_shown: None,
            buttons: 0,
            emit,
            notes,
            end: None,
            last_error: None,
            follow,
        };
        match view.refresh().await {
            Ok(()) => Ok(view),
            Err(End::Gone(reason)) => Err(reason),
            Err(_) => Err(BROWSER_GONE.into()),
        }
    }

    fn note_error(&mut self, error: String) {
        if self.last_error.as_ref() != Some(&error) {
            log(&error);
            self.last_error = Some(error);
        }
    }

    async fn read_window(&self) -> Result<RawWindow, Fail> {
        let value = cdp::run(&self.worker, WINDOW_JS, json!([self.window_id])).await?;
        serde_json::from_value(value).map_err(|e| Fail::Link(e.to_string()))
    }

    /// OpenCLI's view: the window it shows becomes the one OpenCLI took to
    /// a page last (`opencli::follow`). False while OpenCLI has none: its
    /// tabs are emptied, its image stopped, until it opens one.
    async fn follow_opencli(&mut self) -> Result<bool, End> {
        let read = cdp::run(&self.worker, opencli::WINDOWS_JS, json!([]))
            .await
            .map_err(String::from)
            .and_then(opencli::parse_windows);
        let now = match read {
            Ok(now) => now,
            Err(e) => {
                self.note_error(e);
                return Ok(self.window_id != 0);
            }
        };
        let before = self.follow.replace(now.clone()).unwrap_or_default();
        let current = (self.window_id != 0).then_some(self.window_id);
        let next = opencli::follow(current, &before, &now);
        if next != current {
            log(&format!("OpenCLI's view follows window {next:?}"));
            self.window_id = next.unwrap_or(0);
            self.detach();
        }
        if next.is_none() && (!self.tabs.is_empty() || self.sent_shown.is_none()) {
            (self.emit)(ViewEvent::Tabs {
                tabs: Vec::new(),
                shown_tab_id: 0,
            })
            .map_err(|_| End::Deaf)?;
            self.tabs.clear();
            self.sent_shown = Some(0);
        }
        Ok(next.is_some())
    }

    /// Reads the window again: follows its active tab, sends its tabs when
    /// they changed. Err: the view ends.
    async fn refresh(&mut self) -> Result<(), End> {
        if self.follow.is_some() && !self.follow_opencli().await? {
            return Ok(());
        }
        let window = match self.read_window().await {
            Ok(window) => window,
            // Closed since OpenCLI's windows were read: the next read
            // follows another.
            Err(Fail::Script(_)) if self.follow.is_some() => return Ok(()),
            // `chrome.windows.get` rejects a window that is no more.
            Err(Fail::Script(_)) => return Err(End::Gone(WINDOW_CLOSED.into())),
            // A slow answer: next time. A dead worker says so (`WorkerClosed`).
            Err(Fail::Link(e)) => {
                self.note_error(e);
                return Ok(());
            }
        };
        let tabs = tab_list(window.tabs);
        let Some(active) = tabs.iter().find(|t| t.active).map(|t| t.tab_id) else {
            return Ok(());
        };
        if self.page.is_none() || self.shown != active {
            self.shown = active;
            match self.attach().await {
                Ok(()) => {
                    if let Err(e) = self.fit().await {
                        self.note_error(e);
                    }
                }
                Err(e) => self.note_error(e),
            }
        }
        if tabs != self.tabs || self.sent_shown != Some(self.shown) {
            let event = ViewEvent::Tabs {
                tabs: tabs.clone(),
                shown_tab_id: self.shown,
            };
            (self.emit)(event).map_err(|_| End::Deaf)?;
            self.tabs = tabs;
            self.sent_shown = Some(self.shown);
        }
        Ok(())
    }

    /// Stops the image of the tab shown until now.
    fn detach(&mut self) {
        // `Page`'s drop stops it.
        self.page = None;
    }

    /// Streams the shown tab's image.
    async fn attach(&mut self) -> Result<(), String> {
        self.detach();
        let target = cdp::run(&self.worker, TARGET_JS, json!([self.shown]))
            .await
            .map_err(String::from)?;
        let ws = target
            .as_str()
            .and_then(cdp::page_ws)
            .ok_or_else(|| format!("tab {}: no target", self.shown))?;
        self.page_generation += 1;
        let generation = self.page_generation;
        let notes = self.notes.clone();
        let cdp = Cdp::connect(
            &ws,
            Box::new(move |event| {
                let _ = notes.send(Note::Page { generation, event });
            }),
        )
        .await?;
        // The window never has the focus: the page is told it has, so that
        // a field shows its caret and keeps what is typed.
        cdp.send(
            "Emulation.setFocusEmulationEnabled",
            json!({ "enabled": true }),
        );
        cdp.send(
            "Page.startScreencast",
            screencast_params(self.width, self.height),
        );
        self.page = Some(Page { cdp, generation });
        self.last_error = None;
        Ok(())
    }

    /// Gives the shown window the size that makes its page the view's.
    async fn fit(&self) -> Result<(), String> {
        let Some(page) = &self.page else {
            return Ok(());
        };
        let metrics = page.cdp.call("Page.getLayoutMetrics", json!({})).await?;
        let inner = metrics
            .pointer("/cssLayoutViewport/clientHeight")
            .and_then(Value::as_f64)
            .ok_or("no layout viewport")?;
        let window = self.read_window().await.map_err(String::from)?;
        // Minimized, maximized or full screen: left as Alexis set it.
        if window.state != "normal" {
            return Ok(());
        }
        let (width, height) =
            fitted_size(self.width, self.height, window.height, inner.round() as i64);
        if (width, height) != (window.width, window.height) {
            cdp::run(
                &self.worker,
                RESIZE_JS,
                json!([self.window_id, width, height]),
            )
            .await
            .map_err(String::from)?;
        }
        Ok(())
    }

    fn known(&self, tab_id: i64) -> Result<(), String> {
        self.tabs
            .iter()
            .any(|t| t.tab_id == tab_id)
            .then_some(())
            .ok_or_else(|| "onglet inconnu".into())
    }

    async fn worker_run(&self, function: &str, args: Value) -> Result<(), String> {
        cdp::run(&self.worker, function, args)
            .await
            .map(drop)
            .map_err(String::from)
    }

    /// Reads the window again after a change, so the page sees it at once.
    async fn refresh_now(&mut self) {
        if let Err(end) = self.refresh().await {
            self.end = Some(end);
        }
    }

    async fn command(&mut self, command: Command) -> Result<(), String> {
        match command {
            Command::Resize(width, height) => {
                (self.width, self.height) = (width, height);
                if let Some(page) = &self.page {
                    page.cdp.send("Page.stopScreencast", json!({}));
                    page.cdp
                        .send("Page.startScreencast", screencast_params(width, height));
                }
                self.fit().await
            }
            Command::Select(tab_id) => {
                self.known(tab_id)?;
                self.worker_run(ACTIVATE_JS, json!([tab_id])).await?;
                self.refresh_now().await;
                Ok(())
            }
            Command::CloseTab(tab_id) => {
                self.known(tab_id)?;
                self.worker_run(CLOSE_TAB_JS, json!([tab_id])).await?;
                self.refresh_now().await;
                Ok(())
            }
            Command::Navigate(url) => self.worker_run(NAVIGATE_JS, json!([self.shown, url])).await,
            Command::History(action) => {
                self.worker_run(HISTORY_JS, json!([self.shown, action.as_str()]))
                    .await
            }
            Command::Input(event) => {
                let page = self.page.as_ref().ok_or("onglet sans image")?;
                let (method, params) = input_command(&event, &mut self.buttons);
                page.cdp.send(method, params);
                Ok(())
            }
            Command::Focus => self.worker_run(FOCUS_JS, json!([self.window_id])).await,
        }
    }

    fn note(&mut self, note: Note) {
        match note {
            Note::WorkerClosed => self.end = Some(End::Gone(BROWSER_GONE.into())),
            Note::Page { generation, event } => {
                let Some(page) = &self.page else {
                    return;
                };
                if page.generation != generation {
                    return;
                }
                match event {
                    // The tab closed or crashed: its window's active tab is
                    // taken at the next read.
                    Event::Closed => self.page = None,
                    Event::Message { method, params } if method == "Page.screencastFrame" => {
                        if let Some(frame) = frame_of(&params) {
                            if (self.emit)(frame).is_err() {
                                self.end = Some(End::Deaf);
                                return;
                            }
                        }
                        // The next image comes once this one is acknowledged.
                        if let Some(session) = params.get("sessionId") {
                            page.cdp
                                .send("Page.screencastFrameAck", json!({ "sessionId": session }));
                        }
                    }
                    Event::Message { .. } => {}
                }
            }
        }
    }
}

/// A view's task: commands, images, and a read of its window every second.
async fn run_view(
    mut view: View,
    view_id: String,
    generation: u64,
    mut asks: mpsc::UnboundedReceiver<Ask>,
    mut notes: mpsc::UnboundedReceiver<Note>,
) {
    let start = tokio::time::Instant::now() + REFRESH;
    let mut tick = tokio::time::interval_at(start, REFRESH);
    tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    let end = loop {
        tokio::select! {
            ask = asks.recv() => match ask {
                Some(Ask { command, reply }) => {
                    let result = view.command(command).await;
                    let _ = reply.send(result);
                }
                None => break End::Closed,
            },
            Some(note) = notes.recv() => view.note(note),
            _ = tick.tick() => view.refresh_now().await,
        }
        if let Some(end) = view.end.take() {
            break end;
        }
    };
    view.detach();
    if let End::Gone(reason) = end {
        let _ = (view.emit)(ViewEvent::Gone { reason });
    }
    views().release(&view_id, generation);
}

/// Opens view `view_id` (replacing one of that id, started or starting).
/// Nothing to show: told to the page by `gone`, and Ok. Closed, replaced
/// or the page reloaded while it starts: it stops there, its connections
/// closed, and Ok.
async fn open(
    view_id: String,
    browser: Browser,
    size: (u32, u32),
    window: Option<i64>,
    emit: Sink,
) -> Result<(), String> {
    let generation = GENERATION.fetch_add(1, Ordering::Relaxed);
    let cancelled = views().reserve(&view_id, generation)?;
    let (notes_tx, notes_rx) = mpsc::unbounded_channel();
    // Called off, the start is dropped where it stands, and with it what it
    // opened (`Page`'s drop stops the image).
    let started = tokio::select! {
        started = View::start(&browser, size, window, emit.clone(), notes_tx) => started,
        _ = cancelled => return Ok(()),
    };
    let view = match started {
        Ok(view) => view,
        Err(reason) => {
            if views().release(&view_id, generation) {
                let _ = emit(ViewEvent::Gone { reason });
            }
            return Ok(());
        }
    };
    let (asks_tx, asks_rx) = mpsc::unbounded_channel();
    if !views().settle(&view_id, generation, asks_tx) {
        // Called off as it started.
        drop(view);
        return Ok(());
    }
    tauri::async_runtime::spawn(run_view(view, view_id, generation, asks_rx, notes_rx));
    Ok(())
}

/// Hands `command` to view `view_id` and waits for its answer.
async fn ask(view_id: &str, command: Command) -> Result<(), String> {
    let asks = views().asks(view_id)?;
    let (reply, answer) = oneshot::channel();
    asks.send(Ask { command, reply })
        .map_err(|_| "vue fermée".to_owned())?;
    tokio::time::timeout(ASK_TIMEOUT, answer)
        .await
        .map_err(|_| "pas de réponse du Chrome de Claude".to_owned())?
        .map_err(|_| "vue fermée".to_owned())?
}

/// Ends view `view_id`, or stops its start.
fn close(view_id: &str) {
    let entry = views().close(view_id);
    drop(entry);
}

// ─── Commands ───────────────────────────────────────────────────────

/// Opens a view of the Chrome of Claude whose browser is `device_id`: its
/// events go to `on_event`.
#[tauri::command]
pub async fn mac_chrome_view_open(
    webview: Webview,
    view_id: String,
    device_id: String,
    width: f64,
    height: f64,
    on_event: Channel<ViewEvent>,
) -> Result<(), String> {
    guard(&webview)?;
    check_view_id(&view_id)?;
    check_device_id(&device_id)?;
    let size = check_size(width, height)?;
    let emit: Sink = Arc::new(move |event| on_event.send(event).map_err(|e| e.to_string()));
    open(view_id, Browser::Claude(device_id), size, None, emit).await
}

/// Opens a view of OpenCLI's windows in Claude's Chrome (the « X / Reddit »
/// tab of the session that ran opencli last): the one OpenCLI took to a
/// page last, followed. Its events go to `on_event`.
#[tauri::command]
pub async fn mac_chrome_view_open_opencli(
    webview: Webview,
    view_id: String,
    width: f64,
    height: f64,
    on_event: Channel<ViewEvent>,
) -> Result<(), String> {
    guard(&webview)?;
    check_view_id(&view_id)?;
    let size = check_size(width, height)?;
    let emit: Sink = Arc::new(move |event| on_event.send(event).map_err(|e| e.to_string()));
    open(view_id, Browser::OpenCli, size, None, emit).await
}

#[tauri::command]
pub async fn mac_chrome_view_resize(
    webview: Webview,
    view_id: String,
    width: f64,
    height: f64,
) -> Result<(), String> {
    guard(&webview)?;
    check_view_id(&view_id)?;
    let (width, height) = check_size(width, height)?;
    ask(&view_id, Command::Resize(width, height)).await
}

#[tauri::command]
pub async fn mac_chrome_view_select(
    webview: Webview,
    view_id: String,
    tab_id: i64,
) -> Result<(), String> {
    guard(&webview)?;
    check_view_id(&view_id)?;
    ask(&view_id, Command::Select(tab_id)).await
}

#[tauri::command]
pub async fn mac_chrome_view_close_tab(
    webview: Webview,
    view_id: String,
    tab_id: i64,
) -> Result<(), String> {
    guard(&webview)?;
    check_view_id(&view_id)?;
    ask(&view_id, Command::CloseTab(tab_id)).await
}

#[tauri::command]
pub async fn mac_chrome_view_navigate(
    webview: Webview,
    view_id: String,
    url: String,
) -> Result<(), String> {
    guard(&webview)?;
    check_view_id(&view_id)?;
    let url = navigation_url(&url)?;
    ask(&view_id, Command::Navigate(url)).await
}

#[tauri::command]
pub async fn mac_chrome_view_history(
    webview: Webview,
    view_id: String,
    action: String,
) -> Result<(), String> {
    guard(&webview)?;
    check_view_id(&view_id)?;
    let action = History::parse(&action)?;
    ask(&view_id, Command::History(action)).await
}

#[tauri::command]
pub async fn mac_chrome_view_input(
    webview: Webview,
    view_id: String,
    event: InputEvent,
) -> Result<(), String> {
    guard(&webview)?;
    check_view_id(&view_id)?;
    event.check()?;
    ask(&view_id, Command::Input(event)).await
}

/// The only command that brings Chrome to front: the shown tab's window
/// takes the focus, and Claude's Chrome becomes the active app.
#[tauri::command]
pub async fn mac_chrome_view_show_window(webview: Webview, view_id: String) -> Result<(), String> {
    guard(&webview)?;
    check_view_id(&view_id)?;
    ask(&view_id, Command::Focus).await?;
    let pid = tauri::async_runtime::spawn_blocking(|| {
        profiles::user_data_dir().map(|ud| profiles::chrome_pid(&ud))
    })
    .await
    .map_err(|e| e.to_string())??
    .ok_or(NOT_RUNNING)?;
    front::bring(webview.app_handle(), pid)
}

#[tauri::command]
pub fn mac_chrome_view_close(webview: Webview, view_id: String) -> Result<(), String> {
    guard(&webview)?;
    check_view_id(&view_id)?;
    close(&view_id);
    Ok(())
}

mod front {
    use objc2::runtime::NSObjectProtocol;
    use objc2::{sel, MainThreadMarker};
    use objc2_app_kit::{NSApplication, NSApplicationActivationOptions, NSRunningApplication};
    use tauri::AppHandle;

    /// Activates the app of `pid`. Since macOS 14, an app comes to front
    /// only if the active one (Arkadia, whose button was clicked) yields.
    pub fn bring(app: &AppHandle, pid: u32) -> Result<(), String> {
        let pid = i32::try_from(pid).map_err(|e| e.to_string())?;
        app.run_on_main_thread(move || {
            let Some(mtm) = MainThreadMarker::new() else {
                return;
            };
            let Some(chrome) = NSRunningApplication::runningApplicationWithProcessIdentifier(pid)
            else {
                super::log("Chrome's process is gone");
                return;
            };
            let activated = if chrome.respondsToSelector(sel!(activateFromApplication:options:)) {
                NSApplication::sharedApplication(mtm).yieldActivationToApplication(&chrome);
                let me = NSRunningApplication::currentApplication();
                chrome.activateFromApplication_options(&me, NSApplicationActivationOptions::empty())
            } else {
                // macOS 13.
                #[allow(deprecated)]
                chrome
                    .activateWithOptions(NSApplicationActivationOptions::ActivateIgnoringOtherApps)
            };
            if !activated {
                super::log("macOS did not bring Chrome to front");
            }
        })
        .map_err(|e| e.to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn checks_ids_and_sizes() {
        assert!(check_view_id("v").is_ok());
        assert!(check_view_id("chrome_pane-12").is_ok());
        assert!(check_view_id(&"a".repeat(VIEW_ID_MAX)).is_ok());
        for bad in ["", "a b", "a/b", "é", "a.b", "a\n"] {
            assert!(check_view_id(bad).is_err(), "{bad:?}");
        }
        assert!(check_view_id(&"a".repeat(VIEW_ID_MAX + 1)).is_err());

        assert!(check_device_id("f583e94f-41c8-4543-b571-eff4ea656ac3").is_ok());
        assert!(check_device_id("F583E94F-41C8-4543-B571-EFF4EA656AC3").is_err());
        assert!(check_device_id("f583e94f").is_err());

        assert_eq!(check_size(200.0, 4000.0), Ok((200, 4000)));
        assert_eq!(check_size(512.4, 300.6), Ok((512, 301)));
        assert_eq!(check_size(199.6, 300.0), Ok((200, 300)));
        assert!(check_size(199.0, 300.0).is_err());
        assert!(check_size(300.0, 4001.0).is_err());
        assert!(check_size(f64::NAN, 300.0).is_err());
        assert!(check_size(f64::INFINITY, 300.0).is_err());

        assert_eq!(History::parse("back"), Ok(History::Back));
        assert_eq!(History::parse("reload").map(History::as_str), Ok("reload"));
        assert!(History::parse("Back").is_err());
        assert!(History::parse("").is_err());
    }

    #[test]
    fn the_address_bar_opens_a_web_page_or_a_search() {
        let go = |t: &str| navigation_url(t);
        assert_eq!(
            go("https://example.com/a?b=1").unwrap(),
            "https://example.com/a?b=1"
        );
        assert_eq!(go("  HTTP://Example.com ").unwrap(), "http://example.com/");
        assert_eq!(go("http:example.com").unwrap(), "http://example.com/");
        assert_eq!(go("example.com").unwrap(), "https://example.com/");
        assert_eq!(
            go("fr.wikipedia.org/wiki/Chrome#x").unwrap(),
            "https://fr.wikipedia.org/wiki/Chrome#x"
        );
        assert_eq!(go("localhost:3000/x").unwrap(), "https://localhost:3000/x");
        assert_eq!(go("example.com:8080").unwrap(), "https://example.com:8080/");
        assert_eq!(go("192.168.1.10").unwrap(), "https://192.168.1.10/");
        assert_eq!(go("café.fr").unwrap(), "https://xn--caf-dma.fr/");
        assert_eq!(
            go("météo à Bangkok").unwrap(),
            "https://www.google.com/search?q=m%C3%A9t%C3%A9o+%C3%A0+Bangkok"
        );
        assert_eq!(go("rust").unwrap(), "https://www.google.com/search?q=rust");
        assert_eq!(go("1.5").unwrap(), "https://www.google.com/search?q=1.5");
        assert_eq!(
            go("a&b=c").unwrap(),
            "https://www.google.com/search?q=a%26b%3Dc"
        );
        assert_eq!(
            go("user@example.com").unwrap(),
            "https://www.google.com/search?q=user%40example.com"
        );
        assert_eq!(
            go("note: hello").unwrap(),
            "https://www.google.com/search?q=note%3A+hello"
        );
        for refused in [
            "javascript:alert(1)",
            "file:///etc/passwd",
            "data:text/html,<b>x</b>",
            "chrome://settings",
            "about:blank",
            "mailto:a@b.fr",
            "https://",
            "https://a b",
            "",
            "   ",
        ] {
            assert!(go(refused).is_err(), "{refused:?}");
        }
        assert!(go(&format!("https://example.com/{}", "a".repeat(URL_MAX))).is_err());
        assert!(go(&"a".repeat(URL_MAX)).is_ok());
    }

    #[test]
    fn knows_a_domain_when_it_sees_one() {
        for yes in [
            "example.com",
            "a-b.co.uk/x",
            "localhost",
            "LOCALHOST:80",
            "10.0.0.1:8080",
            "xn--p1ai.xn--p1ai",
        ] {
            assert!(looks_like_domain(yes), "{yes}");
        }
        for no in [
            "example",
            "example.c",
            "example.com.",
            "-a.com",
            "a..com",
            "256.1.1.1",
            "a.com:",
            "a.com:123456",
            "a.1com",
            "a@b.com",
        ] {
            assert!(!looks_like_domain(no), "{no}");
        }
    }

    fn mouse(action: MouseAction, button: MouseButton) -> InputEvent {
        InputEvent::Mouse {
            action,
            x: 10.0,
            y: 20.5,
            button,
            click_count: 1,
            modifiers: 0,
        }
    }

    #[test]
    fn reads_and_checks_each_input_event() {
        let parse = |v: Value| serde_json::from_value::<InputEvent>(v);
        let event = parse(json!({ "kind": "mouse", "type": "down", "x": 10, "y": 20.5,
            "button": "left", "clickCount": 1, "modifiers": 0 }))
        .unwrap();
        assert_eq!(event, mouse(MouseAction::Down, MouseButton::Left));
        assert!(event.check().is_ok());
        assert!(
            parse(json!({ "kind": "mouse", "type": "click", "x": 1, "y": 1,
            "button": "left", "clickCount": 1, "modifiers": 0 }))
            .is_err()
        );
        assert!(
            parse(json!({ "kind": "mouse", "type": "down", "x": 1, "y": 1,
            "button": "back", "clickCount": 1, "modifiers": 0 }))
            .is_err()
        );
        assert!(
            parse(json!({ "kind": "mouse", "type": "down", "x": 1, "y": 1,
            "button": "left", "clickCount": 300, "modifiers": 0 }))
            .is_err()
        );
        assert!(parse(json!({ "kind": "script", "text": "x" })).is_err());
        assert!(parse(json!({ "kind": "text" })).is_err());

        let bad_mouse = |x: f64, y: f64, clicks: u8, modifiers: u8| InputEvent::Mouse {
            action: MouseAction::Move,
            x,
            y,
            button: MouseButton::None,
            click_count: clicks,
            modifiers,
        };
        assert!(bad_mouse(10_000.0, 0.0, 3, 15).check().is_ok());
        assert!(bad_mouse(10_000.1, 0.0, 0, 0).check().is_err());
        assert!(bad_mouse(-1.0, 0.0, 0, 0).check().is_err());
        assert!(bad_mouse(0.0, 0.0, 4, 0).check().is_err());
        assert!(bad_mouse(0.0, 0.0, 0, 16).check().is_err());

        let wheel = |dx: f64, dy: f64| InputEvent::Wheel {
            x: 5.0,
            y: 5.0,
            dx,
            dy,
            modifiers: 0,
        };
        assert!(wheel(-10_000.0, 10_000.0).check().is_ok());
        assert!(wheel(0.0, 10_000.5).check().is_err());
        assert!(wheel(-10_001.0, 0.0).check().is_err());

        let key = |key: &str, code: &str, modifiers: u8| InputEvent::Key {
            action: KeyAction::Down,
            key: key.into(),
            code: code.into(),
            modifiers,
        };
        assert!(key("a", "KeyA", 0).check().is_ok());
        assert!(key("Unidentified", "", 15).check().is_ok());
        assert!(key("", "KeyA", 0).check().is_err());
        assert!(key(&"a".repeat(KEY_MAX + 1), "KeyA", 0).check().is_err());
        assert!(key("a", &"K".repeat(KEY_MAX + 1), 0).check().is_err());
        assert!(key("\u{8}", "Backspace", 0).check().is_err());
        assert!(key("a", "KeyA", 16).check().is_err());

        let text = |t: &str| InputEvent::Text { text: t.into() };
        assert!(text("« é » 👍").check().is_ok());
        assert!(text(&"é".repeat(TEXT_MAX)).check().is_ok());
        assert!(text(&"é".repeat(TEXT_MAX + 1)).check().is_err());
        assert!(text("").check().is_err());
    }

    #[test]
    fn a_drag_carries_its_button() {
        let mut buttons = 0;
        let (method, down) =
            input_command(&mouse(MouseAction::Down, MouseButton::Left), &mut buttons);
        assert_eq!(method, "Input.dispatchMouseEvent");
        assert_eq!(
            down,
            json!({ "type": "mousePressed", "x": 10.0, "y": 20.5, "button": "left",
                "clickCount": 1, "modifiers": 0, "buttons": 1 })
        );
        let (_, moved) = input_command(&mouse(MouseAction::Move, MouseButton::Left), &mut buttons);
        assert_eq!(moved["type"], "mouseMoved");
        assert_eq!(moved["buttons"], 1);
        let (_, up) = input_command(&mouse(MouseAction::Up, MouseButton::Left), &mut buttons);
        assert_eq!(up["type"], "mouseReleased");
        assert_eq!(up["buttons"], 0);

        let wheel = InputEvent::Wheel {
            x: 1.0,
            y: 2.0,
            dx: 0.0,
            dy: -120.0,
            modifiers: SHIFT,
        };
        let (_, params) = input_command(&wheel, &mut buttons);
        assert_eq!(
            params,
            json!({ "type": "mouseWheel", "x": 1.0, "y": 2.0, "deltaX": 0.0, "deltaY": -120.0,
                "modifiers": 8, "button": "none", "buttons": 0 })
        );
        let (method, params) = input_command(&InputEvent::Text { text: "é".into() }, &mut buttons);
        assert_eq!(
            (method, params),
            ("Input.insertText", json!({ "text": "é" }))
        );
    }

    #[test]
    fn a_find_sends_its_text_as_data_only() {
        let find: InputEvent = serde_json::from_value(
            json!({ "kind": "find", "text": "l'été\"); alert(1", "backwards": true }),
        )
        .unwrap();
        assert!(find.check().is_ok());
        let (method, params) = input_command(&find, &mut 0);
        assert_eq!(method, "Runtime.evaluate");
        let expected = format!("({FIND_JS})(...{})", json!(["l'été\"); alert(1", true]));
        assert_eq!(params, json!({ "expression": expected }));
        assert!(expected.ends_with(r#"(...["l'été\"); alert(1",true])"#));

        let find = |text: &str| InputEvent::Find {
            text: text.into(),
            backwards: false,
        };
        assert!(find(&"é".repeat(FIND_MAX)).check().is_ok());
        assert!(find(&"é".repeat(FIND_MAX + 1)).check().is_err());
        assert!(find("").check().is_err());
        assert!(find("a\nb").check().is_err());
    }

    #[test]
    fn keys_are_sent_as_chrome_sends_them() {
        assert_eq!(
            key_params(KeyAction::Down, "a", "KeyQ", 0),
            json!({ "type": "keyDown", "key": "a", "code": "KeyQ", "modifiers": 0,
                "windowsVirtualKeyCode": 81, "text": "a", "unmodifiedText": "a" })
        );
        // AZERTY: the key's text, the physical key's code.
        assert_eq!(key_params(KeyAction::Down, "é", "Digit2", 0)["text"], "é");
        assert_eq!(key_params(KeyAction::Down, "A", "KeyA", SHIFT)["text"], "A");
        assert_eq!(key_params(KeyAction::Down, " ", "Space", 0)["text"], " ");
        assert_eq!(
            key_params(KeyAction::Down, "Enter", "Enter", 0),
            json!({ "type": "keyDown", "key": "Enter", "code": "Enter", "modifiers": 0,
                "windowsVirtualKeyCode": 13, "text": "\r", "unmodifiedText": "\r" })
        );
        assert_eq!(
            key_params(KeyAction::Down, "Backspace", "Backspace", 0),
            json!({ "type": "rawKeyDown", "key": "Backspace", "code": "Backspace",
                "modifiers": 0, "windowsVirtualKeyCode": 8 })
        );
        assert_eq!(
            key_params(KeyAction::Up, "a", "KeyA", 0),
            json!({ "type": "keyUp", "key": "a", "code": "KeyA", "modifiers": 0,
                "windowsVirtualKeyCode": 65 })
        );
        // Cmd or Ctrl: no text, and Cmd's editing shortcuts named.
        assert_eq!(
            key_params(KeyAction::Down, "a", "KeyA", META),
            json!({ "type": "rawKeyDown", "key": "a", "code": "KeyA", "modifiers": 4,
                "windowsVirtualKeyCode": 65, "commands": ["selectAll"] })
        );
        assert_eq!(
            key_params(KeyAction::Down, "z", "KeyZ", META | SHIFT)["commands"],
            json!(["redo"])
        );
        assert!(key_params(KeyAction::Down, "c", "KeyC", CTRL)
            .get("text")
            .is_none());
        assert!(key_params(KeyAction::Down, "c", "KeyC", META | CTRL)
            .get("commands")
            .is_none());
        assert!(key_params(KeyAction::Up, "v", "KeyV", META)
            .get("commands")
            .is_none());
        // Alt types its character (Option+e on a Mac).
        assert_eq!(key_params(KeyAction::Down, "€", "KeyE", ALT)["text"], "€");
        assert!(key_params(KeyAction::Down, "ArrowLeft", "ArrowLeft", 0)
            .get("text")
            .is_none());

        assert_eq!(key_code("Digit0"), Some(48));
        assert_eq!(key_code("Numpad7"), Some(103));
        assert_eq!(key_code("F1"), Some(112));
        assert_eq!(key_code("F12"), Some(123));
        assert_eq!(key_code("F25"), None);
        assert_eq!(key_code("ArrowDown"), Some(40));
        assert_eq!(key_code("Keya"), None);
        assert_eq!(key_code("KeyAB"), None);
        assert_eq!(key_code("IntlBackslash"), None);
    }

    #[test]
    fn events_are_camel_case() {
        let tabs = ViewEvent::Tabs {
            tabs: vec![TabView {
                tab_id: 7,
                title: "Ex".into(),
                url: "https://example.com/".into(),
                fav_icon_url: None,
                active: true,
            }],
            shown_tab_id: 7,
        };
        assert_eq!(
            serde_json::to_value(&tabs).unwrap(),
            json!({ "type": "tabs", "shownTabId": 7, "tabs": [{ "tabId": 7, "title": "Ex",
                "url": "https://example.com/", "favIconUrl": null, "active": true }] })
        );
        let gone = ViewEvent::Gone {
            reason: WINDOW_CLOSED.into(),
        };
        assert_eq!(
            serde_json::to_value(&gone).unwrap(),
            json!({ "type": "gone", "reason": WINDOW_CLOSED })
        );
        let frame = frame_of(&json!({ "data": "/9j/", "sessionId": 3,
            "metadata": { "deviceWidth": 699.6, "deviceHeight": 500, "pageScaleFactor": 1 } }))
        .unwrap();
        assert_eq!(
            serde_json::to_value(&frame).unwrap(),
            json!({ "type": "frame", "data": "/9j/", "width": 700, "height": 500 })
        );
        assert_eq!(
            frame_of(&json!({ "data": "x", "metadata": { "deviceWidth": -3 } })),
            Some(ViewEvent::Frame {
                data: "x".into(),
                width: 0,
                height: 0
            })
        );
        assert_eq!(frame_of(&json!({ "metadata": {} })), None);
    }

    #[test]
    fn tabs_in_chrome_s_order_with_showable_icons() {
        let raw = |id: i64, index: i64, icon: Option<&str>| RawTab {
            tab_id: id,
            index,
            title: "t".repeat(TITLE_MAX + 5),
            url: format!("https://{id}.example/"),
            fav_icon_url: icon.map(str::to_owned),
            active: id == 2,
        };
        let tabs = tab_list(vec![
            raw(3, 2, Some("chrome://favicon/x")),
            raw(1, 0, Some("https://example.com/favicon.ico")),
            raw(2, 1, Some("data:image/png;base64,AAAA")),
            raw(4, 3, Some("javascript:alert(1)")),
        ]);
        assert_eq!(
            tabs.iter().map(|t| t.tab_id).collect::<Vec<_>>(),
            [1, 2, 3, 4]
        );
        assert_eq!(
            tabs.iter()
                .map(|t| t.fav_icon_url.is_some())
                .collect::<Vec<_>>(),
            [true, true, false, false]
        );
        assert!(tabs.iter().all(|t| t.title.chars().count() == TITLE_MAX));
        assert_eq!(tabs.iter().filter(|t| t.active).count(), 1);

        let window: RawWindow = serde_json::from_value(json!({ "width": 800, "height": 700,
            "state": "normal", "tabs": [{ "tabId": 9, "index": 0, "title": "x", "url": "",
            "favIconUrl": null, "active": true }] }))
        .unwrap();
        assert_eq!(tab_list(window.tabs)[0].tab_id, 9);
    }

    #[test]
    fn the_window_is_picked_and_fitted() {
        assert_eq!(pick_window(&[3, 9, 5], Some(5)), Some(5));
        assert_eq!(pick_window(&[3, 9, 5], Some(42)), Some(9));
        assert_eq!(pick_window(&[3, 9, 5], None), Some(9));
        assert_eq!(pick_window(&[], Some(5)), None);

        // Chrome's bars measured as 87 px: the page gets 500.
        assert_eq!(fitted_size(700, 500, 900, 813), (700, 587));
        // A measure gone wrong adds nothing silly.
        assert_eq!(fitted_size(700, 500, 400, 900), (700, 500));
        assert_eq!(fitted_size(700, 500, 5000, 100), (700, 500 + CHROME_UI_MAX));
        assert_eq!(
            screencast_params(700, 500),
            json!({ "format": "jpeg", "quality": 70, "maxWidth": 1400, "maxHeight": 1000, "everyNthFrame": 1 })
        );
    }

    #[test]
    fn a_view_is_reached_by_its_id_only() {
        let rt = tauri::async_runtime::block_on(ask("nobody", Command::Focus));
        assert_eq!(rt, Err("vue inconnue".into()));
    }

    fn asks() -> mpsc::UnboundedSender<Ask> {
        mpsc::unbounded_channel().0
    }

    /// Whether a start was told it is called off.
    fn called_off(start: &mut oneshot::Receiver<()>) -> bool {
        matches!(start.try_recv(), Err(oneshot::error::TryRecvError::Closed))
    }

    #[test]
    fn a_start_closed_by_the_page_never_takes_its_place() {
        let mut all = Views(BTreeMap::new());
        let mut start = all.reserve("a", 1).unwrap();
        assert!(!called_off(&mut start));
        assert_eq!(
            all.asks("a").err().as_deref(),
            Some("vue en cours d'ouverture")
        );
        drop(all.close("a"));
        assert!(called_off(&mut start));
        assert!(!all.settle("a", 1, asks()));
        // A failed start tells nothing to a page that closed it.
        assert!(!all.release("a", 1));
        assert_eq!(all.asks("a").err().as_deref(), Some("vue inconnue"));
    }

    #[test]
    fn a_reload_ends_the_views_and_their_starts() {
        let mut all = Views(BTreeMap::new());
        let mut start = all.reserve("a", 1).unwrap();
        assert!(all.reserve("b", 2).is_ok());
        let (tx, mut running) = mpsc::unbounded_channel();
        assert!(all.settle("b", 2, tx));
        assert!(all.asks("b").is_ok());
        drop(all.close_all());
        assert!(called_off(&mut start));
        assert!(matches!(
            running.try_recv(),
            Err(mpsc::error::TryRecvError::Disconnected)
        ));
        assert!(!all.settle("a", 1, asks()));
        assert!(all.0.is_empty());
    }

    #[test]
    fn a_start_reopened_gives_way_to_the_new_one() {
        let mut all = Views(BTreeMap::new());
        let mut first = all.reserve("a", 1).unwrap();
        let mut second = all.reserve("a", 2).unwrap();
        assert!(called_off(&mut first));
        assert!(!called_off(&mut second));
        assert!(!all.settle("a", 1, asks()));
        assert!(all.settle("a", 2, asks()));
        // The first view's end leaves the second in place.
        assert!(!all.release("a", 1));
        assert!(all.asks("a").is_ok());
        assert!(all.release("a", 2));
        assert!(all.0.is_empty());
    }

    #[test]
    fn four_views_at_most_starts_included() {
        let mut all = Views(BTreeMap::new());
        let _starts: Vec<_> = (0..VIEWS_MAX as u64)
            .map(|g| all.reserve(&format!("v{g}"), g).unwrap())
            .collect();
        assert!(all.settle("v0", 0, asks()));
        assert_eq!(
            all.reserve("v9", 9).err().as_deref(),
            Some("4 vues ouvertes au plus")
        );
        // Reopening one replaces it, in its place.
        assert!(all.reserve("v1", 10).is_ok());
        drop(all.close("v2"));
        assert!(all.reserve("v9", 11).is_ok());
        assert_eq!(all.0.len(), VIEWS_MAX);
    }

    // ─── Real run, on the Mac ───────────────────────────────────────

    /// Claude's Chrome, `Profile 1`'s browser (Minifashion).
    const REAL_DEVICE: &str = "f583e94f-41c8-4543-b571-eff4ea656ac3";

    async fn next_event(
        rx: &mut mpsc::UnboundedReceiver<ViewEvent>,
        what: &str,
        wait: Duration,
        mut matches: impl FnMut(&ViewEvent) -> bool,
    ) -> Result<ViewEvent, String> {
        let deadline = tokio::time::Instant::now() + wait;
        loop {
            match tokio::time::timeout_at(deadline, rx.recv()).await {
                Ok(Some(event)) if matches(&event) => return Ok(event),
                Ok(Some(ViewEvent::Gone { reason })) => return Err(format!("gone: {reason}")),
                Ok(Some(_)) => {}
                Ok(None) => return Err("view ended".into()),
                Err(_) => return Err(format!("no {what} in {wait:?}")),
            }
        }
    }

    fn describe(event: &ViewEvent) -> String {
        match event {
            ViewEvent::Frame {
                data,
                width,
                height,
            } => {
                format!("frame {width}x{height}, {} KB", data.len() / 1024)
            }
            ViewEvent::Tabs { tabs, shown_tab_id } => format!(
                "tabs (shown {shown_tab_id}): {:?}",
                tabs.iter()
                    .map(|t| (t.tab_id, t.url.as_str()))
                    .collect::<Vec<_>>()
            ),
            ViewEvent::Gone { reason } => format!("gone: {reason}"),
        }
    }

    fn shown_of(event: &ViewEvent) -> Option<(i64, Vec<TabView>)> {
        match event {
            ViewEvent::Tabs { tabs, shown_tab_id } => Some((*shown_tab_id, tabs.clone())),
            _ => None,
        }
    }

    async fn real_steps(worker: &Cdp, window_id: i64) -> Result<(), String> {
        let (tx, mut rx) = mpsc::unbounded_channel();
        let emit: Sink = Arc::new(move |event| tx.send(event).map_err(|e| e.to_string()));
        let view = "real-test".to_owned();
        open(
            view.clone(),
            Browser::Claude(REAL_DEVICE.into()),
            (700, 500),
            Some(window_id),
            emit,
        )
        .await?;
        let first = next_event(&mut rx, "tabs", Duration::from_secs(5), |e| {
            shown_of(e).is_some()
        })
        .await?;
        println!("{}", describe(&first));
        let (shown, tabs) = shown_of(&first).unwrap_or_default();
        let frame = next_event(&mut rx, "frame", Duration::from_secs(5), |e| {
            matches!(e, ViewEvent::Frame { .. })
        })
        .await?;
        println!("{}", describe(&frame));

        let other = tabs
            .iter()
            .map(|t| t.tab_id)
            .find(|id| *id != shown)
            .ok_or("one tab only")?;
        ask(&view, Command::Select(other)).await?;
        let selected = next_event(&mut rx, "tabs after select", Duration::from_secs(5), |e| {
            shown_of(e).is_some_and(|(s, _)| s == other)
        })
        .await?;
        println!("select → {}", describe(&selected));
        let frame = next_event(&mut rx, "frame after select", Duration::from_secs(5), |e| {
            matches!(e, ViewEvent::Frame { .. })
        })
        .await?;
        println!("{}", describe(&frame));

        ask(&view, Command::Navigate(navigation_url("example.org")?)).await?;
        let navigated = next_event(
            &mut rx,
            "tabs after navigate",
            Duration::from_secs(10),
            |e| {
                shown_of(e).is_some_and(|(s, tabs)| {
                    tabs.iter()
                        .any(|t| t.tab_id == s && t.url.contains("example.org"))
                })
            },
        )
        .await?;
        println!("navigate → {}", describe(&navigated));

        ask(&view, Command::Resize(900, 600)).await?;
        let resized = next_event(&mut rx, "frame at 900 px", Duration::from_secs(5), |e| {
            matches!(e, ViewEvent::Frame { width: 900, .. })
        })
        .await?;
        println!("resize → {}", describe(&resized));
        let window = cdp::run(worker, WINDOW_JS, json!([window_id]))
            .await
            .map_err(String::from)?;
        println!("window now {}x{}", window["width"], window["height"]);

        // Typing and a click, read back from the page by a connection of
        // the test's own.
        let target = cdp::run(worker, TARGET_JS, json!([other]))
            .await
            .map_err(String::from)?;
        let page = Cdp::connect(
            &target.as_str().and_then(cdp::page_ws).ok_or("no target")?,
            Box::new(|_| {}),
        )
        .await?;
        cdp::evaluate(&page, "document.body.innerHTML = '<input id=t style=\"position:fixed;left:0;top:0;width:300px;height:40px\"><button id=b style=\"position:fixed;left:0;top:100px;width:200px;height:50px\" onclick=\"window.clicks=(window.clicks||0)+1\">b</button>'; document.getElementById('t').focus(); true".into())
            .await
            .map_err(String::from)?;
        let key = |action: KeyAction, key: &str, code: &str| {
            Command::Input(InputEvent::Key {
                action,
                key: key.into(),
                code: code.into(),
                modifiers: 0,
            })
        };
        for (k, c) in [("a", "KeyQ"), ("b", "KeyB"), ("Backspace", "Backspace")] {
            ask(&view, key(KeyAction::Down, k, c)).await?;
            ask(&view, key(KeyAction::Up, k, c)).await?;
        }
        ask(
            &view,
            Command::Input(InputEvent::Text {
                text: "é « » 👍".into(),
            }),
        )
        .await?;
        for action in [MouseAction::Down, MouseAction::Up] {
            let click = InputEvent::Mouse {
                action,
                x: 50.0,
                y: 120.0,
                button: MouseButton::Left,
                click_count: 1,
                modifiers: 0,
            };
            ask(&view, Command::Input(click)).await?;
        }
        tokio::time::sleep(Duration::from_millis(500)).await;
        let typed = cdp::evaluate(
            &page,
            "[document.getElementById('t').value, window.clicks || 0]".into(),
        )
        .await
        .map_err(String::from)?;
        println!("typed and clicked: {typed}");
        if typed != json!(["aé « » 👍", 1]) {
            return Err(format!("input: {typed}"));
        }
        drop(page);

        ask(&view, Command::CloseTab(other)).await?;
        let closed = next_event(&mut rx, "tabs after close", Duration::from_secs(5), |e| {
            shown_of(e).is_some_and(|(_, tabs)| !tabs.iter().any(|t| t.tab_id == other))
        })
        .await?;
        println!("close tab → {}", describe(&closed));
        close(&view);
        Ok(())
    }

    /// Manual: drives Claude's Chrome on the Mac in a window of its own,
    /// unfocused, then closes it. No other window is touched.
    /// `cargo test real_chrome_view -- --ignored --nocapture`
    #[test]
    #[ignore]
    fn real_chrome_view() {
        tauri::async_runtime::block_on(async {
            let ud = profiles::user_data_dir().unwrap();
            if !profiles::running(&ud) {
                profiles::launch(&ud, "Profile 1", None, "test").unwrap();
            }
            let (notes, _keep) = mpsc::unbounded_channel();
            let mut worker = None;
            for _ in 0..40 {
                if let Ok(found) =
                    find_worker(&Browser::Claude(REAL_DEVICE.into()), notes.clone()).await
                {
                    worker = Some(found);
                    break;
                }
                tokio::time::sleep(Duration::from_millis(500)).await;
            }
            let worker = worker.expect("no service worker for Profile 1");
            let created = cdp::run(
                &worker,
                "(urls) => chrome.windows.create({ focused: false, url: urls }).then((w) => w.id)",
                json!([["https://example.com/", "https://www.wikipedia.org/"]]),
            )
            .await
            .unwrap();
            let window_id = created.as_i64().unwrap();
            tokio::time::sleep(Duration::from_secs(2)).await;
            let result = real_steps(&worker, window_id).await;
            let removed = cdp::run(
                &worker,
                "(id) => chrome.windows.remove(id).then(() => true)",
                json!([window_id]),
            )
            .await;
            println!("window {window_id} removed: {removed:?}");
            result.unwrap();
        });
    }
}
