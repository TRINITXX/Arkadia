//! pc1's Chrome filmed for the Mac's app (lot 10 of `docs/portage-mac.md`).
//!
//! The Mac shows a pane's Chrome window of pc1 and types and clicks into it:
//! pc1 reserves the window (`chrome_view::reserve`: unowned, above every
//! window), lays it at the bottom-right of its main screen, films that part of
//! the screen (`chrome-mirror-frame`) and plays the Mac's input back with
//! `SendInput`. Someone at pc1 (input that is not ours) pauses it: the
//! window goes back to its pane. Commands come from the Mac's peer link only
//! (`remote::client::PEER_COMMANDS`, run as the hidden `peer` view).
//!
//! Windows only: on macOS the commands answer "unsupported".

use serde::{Deserialize, Serialize};
use tauri::AppHandle;

/// The longest side of a picture sent to the Mac, in pixels.
const MAX_EDGE: u32 = 2000;
/// JPEG quality of the pictures.
#[cfg_attr(not(windows), allow(dead_code))]
const JPEG_QUALITY: u8 = 70;
/// Without an `open` nor an input for that long, the mirror stops: the
/// Mac asks again every 10 s while its view shows.
#[cfg_attr(not(windows), allow(dead_code))]
const IDLE_STOP_MS: u64 = 30_000;
/// At most 15 pictures a second.
#[cfg_attr(not(windows), allow(dead_code))]
const FRAME_MS: u64 = 1000 / 15;
/// How often the filming checks that no window covers the filmed one.
#[cfg_attr(not(windows), allow(dead_code))]
const COVER_CHECK_MS: u64 = 500;
/// Our `SendInput`'s mark (`dwExtraInfo`): the hooks tell it from input
/// of someone at pc1 ("ARKM").
#[cfg_attr(not(windows), allow(dead_code))]
const INPUT_MARK: usize = 0x4152_4B4D;
/// A wheel notch (`WHEEL_DELTA`) scrolls about 100 CSS pixels in Chrome on
/// Windows (3 lines): the Mac's pixel deltas are brought back to notches.
#[cfg_attr(not(windows), allow(dead_code))]
const WHEEL_DELTA: f64 = 120.0;
#[cfg_attr(not(windows), allow(dead_code))]
const PIXELS_PER_NOTCH: f64 = 100.0;
/// A first `open` films only if nobody used pc1 for that long: else it
/// starts paused, « Reprendre la main » films it.
#[cfg_attr(not(windows), allow(dead_code))]
const LOCAL_QUIET_MS: u64 = 30_000;
/// Our `SendInput` updates pc1's last input time too (`GetLastInputInfo`,
/// measured 17/12): an input that soon after one of ours is ours.
#[cfg_attr(not(windows), allow(dead_code))]
const ECHO_MS: u64 = 300;
/// The tick count moves by 10 to 16 ms: an input of ours may read up to a
/// tick before we stamped it.
#[cfg_attr(not(windows), allow(dead_code))]
const TICK_SLACK_MS: u64 = 20;
/// A copy on pc1 goes to the Mac's clipboard only this soon after a copy
/// of the Mac's played on pc1 (`may_copy`).
#[cfg_attr(not(windows), allow(dead_code))]
const COPY_AFTER_INPUT_MS: u64 = 1_000;
/// The longest copy sent to the Mac, in UTF-8 bytes: a longer one stays on
/// pc1.
#[cfg_attr(not(windows), allow(dead_code))]
const COPY_MAX_BYTES: usize = 1024 * 1024;

#[cfg(not(windows))]
const UNSUPPORTED: &str = "unsupported";

/// One input of the Mac's view, as `client::check_mirror` let it through
/// (`ChromeMirrorInput` of `src/lib/remoteProtocol.ts`): `x`, `y` fractions
/// of the picture, `modifiers` Alt 1, Ctrl 2, Meta 4, Shift 8.
#[derive(Deserialize, Debug, Clone)]
#[serde(tag = "kind", rename_all = "lowercase")]
#[cfg_attr(not(windows), allow(dead_code))]
pub enum MirrorInput {
    Mouse {
        #[serde(rename = "type")]
        action: Press,
        x: f64,
        y: f64,
        button: Button,
        /// Windows counts double clicks itself, from the timing.
        #[serde(rename = "clickCount")]
        _click_count: u8,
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
        action: Press,
        code: String,
        key: String,
        modifiers: u8,
    },
    Text {
        text: String,
    },
}

#[derive(Deserialize, Debug, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Press {
    Move,
    Down,
    Up,
}

#[derive(Deserialize, Debug, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Button {
    Left,
    Right,
    Middle,
    None,
}

/// `chrome-mirror-frame`: `paneId` first, the relay reads it as a prefix
/// (`client::mirror_pane`) without parsing the picture.
#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(not(windows), allow(dead_code))]
struct MirrorFrame<'a> {
    pane_id: &'a str,
    data: String,
    width: u32,
    height: u32,
}

/// `chrome-mirror-state`.
#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(not(windows), allow(dead_code))]
struct MirrorState<'a> {
    pane_id: &'a str,
    state: &'a str,
}

/// `chrome-mirror-clipboard`: what the Mac copied in the filmed window
/// (`copy_for_mac`), for the Mac's clipboard.
#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(not(windows), allow(dead_code))]
struct MirrorClipboard<'a> {
    pane_id: &'a str,
    text: &'a str,
}

/// The mirror's state: filmed, or paused by someone at pc1.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[cfg_attr(not(windows), allow(dead_code))]
enum Phase {
    Live,
    Paused,
}

/// A rectangle in physical screen pixels.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
#[cfg_attr(not(windows), allow(dead_code))]
struct Rect {
    x: i32,
    y: i32,
    width: i32,
    height: i32,
}

#[cfg_attr(not(windows), allow(dead_code))]
impl Rect {
    fn right(&self) -> i32 {
        self.x + self.width
    }
    fn bottom(&self) -> i32 {
        self.y + self.height
    }
    fn intersect(&self, other: &Rect) -> Option<Rect> {
        let x = self.x.max(other.x);
        let y = self.y.max(other.y);
        let right = self.right().min(other.right());
        let bottom = self.bottom().min(other.bottom());
        (right > x && bottom > y).then_some(Rect {
            x,
            y,
            width: right - x,
            height: bottom - y,
        })
    }
}

/// The frame's invisible borders: the window rectangle minus the visible
/// one (`DWMWA_EXTENDED_FRAME_BOUNDS`), left, top, right, bottom.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
#[cfg_attr(not(windows), allow(dead_code))]
struct Margins {
    left: i32,
    top: i32,
    right: i32,
    bottom: i32,
}

// ---- Pure parts (tested on every system) ----------------------------------

#[cfg_attr(not(windows), allow(dead_code))]
fn scale(dip: i32, dpi: u32) -> i32 {
    dip * dpi.max(96) as i32 / 96
}

/// Where the window goes on the main screen: its visible frame at the
/// bottom-right of the work area `work`, `css` (the Mac view's size) × the
/// screen's scale, within the work area. Chrome keeps its menus, lists and
/// passwords' list within the work area: by that corner they open upward
/// or leftward, over the filmed rectangle. Returns the window rectangle
/// (`SetWindowPos`, invisible borders included).
#[cfg_attr(not(windows), allow(dead_code))]
fn placement(work: Rect, css: (u32, u32), dpi: u32, margins: Margins) -> Rect {
    let side = |css: u32, room: i32| {
        let px = (css as f64 * dpi.max(96) as f64 / 96.0).round() as i32;
        px.min(room).max(1)
    };
    let width = side(css.0, work.width);
    let height = side(css.1, work.height);
    Rect {
        x: work.right() - width - margins.left,
        y: work.bottom() - height - margins.top,
        width: width + margins.left + margins.right,
        height: height + margins.top + margins.bottom,
    }
}

/// The size of the picture sent for a capture of `width` × `height`: its
/// longest side at most `MAX_EDGE`.
#[cfg_attr(not(windows), allow(dead_code))]
fn sent_size(width: u32, height: u32) -> (u32, u32) {
    let edge = width.max(height);
    if edge <= MAX_EDGE {
        return (width, height);
    }
    let ratio = MAX_EDGE as f64 / edge as f64;
    let side = |v: u32| ((v as f64 * ratio).round() as u32).max(1);
    (side(width), side(height))
}

/// A capture's fingerprint: a picture goes to the Mac only when it changes.
#[cfg_attr(not(windows), allow(dead_code))]
fn fingerprint(width: u32, height: u32, pixels: &[u8]) -> u64 {
    use std::hash::{Hash, Hasher};
    let mut hasher = std::collections::hash_map::DefaultHasher::new();
    (width, height).hash(&mut hasher);
    pixels.hash(&mut hasher);
    hasher.finish()
}

/// The screen pixel under fractions `fx`, `fy` (0 to 1) of the picture of
/// `shot`, the rectangle it filmed.
#[cfg_attr(not(windows), allow(dead_code))]
fn picture_point(shot: Rect, fx: f64, fy: f64) -> (i32, i32) {
    let along = |start: i32, len: i32, f: f64| {
        let f = if f.is_finite() {
            f.clamp(0.0, 1.0)
        } else {
            0.0
        };
        start + ((f * len as f64).floor() as i32).min(len - 1).max(0)
    };
    (
        along(shot.x, shot.width, fx),
        along(shot.y, shot.height, fy),
    )
}

/// Pixel (`x`, `y`) in `SendInput`'s absolute coordinates over the virtual
/// desktop `desk` (`MOUSEEVENTF_VIRTUALDESK`, 0 to 65535 across it, from its
/// top-left, which is negative when a screen sits left of or above the main
/// one). Aimed at the pixel's center.
#[cfg_attr(not(windows), allow(dead_code))]
fn to_absolute(x: i32, y: i32, desk: Rect) -> (i32, i32) {
    let along = |v: i32, start: i32, len: i32| {
        let len = len.max(1) as f64;
        let n = ((v - start) as f64 + 0.5) * 65536.0 / len;
        (n.floor() as i32).clamp(0, 65535)
    };
    (along(x, desk.x, desk.width), along(y, desk.y, desk.height))
}

/// Whether pixel (`x`, `y`) is on the caption buttons (minimize, maximize,
/// close) of a window filmed at `shot` at `dpi`: the Mac's clicks there are
/// ignored (its view hides them).
#[cfg_attr(not(windows), allow(dead_code))]
fn on_caption_buttons(shot: Rect, dpi: u32, x: i32, y: i32) -> bool {
    use crate::chrome_view::{CAPTION_BUTTONS_DIP, CAPTION_HEIGHT_DIP};
    x >= shot.right() - scale(CAPTION_BUTTONS_DIP, dpi)
        && y < shot.y + scale(CAPTION_HEIGHT_DIP, dpi)
}

/// What the window at a screen point is, next to the filmed window (read
/// by the engine's `under`): its root (`GA_ROOT`) and that root's styles.
#[derive(Clone, Copy, Debug, Default)]
#[cfg_attr(not(windows), allow(dead_code))]
struct Under {
    /// The root is the filmed window.
    filmed: bool,
    /// The point's root owner (`GA_ROOTOWNER`) is the filmed window: a
    /// popup of its own (a menu, a list, the passwords' list).
    owned_by_filmed: bool,
    /// The root belongs to the filmed window's process.
    same_process: bool,
    /// The root has a caption (`WS_CAPTION`): a browser window.
    caption: bool,
    /// The root is a popup (`WS_POPUP`).
    popup: bool,
    /// The root has an owner, another window than the filmed one.
    owned: bool,
}

/// Whether the window at a point is the filmed window's: the window, a
/// popup it owns, or an unowned popup of its process (no caption), which
/// may be one of its own. Every Chrome profile runs in one browser process:
/// the process alone let in Alexis's own Chrome (another profile, captioned)
/// and the bubbles its windows own (measured 17/12).
#[cfg_attr(not(windows), allow(dead_code))]
fn belongs_to_filmed(under: Under) -> bool {
    if under.filmed || under.owned_by_filmed {
        return true;
    }
    under.same_process && under.popup && !under.caption && !under.owned
}

/// Whether input `pane` may reach the mirror (`mirror`: its pane and
/// phase): only the filmed pane's, only while it is filmed. Paused, the
/// window gave its place back: the input would go to pc1's foreground.
#[cfg_attr(not(windows), allow(dead_code))]
fn input_gate(mirror: Option<(&str, Phase)>, pane: &str) -> Result<(), &'static str> {
    match mirror {
        None => Err("no mirror"),
        Some((filmed, _)) if filmed != pane => Err("not the filmed pane"),
        Some((_, Phase::Paused)) => Err("paused"),
        Some((_, Phase::Live)) => Ok(()),
    }
}

/// Whether input `pane` may be played now: `input_gate`, and nobody used
/// pc1 since the mirror started (`local`, set by the hooks). Read before
/// the filmed window is given the foreground, and again before
/// `SendInput`: the input would go to what someone at pc1 just used.
#[cfg_attr(not(windows), allow(dead_code))]
fn play_gate(mirror: Option<(&str, Phase)>, pane: &str, local: bool) -> Result<(), &'static str> {
    if local {
        return Err("someone at pc1");
    }
    input_gate(mirror, pane)
}

/// Whether someone used pc1 lately: its last input (`input_at`, ours
/// included) less than `LOCAL_QUIET_MS` before `now`, and not the echo of
/// our last injection (`injected`: when it began, 0: never, and its last
/// sign, the latest of `SendInput`'s return and of its events the hooks
/// saw, a long paste's last one included). In ms of the same clock.
#[cfg_attr(not(windows), allow(dead_code))]
fn recent_local_input(now: u64, input_at: u64, injected: (u64, u64)) -> bool {
    local_input_within(now, input_at, injected, LOCAL_QUIET_MS)
}

/// `recent_local_input` over `quiet` ms.
#[cfg_attr(not(windows), allow(dead_code))]
fn local_input_within(now: u64, input_at: u64, injected: (u64, u64), quiet: u64) -> bool {
    local_idle(now, input_at, injected).is_some_and(|idle| idle < quiet)
}

/// How long ago someone used pc1, in ms (`recent_local_input`'s terms):
/// None when its last input is the echo of our injection, the real one
/// before it unknown.
#[cfg_attr(not(windows), allow(dead_code))]
fn local_idle(now: u64, input_at: u64, injected: (u64, u64)) -> Option<u64> {
    let (began, last) = injected;
    let echo =
        began != 0 && input_at + TICK_SLACK_MS >= began && input_at <= last.max(began) + ECHO_MS;
    (!echo).then(|| now.saturating_sub(input_at))
}

/// Whether a pause kept for a pane (taken on its window `paused_on`) still
/// holds: its window is still the pane's (`window`, None: none alive). A
/// window closed, or another one opened since, forgets it.
#[cfg_attr(not(windows), allow(dead_code))]
fn pause_holds(paused_on: isize, window: Option<isize>) -> bool {
    window == Some(paused_on)
}

/// Whether a start pauses instead: the hooks saw someone at pc1
/// (`detected`) while the previous mirror was filmed (`previous_live`),
/// before its capture thread could pause it. `resumed`: Alexis's own
/// « Reprendre la main » from the Mac, which takes it back anyway.
#[cfg_attr(not(windows), allow(dead_code))]
fn start_paused(detected: bool, previous_live: bool, resumed: bool) -> bool {
    detected && previous_live && !resumed
}

/// What `open` does for its pane.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[cfg_attr(not(windows), allow(dead_code))]
enum Opening {
    /// Filmed already (its window): laid again at the asked size.
    Relay(isize),
    /// Paused by someone at pc1: only « Reprendre la main » films it.
    Paused,
    /// Someone used pc1 lately: paused from the start.
    Lately,
    Start,
}

/// What `open` does: `filmed`, the pane's mirror (phase, window), None if
/// none is its; `paused`, a pause kept for the pane (`close` keeps it,
/// `resume` ends it, and its window's end: `pause_holds`); `lately`, whether someone used pc1 lately
/// (`recent_local_input`), asked only for a start.
#[cfg_attr(not(windows), allow(dead_code))]
fn opening(filmed: Option<(Phase, isize)>, paused: bool, lately: impl FnOnce() -> bool) -> Opening {
    match filmed {
        Some((Phase::Live, hwnd)) => Opening::Relay(hwnd),
        Some((Phase::Paused, _)) => Opening::Paused,
        None if paused => Opening::Paused,
        None if lately() => Opening::Lately,
        None => Opening::Start,
    }
}

/// The hooks' thread as the mirror's start sees it: one at most, even one
/// that has not answered in time.
#[derive(Debug, PartialEq, Eq)]
#[cfg_attr(not(windows), allow(dead_code))]
struct HookSlot {
    /// The thread that holds the hooks, 0: none.
    thread: u32,
    /// A thread started and has not answered yet (setting its hooks).
    pending: bool,
    /// Its start stopped waiting: it unhooks and ends once it answers.
    abandoned: bool,
}

#[cfg_attr(not(windows), allow(dead_code))]
impl HookSlot {
    const fn new() -> Self {
        HookSlot {
            thread: 0,
            pending: false,
            abandoned: false,
        }
    }

    /// Before starting a thread. Ok(true): start one; Ok(false): the hooks
    /// are on; Err: a thread started before never answered (no second one).
    fn begin(&mut self) -> Result<bool, &'static str> {
        if self.thread != 0 {
            return Ok(false);
        }
        if self.pending {
            return Err("hooks");
        }
        self.pending = true;
        self.abandoned = false;
        Ok(true)
    }

    /// The thread could not be started.
    fn not_started(&mut self) {
        self.pending = false;
    }

    /// Thread `id` answers, both hooks set or not (`hooked`). Whether it
    /// keeps them; false: it unhooks and ends.
    fn ready(&mut self, id: u32, hooked: bool) -> bool {
        self.pending = false;
        let keep = hooked && !self.abandoned;
        self.abandoned = false;
        if keep {
            self.thread = id;
        }
        keep
    }

    /// The start's wait ended (an answer, or the delay): whether the hooks
    /// are on. A thread still setting them is left to end by itself.
    fn settle(&mut self) -> bool {
        if self.thread != 0 {
            return true;
        }
        if self.pending {
            self.abandoned = true;
        }
        false
    }

    /// The hooks go off: the thread to stop, 0: none.
    fn take(&mut self) -> u32 {
        std::mem::take(&mut self.thread)
    }
}

/// Whether a hooked input is one of ours: injected, with our mark.
#[cfg_attr(not(windows), allow(dead_code))]
fn ours(injected: bool, extra: usize) -> bool {
    injected && extra == INPUT_MARK
}

/// A change of pc1's clipboard, as the capture thread sees it while it
/// films (`copy_for_mac`).
#[derive(Clone, Copy, Debug)]
#[cfg_attr(not(windows), allow(dead_code))]
struct ClipboardChange {
    /// The mirror is filmed for the capture's pane.
    live: bool,
    /// Ms since the Mac's last copy (`may_copy`) played on pc1 by this
    /// mirror (`Mirror::played_at`), None: none yet. Counted when the
    /// capture sees the change, not when it came.
    played_ago: Option<u64>,
    /// Someone used pc1 since the mirror started (`LOCAL_INPUT`).
    local: bool,
    /// The foreground window is the filmed window or one it owns
    /// (`GA_ROOTOWNER`, a Chrome menu). Every Chrome profile runs in one
    /// process: the owner's process alone cannot tell the filmed window
    /// from Alexis's own Chrome.
    foreground_filmed: bool,
    /// The clipboard's owner window belongs to the filmed window's process.
    owner_filmed: bool,
    /// The clipboard holds text (`CF_UNICODETEXT`).
    text: bool,
    /// The text's size in UTF-8 bytes, 0 before it is read.
    bytes: usize,
}

/// Whether a change of pc1's clipboard may be read for the Mac at all:
/// filmed, right after a copy of the Mac's, nobody at pc1 since, the
/// filmed window in front. Checked before the clipboard is even
/// opened: the fields it does not read are not known yet.
#[cfg_attr(not(windows), allow(dead_code))]
fn copy_gate(change: ClipboardChange) -> Result<(), &'static str> {
    if !change.live {
        return Err("not filmed");
    }
    if !change
        .played_ago
        .is_some_and(|ago| ago < COPY_AFTER_INPUT_MS)
    {
        return Err("no copy of the Mac's lately");
    }
    if change.local {
        return Err("someone at pc1");
    }
    if !change.foreground_filmed {
        return Err("the filmed window not in front");
    }
    Ok(())
}

/// Whether a change of pc1's clipboard goes to the Mac's: `copy_gate`, a
/// copy of Chrome's process, text of `COPY_MAX_BYTES` at most. pc1's
/// clipboard often holds private things (a password Alexis copied): it
/// leaves on no other occasion, never at an open or a resume. Limit: any
/// window of that process writing within `COPY_AFTER_INPUT_MS` of a copy
/// of the Mac's (a page driven by CDP, an extension) passes too.
#[cfg_attr(not(windows), allow(dead_code))]
fn copy_for_mac(change: ClipboardChange) -> Result<(), &'static str> {
    copy_gate(change)?;
    if !change.owner_filmed {
        return Err("not the filmed Chrome's copy");
    }
    if !change.text {
        return Err("no text");
    }
    if change.bytes > COPY_MAX_BYTES {
        return Err("too long");
    }
    Ok(())
}

/// Whether an input of the Mac's may copy in the filmed Chrome: Cmd (or
/// Ctrl) + C or X, or a left click released (Chrome's « Copier », a page's
/// copy button). Only such an input lets the clipboard's next change go
/// to the Mac (`copy_for_mac`): a move, the wheel, other keys or a paste's
/// text never do.
#[cfg_attr(not(windows), allow(dead_code))]
fn may_copy(input: &MirrorInput) -> bool {
    match input {
        MirrorInput::Key {
            action: Press::Down,
            code,
            key,
            modifiers,
        } => modifiers & (2 | 4) != 0 && matches!(virtual_key(code, key), Some((0x43 | 0x58, _))),
        MirrorInput::Mouse {
            action: Press::Up,
            button: Button::Left,
            ..
        } => true,
        _ => false,
    }
}

const VK_SHIFT: u16 = 0x10;
const VK_CONTROL: u16 = 0x11;
const VK_MENU: u16 = 0x12;
#[cfg_attr(not(windows), allow(dead_code))]
const VK_RETURN: u16 = 0x0D;

/// The keys held around a key or a click for `modifiers` (Alt 1, Ctrl 2,
/// Meta 4, Shift 8): the Mac's Cmd is Ctrl.
#[cfg_attr(not(windows), allow(dead_code))]
fn modifier_keys(modifiers: u8) -> Vec<u16> {
    let mut keys = Vec::new();
    if modifiers & (2 | 4) != 0 {
        keys.push(VK_CONTROL);
    }
    if modifiers & 1 != 0 {
        keys.push(VK_MENU);
    }
    if modifiers & 8 != 0 {
        keys.push(VK_SHIFT);
    }
    keys
}

/// The virtual key of a key of the Mac (`KeyboardEvent.code`, `.key`), and
/// whether it is an extended key. A letter comes from `key`: a shortcut
/// keeps its letter whatever the keyboard (Cmd+A on an AZERTY Mac is code
/// `KeyQ`, key `a`). Modifier keys give none: `modifiers` carries them.
#[cfg_attr(not(windows), allow(dead_code))]
fn virtual_key(code: &str, key: &str) -> Option<(u16, bool)> {
    let mut chars = key.chars();
    if let (Some(c), None) = (chars.next(), chars.next()) {
        if c.is_ascii_alphabetic() {
            return Some((c.to_ascii_uppercase() as u16, false));
        }
    }
    if let Some(letter) = code.strip_prefix("Key") {
        let mut l = letter.chars();
        if let (Some(c), None) = (l.next(), l.next()) {
            if c.is_ascii_uppercase() {
                return Some((c as u16, false));
            }
        }
    }
    if let Some(digit) = code.strip_prefix("Digit") {
        if let Ok(d @ 0..=9) = digit.parse::<u16>() {
            return Some((0x30 + d, false));
        }
    }
    if let Some(digit) = code.strip_prefix("Numpad") {
        if let Ok(d @ 0..=9) = digit.parse::<u16>() {
            return Some((0x60 + d, false));
        }
    }
    if let Some(n) = code.strip_prefix('F') {
        if let Ok(n @ 1..=24) = n.parse::<u16>() {
            return Some((0x70 + n - 1, false));
        }
    }
    let (vk, extended) = match code {
        "Enter" => (VK_RETURN, false),
        "NumpadEnter" => (VK_RETURN, true),
        "Escape" => (0x1B, false),
        "Backspace" => (0x08, false),
        "Tab" => (0x09, false),
        "Space" => (0x20, false),
        "CapsLock" => (0x14, false),
        "PageUp" => (0x21, true),
        "PageDown" => (0x22, true),
        "End" => (0x23, true),
        "Home" => (0x24, true),
        "ArrowLeft" => (0x25, true),
        "ArrowUp" => (0x26, true),
        "ArrowRight" => (0x27, true),
        "ArrowDown" => (0x28, true),
        "Insert" => (0x2D, true),
        "Delete" => (0x2E, true),
        "ContextMenu" => (0x5D, true),
        "NumpadMultiply" => (0x6A, false),
        "NumpadAdd" => (0x6B, false),
        "NumpadSubtract" => (0x6D, false),
        "NumpadDecimal" => (0x6E, false),
        "NumpadDivide" => (0x6F, true),
        "Semicolon" => (0xBA, false),
        "Equal" => (0xBB, false),
        "Comma" => (0xBC, false),
        "Minus" => (0xBD, false),
        "Period" => (0xBE, false),
        "Slash" => (0xBF, false),
        "Backquote" => (0xC0, false),
        "BracketLeft" => (0xDB, false),
        "Backslash" => (0xDC, false),
        "BracketRight" => (0xDD, false),
        "Quote" => (0xDE, false),
        "IntlBackslash" => (0xE2, false),
        _ => return None,
    };
    Some((vk, extended))
}

/// One keystroke of a typed text: a UTF-16 unit (`KEYEVENTF_UNICODE`), or a
/// line break.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[cfg_attr(not(windows), allow(dead_code))]
enum Stroke {
    Unit(u16),
    LineBreak,
}

/// The keystrokes of `text` (the Mac's paste): UTF-16 units, a character
/// outside the basic plane as its two surrogates; a line break (`\r\n`,
/// `\n`, `\r`) as one stroke, typed Shift+Enter (a new line in a chat box,
/// never a send).
#[cfg_attr(not(windows), allow(dead_code))]
fn text_strokes(text: &str) -> Vec<Stroke> {
    let mut out = Vec::new();
    let mut chars = text.chars().peekable();
    while let Some(c) = chars.next() {
        match c {
            '\r' => {
                if chars.peek() == Some(&'\n') {
                    chars.next();
                }
                out.push(Stroke::LineBreak);
            }
            '\n' => out.push(Stroke::LineBreak),
            c => {
                let mut units = [0u16; 2];
                out.extend(c.encode_utf16(&mut units).iter().map(|u| Stroke::Unit(*u)));
            }
        }
    }
    out
}

/// The wheel's step for a browser delta of `pixels`, in `WHEEL_DELTA`
/// units; `rest` keeps what a whole unit did not take (a trackpad sends
/// many small deltas).
#[cfg_attr(not(windows), allow(dead_code))]
fn wheel_units(pixels: f64, rest: &mut f64) -> i32 {
    let pixels = if pixels.is_finite() { pixels } else { 0.0 };
    let total = pixels * WHEEL_DELTA / PIXELS_PER_NOTCH + *rest;
    let units = total.trunc();
    *rest = total - units;
    units.clamp(i32::MIN as f64, i32::MAX as f64) as i32
}

/// The start of a pane id, enough to follow it in the log.
#[cfg_attr(not(windows), allow(dead_code))]
fn short(id: &str) -> &str {
    id.get(..8).unwrap_or(id)
}

#[cfg_attr(not(windows), allow(dead_code))]
fn log(msg: &str) {
    crate::popup::log_line(&format!("[mirror] {msg}"));
}

// ---- Commands (the Mac's peer link) ---------------------------------------

/// Only the Mac's peer link runs these (the hidden `peer` view,
/// `client::PEER_LABEL`): the relay already refuses them to anyone else.
fn from_mac(webview: &tauri::Webview) -> Result<(), String> {
    if webview.label() == crate::remote::client::PEER_LABEL {
        Ok(())
    } else {
        Err("the Chrome mirror is the Mac's alone".into())
    }
}

/// Films pane `pane_id`'s Chrome window for the Mac, its view `width` ×
/// `height` CSS pixels. Asked again every 10 s while the Mac's view shows.
/// Ok: the mirror's state (`live`, `paused-local`); Err: the refusal, also
/// sent as `chrome-mirror-state`.
#[tauri::command]
pub async fn chrome_mirror_open(
    app: AppHandle,
    webview: tauri::Webview,
    pane_id: String,
    width: u32,
    height: u32,
) -> Result<String, String> {
    from_mac(&webview)?;
    #[cfg(windows)]
    {
        blocking(move || engine::open(&app, &pane_id, (width, height))).await
    }
    #[cfg(not(windows))]
    {
        let _ = (app, pane_id, width, height);
        Err(UNSUPPORTED.into())
    }
}

/// Stops filming pane `pane_id` (the Mac's view is hidden).
#[tauri::command]
pub async fn chrome_mirror_close(
    app: AppHandle,
    webview: tauri::Webview,
    pane_id: String,
) -> Result<String, String> {
    from_mac(&webview)?;
    #[cfg(windows)]
    {
        blocking(move || engine::close(&app, &pane_id)).await
    }
    #[cfg(not(windows))]
    {
        let _ = (app, pane_id);
        Err(UNSUPPORTED.into())
    }
}

/// Takes the mirror back after a pause (« Reprendre la main » on the Mac):
/// the same checks as `open`.
#[tauri::command]
pub async fn chrome_mirror_resume(
    app: AppHandle,
    webview: tauri::Webview,
    pane_id: String,
) -> Result<String, String> {
    from_mac(&webview)?;
    #[cfg(windows)]
    {
        blocking(move || engine::resume(&app, &pane_id)).await
    }
    #[cfg(not(windows))]
    {
        let _ = (app, pane_id);
        Err(UNSUPPORTED.into())
    }
}

/// Plays one input of the Mac into the filmed window. Refused unless pane
/// `pane_id` is filmed now; played in arrival order on the input thread.
#[tauri::command]
pub async fn chrome_mirror_input(
    webview: tauri::Webview,
    pane_id: String,
    input: MirrorInput,
) -> Result<(), String> {
    from_mac(&webview)?;
    #[cfg(windows)]
    {
        engine::input(pane_id, input)
    }
    #[cfg(not(windows))]
    {
        let _ = (pane_id, input);
        Err(UNSUPPORTED.into())
    }
}

/// How long since someone used pc1's keyboard or mouse
/// (`remote::pc1_presence`), our replays of the Mac's input aside. None:
/// its session locked, its input unread, or its last input such a replay.
/// The Mac's side is `remote::mac_presence`.
pub fn pc1_idle() -> Option<std::time::Duration> {
    #[cfg(windows)]
    {
        engine::pc1_idle()
    }
    #[cfg(not(windows))]
    {
        None
    }
}

/// Arkadia quits: the capture and the hooks stop (`chrome_view::on_exit`
/// closes the window itself).
pub fn on_exit() {
    #[cfg(windows)]
    engine::on_exit();
}

#[cfg(windows)]
async fn blocking(
    work: impl FnOnce() -> Result<String, String> + Send + 'static,
) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(work)
        .await
        .map_err(|e| e.to_string())?
}

// ---- The engine (Windows) -------------------------------------------------

#[cfg(windows)]
mod engine {
    use super::{
        belongs_to_filmed, copy_for_mac, copy_gate, fingerprint, input_gate, local_idle, log,
        may_copy, modifier_keys, on_caption_buttons, opening, ours, pause_holds, picture_point,
        placement, play_gate, recent_local_input, sent_size, short, start_paused, text_strokes,
        to_absolute, virtual_key, wheel_units, Button, ClipboardChange, HookSlot, Margins,
        MirrorClipboard, MirrorFrame, MirrorInput, MirrorState, Opening, Phase, Press, Rect,
        Stroke, Under, COPY_MAX_BYTES, COVER_CHECK_MS, FRAME_MS, IDLE_STOP_MS, INPUT_MARK,
        JPEG_QUALITY, VK_RETURN, VK_SHIFT,
    };
    use crate::chrome_view;
    use base64::Engine as _;
    use parking_lot::Mutex;
    use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
    use std::sync::{mpsc, Arc, OnceLock};
    use tauri::{AppHandle, Emitter};
    use windows::core::PWSTR;
    use windows::Win32::Foundation::{
        CloseHandle, HANDLE, HGLOBAL, HWND, LPARAM, LRESULT, POINT, RECT, WPARAM,
    };
    use windows::Win32::Graphics::Dwm::{DwmGetWindowAttribute, DWMWA_EXTENDED_FRAME_BOUNDS};
    use windows::Win32::Graphics::Gdi::{
        GetMonitorInfoW, MonitorFromPoint, MONITORINFO, MONITOR_DEFAULTTOPRIMARY,
    };
    use windows::Win32::System::DataExchange::{
        CloseClipboard, GetClipboardData, GetClipboardOwner, GetClipboardSequenceNumber,
        IsClipboardFormatAvailable, OpenClipboard,
    };
    use windows::Win32::System::LibraryLoader::GetModuleHandleW;
    use windows::Win32::System::Memory::{GlobalLock, GlobalSize, GlobalUnlock};
    use windows::Win32::System::StationsAndDesktops::{
        CloseDesktop, GetUserObjectInformationW, OpenInputDesktop, DESKTOP_CONTROL_FLAGS,
        DESKTOP_READOBJECTS, UOI_NAME,
    };
    use windows::Win32::System::SystemInformation::{GetTickCount, GetTickCount64};
    use windows::Win32::System::Threading::{
        AttachThreadInput, GetCurrentThreadId, OpenProcess, QueryFullProcessImageNameW,
        PROCESS_NAME_WIN32, PROCESS_QUERY_LIMITED_INFORMATION,
    };
    use windows::Win32::UI::HiDpi::{GetDpiForMonitor, MDT_EFFECTIVE_DPI};
    use windows::Win32::UI::Input::KeyboardAndMouse::{
        GetLastInputInfo, MapVirtualKeyW, SendInput, INPUT, INPUT_0, INPUT_KEYBOARD, INPUT_MOUSE,
        KEYBDINPUT, KEYBD_EVENT_FLAGS, KEYEVENTF_EXTENDEDKEY, KEYEVENTF_KEYUP, KEYEVENTF_UNICODE,
        LASTINPUTINFO, MAPVK_VK_TO_VSC, MOUSEEVENTF_ABSOLUTE, MOUSEEVENTF_HWHEEL,
        MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP, MOUSEEVENTF_MIDDLEDOWN, MOUSEEVENTF_MIDDLEUP,
        MOUSEEVENTF_MOVE, MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_RIGHTUP, MOUSEEVENTF_VIRTUALDESK,
        MOUSEEVENTF_WHEEL, MOUSEINPUT, MOUSE_EVENT_FLAGS, VIRTUAL_KEY,
    };
    use windows::Win32::UI::WindowsAndMessaging::{
        CallNextHookEx, GetAncestor, GetClassNameW, GetForegroundWindow, GetMessageW,
        GetSystemMetrics, GetWindowLongPtrW, GetWindowRect, GetWindowThreadProcessId, IsIconic,
        IsWindow, IsZoomed, PeekMessageW, PostMessageW, PostThreadMessageW, SetForegroundWindow,
        SetWindowPos, SetWindowsHookExW, ShowWindow, UnhookWindowsHookEx, WindowFromPoint, GA_ROOT,
        GA_ROOTOWNER, GWL_EXSTYLE, GWL_STYLE, HWND_TOPMOST, KBDLLHOOKSTRUCT, LLKHF_INJECTED,
        LLMHF_INJECTED, MSG, MSLLHOOKSTRUCT, PM_NOREMOVE, SC_RESTORE, SM_CXVIRTUALSCREEN,
        SM_CYVIRTUALSCREEN, SM_XVIRTUALSCREEN, SM_YVIRTUALSCREEN, SWP_ASYNCWINDOWPOS,
        SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE, SWP_NOZORDER, SW_SHOWNOACTIVATE, WH_KEYBOARD_LL,
        WH_MOUSE_LL, WM_QUIT, WM_SYSCOMMAND, WS_CAPTION, WS_EX_TOPMOST, WS_POPUP,
    };

    /// The mirror, filmed or paused. One at a time.
    struct Mirror {
        pane_id: String,
        hwnd: isize,
        phase: Phase,
        /// The Mac view's size, CSS pixels.
        css: (u32, u32),
        /// The main screen's dpi, where the window lies.
        dpi: u32,
        /// The rectangle of the last picture sent: where the Mac's
        /// fractions land. None until one is sent.
        shot: Option<Rect>,
        /// The capture thread's flag, while filmed.
        run: Option<Arc<AtomicBool>>,
        /// Buttons (`Button` as bits) and keys we pressed and not released.
        held_buttons: u8,
        held_keys: Vec<(u16, bool)>,
        wheel_rest: (f64, f64),
        /// The last click or wheel was refused (`may_land`): a burst of
        /// refusals is logged once.
        refused: bool,
        /// When the Mac's last copy (`may_copy`) was played (`now_ms`), 0:
        /// none since this mirror was filmed. A copy goes to the Mac only
        /// right after one (`copy_for_mac`).
        played_at: u64,
    }

    static MIRROR: Mutex<Option<Mirror>> = Mutex::new(None);
    /// Open, resume, close, pause and stop, one at a time.
    static OPS: Mutex<()> = Mutex::new(());
    /// When the Mac last asked (`open`, `resume`, an input), in ms.
    static LAST_ASKED: AtomicU64 = AtomicU64::new(0);
    /// Set by the hooks: someone at pc1 used its mouse or keyboard.
    static LOCAL_INPUT: AtomicBool = AtomicBool::new(false);
    /// The hooks' thread (`hooks_on`).
    static HOOKS: Mutex<HookSlot> = Mutex::new(HookSlot::new());
    /// When our last injection began (`deliver`), in ms, 0: never.
    static INJECTION_BEGAN: AtomicU64 = AtomicU64::new(0);
    /// Our last injection's last sign, in ms: `SendInput`'s return, or the
    /// latest of its events the hooks saw (a long paste ends well after it
    /// began). Only grows.
    static LAST_INJECTED: AtomicU64 = AtomicU64::new(0);
    /// Panes paused by someone at pc1, with their view's size and their
    /// window: kept past a `close` (the Mac switching tabs, its window
    /// hidden), ended by `resume`, or by `open` once the window is gone or
    /// replaced (`pause_holds`).
    static PAUSED: Mutex<Vec<(String, (u32, u32), isize)>> = Mutex::new(Vec::new());
    static INPUTS: OnceLock<mpsc::Sender<(String, MirrorInput)>> = OnceLock::new();

    fn now_ms() -> u64 {
        // SAFETY: plain read.
        unsafe { GetTickCount64() }
    }

    fn touch() {
        LAST_ASKED.store(now_ms(), Ordering::SeqCst);
    }

    /// A tick of `GetTickCount` (an input's time) on `now_ms`'s clock.
    fn tick_ms(tick: u32) -> u64 {
        // SAFETY: plain read.
        let current = unsafe { GetTickCount() };
        // Both counts are the same clock's, the short one wraps.
        now_ms().saturating_sub(u64::from(current.wrapping_sub(tick)))
    }

    fn hold_pause(pane_id: &str, css: (u32, u32), hwnd: isize) {
        let mut paused = PAUSED.lock();
        paused.retain(|(id, _, _)| id != pane_id);
        paused.push((pane_id.to_string(), css, hwnd));
    }

    /// The window pane `pane_id`'s pause was taken on, if it is paused.
    fn paused_window(pane_id: &str) -> Option<isize> {
        PAUSED
            .lock()
            .iter()
            .find(|(id, _, _)| id == pane_id)
            .map(|(_, _, hwnd)| *hwnd)
    }

    /// Ends pane `pane_id`'s pause: its view's size, if it was paused.
    fn forget_pause(pane_id: &str) -> Option<(u32, u32)> {
        let mut paused = PAUSED.lock();
        let i = paused.iter().position(|(id, _, _)| id == pane_id)?;
        Some(paused.remove(i).1)
    }

    /// Whether someone used pc1 lately (`recent_local_input`). Unread: as
    /// if so, the mirror starts paused.
    fn local_input_lately() -> bool {
        let mut info = LASTINPUTINFO {
            cbSize: std::mem::size_of::<LASTINPUTINFO>() as u32,
            dwTime: 0,
        };
        // SAFETY: a plain read, `info` sized for the call.
        if !unsafe { GetLastInputInfo(&mut info) }.as_bool() {
            return true;
        }
        let input_at = tick_ms(info.dwTime);
        let injected = (
            INJECTION_BEGAN.load(Ordering::SeqCst),
            LAST_INJECTED.load(Ordering::SeqCst),
        );
        recent_local_input(now_ms(), input_at, injected)
    }

    /// `super::pc1_idle`. Unread input: nobody, the Mac rings its own.
    pub(super) fn pc1_idle() -> Option<std::time::Duration> {
        if locked() {
            return None;
        }
        let mut info = LASTINPUTINFO {
            cbSize: std::mem::size_of::<LASTINPUTINFO>() as u32,
            dwTime: 0,
        };
        // SAFETY: a plain read, `info` sized for the call.
        if !unsafe { GetLastInputInfo(&mut info) }.as_bool() {
            return None;
        }
        let injected = (
            INJECTION_BEGAN.load(Ordering::SeqCst),
            LAST_INJECTED.load(Ordering::SeqCst),
        );
        local_idle(now_ms(), tick_ms(info.dwTime), injected).map(std::time::Duration::from_millis)
    }

    fn emit_state(app: &AppHandle, pane_id: &str, state: &str) {
        let _ = app.emit("chrome-mirror-state", MirrorState { pane_id, state });
    }

    /// Why the mirror may not run now (the state sent to the Mac).
    fn refusal() -> Option<&'static str> {
        if !crate::remote::mac::present_now() {
            Some("mac-absent")
        } else if locked() {
            Some("locked")
        } else {
            None
        }
    }

    /// Whether pc1's session is locked: the input desktop is not ours
    /// ("Default"). The lock screen and UAC's secure desktop ("Winlogon")
    /// cannot even be opened by Arkadia: locked too, in doubt.
    fn locked() -> bool {
        // SAFETY: a desktop handle opened, read and closed here.
        unsafe {
            let Ok(desk) = OpenInputDesktop(DESKTOP_CONTROL_FLAGS(0), false, DESKTOP_READOBJECTS)
            else {
                return true;
            };
            let mut name = [0u16; 64];
            let mut needed = 0u32;
            let read = GetUserObjectInformationW(
                HANDLE(desk.0),
                UOI_NAME,
                Some(name.as_mut_ptr().cast()),
                std::mem::size_of_val(&name) as u32,
                Some(&mut needed),
            );
            let _ = CloseDesktop(desk);
            if read.is_err() {
                return true;
            }
            let len = name.iter().position(|c| *c == 0).unwrap_or(name.len());
            !String::from_utf16_lossy(&name[..len]).eq_ignore_ascii_case("Default")
        }
    }

    /// Refuses with `state`: whatever runs stops (pc1 locked or Alexis
    /// away from the Mac), the Mac hears it for `pane_id`.
    fn refuse(app: &AppHandle, pane_id: &str, state: &'static str) -> Result<String, String> {
        stop(app, &format!("refused: {state}"), Some(pane_id));
        log(&format!("pane {}: refused, {state}", short(pane_id)));
        emit_state(app, pane_id, state);
        Err(state.to_string())
    }

    pub(super) fn open(app: &AppHandle, pane_id: &str, css: (u32, u32)) -> Result<String, String> {
        let css = (css.0.clamp(100, 4000), css.1.clamp(100, 4000));
        let _ops = OPS.lock();
        touch();
        if let Some(state) = refusal() {
            return refuse(app, pane_id, state);
        }
        // A pause is its window's: gone or replaced since, it is forgotten
        // and the open goes on as any other (`lately` included).
        let window = chrome_view::pane_window(app, pane_id);
        let mut current = MIRROR
            .lock()
            .as_ref()
            .filter(|m| m.pane_id == pane_id)
            .map(|m| (m.phase, m.hwnd));
        if let Some((Phase::Paused, hwnd)) = current {
            if !pause_holds(hwnd, window) {
                stop(app, "its window gone or replaced while paused", Some(pane_id));
                current = None;
            }
        }
        let paused = match paused_window(pane_id) {
            Some(hwnd) if pause_holds(hwnd, window) => true,
            Some(_) => {
                forget_pause(pane_id);
                log(&format!(
                    "pane {}: pause forgotten, its window gone or replaced",
                    short(pane_id)
                ));
                false
            }
            None => false,
        };
        match opening(current, paused, local_input_lately) {
            // Asked again: the size alone, if it changed (or the window
            // moved).
            Opening::Relay(hwnd) => {
                let dpi = lay(hwnd, css);
                if let Some(m) = MIRROR.lock().as_mut() {
                    m.css = css;
                    m.dpi = dpi;
                }
                emit_state(app, pane_id, "live");
                Ok("live".into())
            }
            // Only « Reprendre la main » takes it back, even after a
            // `close`. Nothing reserved meanwhile.
            Opening::Paused => {
                emit_state(app, pane_id, "paused-local");
                Ok("paused-local".into())
            }
            // Someone is at pc1, or was a moment ago: not taken from them.
            // No window: said here, never through `start`, which would film
            // a window registered in between, over that person.
            Opening::Lately => {
                let Some(hwnd) = window else {
                    // As `start` says it: another pane's mirror goes on.
                    log(&format!("pane {}: refused, no Chrome window", short(pane_id)));
                    emit_state(app, pane_id, "no-window");
                    return Err("no-window".into());
                };
                hold_pause(pane_id, css, hwnd);
                log(&format!(
                    "pane {}: paused at the start, someone used pc1 lately",
                    short(pane_id)
                ));
                emit_state(app, pane_id, "paused-local");
                Ok("paused-local".into())
            }
            Opening::Start => start(app, pane_id, css, false),
        }
    }

    pub(super) fn resume(app: &AppHandle, pane_id: &str) -> Result<String, String> {
        let _ops = OPS.lock();
        touch();
        if let Some(state) = refusal() {
            return refuse(app, pane_id, state);
        }
        let current = MIRROR
            .lock()
            .as_ref()
            .filter(|m| m.pane_id == pane_id)
            .map(|m| (m.phase, m.css));
        if let Some((Phase::Live, _)) = current {
            emit_state(app, pane_id, "live");
            return Ok("live".into());
        }
        // Alexis's own call from the Mac: no check of pc1's last input.
        match forget_pause(pane_id).or(current.map(|(_, css)| css)) {
            Some(css) => start(app, pane_id, css, true),
            None => {
                emit_state(app, pane_id, "closed");
                Err("closed".into())
            }
        }
    }

    /// The Mac's view is hidden. A pause stays (`PAUSED`).
    pub(super) fn close(app: &AppHandle, pane_id: &str) -> Result<String, String> {
        let _ops = OPS.lock();
        let filmed = MIRROR.lock().as_ref().is_some_and(|m| m.pane_id == pane_id);
        if filmed {
            stop(app, "closed by the Mac", Some(pane_id));
        }
        emit_state(app, pane_id, "closed");
        Ok("closed".into())
    }

    /// Reserves pane `pane_id`'s window, lays it and films it. `resumed`:
    /// asked by « Reprendre la main ». The caller holds `OPS`.
    fn start(
        app: &AppHandle,
        pane_id: &str,
        css: (u32, u32),
        resumed: bool,
    ) -> Result<String, String> {
        let Some(window) = chrome_view::pane_window(app, pane_id) else {
            log(&format!(
                "pane {}: refused, no Chrome window",
                short(pane_id)
            ));
            emit_state(app, pane_id, "no-window");
            return Err("no-window".into());
        };
        // Another pane's mirror ends: `reserve` gives its window back.
        let previous = MIRROR.lock().take();
        let previous_live = previous.as_ref().is_some_and(|m| m.phase == Phase::Live);
        if let Some(old) = &previous {
            end_capture(old);
            if old.pane_id != pane_id {
                log(&format!(
                    "pane {}: closed, pane {} opened",
                    short(&old.pane_id),
                    short(pane_id)
                ));
                emit_state(app, &old.pane_id, "closed");
            }
        }
        // The hooks first: without them nobody at pc1 would pause the
        // mirror, and it does not start (the Mac: « pc1 ne répond pas »).
        // Neither the reserve nor the lay below injects input. Someone at
        // pc1 the previous mirror's capture thread had no time to see
        // pauses this one from the start, unless Alexis resumes it.
        let detected = LOCAL_INPUT.swap(false, Ordering::SeqCst);
        if start_paused(detected, previous_live, resumed) {
            // The reserve still holds the previous window.
            chrome_view::unreserve(app);
            hold_pause(pane_id, css, window);
            log(&format!(
                "pane {}: paused at the start, someone used pc1 meanwhile",
                short(pane_id)
            ));
            emit_state(app, pane_id, "paused-local");
            return Ok("paused-local".into());
        }
        if !hooks_on() {
            // The reserve still holds the previous window, if filmed.
            if previous_live {
                chrome_view::unreserve(app);
            }
            log(&format!("pane {}: refused, hooks not set", short(pane_id)));
            emit_state(app, pane_id, "hooks");
            return Err("hooks".into());
        }
        let hwnd = match chrome_view::reserve(app, pane_id) {
            Ok(hwnd) => hwnd,
            Err(e) => {
                hooks_off();
                // The reserve still holds the previous window, if filmed.
                if previous_live {
                    chrome_view::unreserve(app);
                }
                log(&format!("pane {}: refused, reserve: {e}", short(pane_id)));
                emit_state(app, pane_id, "no-window");
                return Err("no-window".into());
            }
        };
        let dpi = lay(hwnd, css);
        let run = Arc::new(AtomicBool::new(true));
        *MIRROR.lock() = Some(Mirror {
            pane_id: pane_id.to_string(),
            hwnd,
            phase: Phase::Live,
            css,
            dpi,
            shot: None,
            run: Some(run.clone()),
            held_buttons: 0,
            held_keys: Vec::new(),
            wheel_rest: (0.0, 0.0),
            refused: false,
            played_at: 0,
        });
        let worker = app.clone();
        let pane = pane_id.to_string();
        let spawned = std::thread::Builder::new()
            .name("chrome-mirror".into())
            .spawn(move || film(worker, pane, hwnd, run));
        if let Err(e) = spawned {
            stop(app, &format!("no capture thread: {e}"), None);
            emit_state(app, pane_id, "closed");
            return Err("closed".into());
        }
        log(&format!(
            "pane {}: filmed for the Mac, {}x{} CSS px at {dpi} dpi",
            short(pane_id),
            css.0,
            css.1
        ));
        emit_state(app, pane_id, "live");
        Ok("live".into())
    }

    /// Stops the capture of `mirror` and releases what it pressed. The
    /// window stays reserved.
    fn end_capture(mirror: &Mirror) {
        if let Some(run) = &mirror.run {
            run.store(false, Ordering::SeqCst);
        }
        release_held(mirror);
        hooks_off();
    }

    /// Ends the mirror, whatever its phase: the window goes back to its
    /// pane (`unreserve`) if filmed. `closed` goes to the Mac unless the
    /// caller tells it itself (`told`: the pane it answers for). The
    /// caller holds `OPS`.
    fn stop(app: &AppHandle, why: &str, told: Option<&str>) {
        let Some(mirror) = MIRROR.lock().take() else {
            return;
        };
        end_capture(&mirror);
        if mirror.phase == Phase::Live && chrome_view::reserved_window() == Some(mirror.hwnd) {
            chrome_view::unreserve(app);
        }
        log(&format!("pane {}: stopped, {why}", short(&mirror.pane_id)));
        if told != Some(mirror.pane_id.as_str()) {
            emit_state(app, &mirror.pane_id, "closed");
        }
    }

    /// The capture thread `run` ends the mirror itself, if still its own.
    fn stop_from_film(app: &AppHandle, run: &Arc<AtomicBool>, why: &str) {
        let _ops = OPS.lock();
        if is_current(run) {
            stop(app, why, None);
        }
    }

    /// Someone used pc1: the window gives its place back, the Mac hears
    /// `paused-local`; « Reprendre la main » takes it back (`resume`).
    fn pause(app: &AppHandle, run: &Arc<AtomicBool>) {
        let _ops = OPS.lock();
        if !is_current(run) {
            return;
        }
        let (pane_id, hwnd) = {
            let mut guard = MIRROR.lock();
            let Some(m) = guard.as_mut() else { return };
            end_capture(m);
            hold_pause(&m.pane_id, m.css, m.hwnd);
            m.phase = Phase::Paused;
            m.run = None;
            m.shot = None;
            m.held_buttons = 0;
            m.held_keys.clear();
            (m.pane_id.clone(), m.hwnd)
        };
        if chrome_view::reserved_window() == Some(hwnd) {
            chrome_view::unreserve(app);
        }
        log(&format!(
            "pane {}: paused, someone used pc1's mouse or keyboard",
            short(&pane_id)
        ));
        emit_state(app, &pane_id, "paused-local");
    }

    fn is_current(run: &Arc<AtomicBool>) -> bool {
        MIRROR
            .lock()
            .as_ref()
            .and_then(|m| m.run.as_ref())
            .is_some_and(|r| Arc::ptr_eq(r, run))
    }

    pub(super) fn on_exit() {
        if let Some(m) = MIRROR.lock().take() {
            end_capture(&m);
            log(&format!(
                "pane {}: stopped, Arkadia quits",
                short(&m.pane_id)
            ));
        }
    }

    // ---- The window on pc1's screen ---------------------------------------

    fn hwnd(raw: isize) -> HWND {
        HWND(raw as *mut _)
    }

    fn rect_of(r: RECT) -> Rect {
        Rect {
            x: r.left,
            y: r.top,
            width: r.right - r.left,
            height: r.bottom - r.top,
        }
    }

    fn window_rect(raw: isize) -> Option<Rect> {
        let mut r = RECT::default();
        // SAFETY: plain read.
        unsafe { GetWindowRect(hwnd(raw), &mut r) }.ok()?;
        Some(rect_of(r))
    }

    /// The window's visible rectangle on the screen (no invisible borders).
    fn frame_bounds(raw: isize) -> Option<Rect> {
        let mut r = RECT::default();
        // SAFETY: a RECT-sized read into `r`.
        let read = unsafe {
            DwmGetWindowAttribute(
                hwnd(raw),
                DWMWA_EXTENDED_FRAME_BOUNDS,
                (&mut r as *mut RECT).cast(),
                std::mem::size_of::<RECT>() as u32,
            )
        };
        match read {
            Ok(()) => Some(rect_of(r)),
            Err(_) => window_rect(raw),
        }
    }

    fn virtual_screen() -> Rect {
        // SAFETY: plain reads.
        unsafe {
            Rect {
                x: GetSystemMetrics(SM_XVIRTUALSCREEN),
                y: GetSystemMetrics(SM_YVIRTUALSCREEN),
                width: GetSystemMetrics(SM_CXVIRTUALSCREEN),
                height: GetSystemMetrics(SM_CYVIRTUALSCREEN),
            }
        }
    }

    /// The main screen's work area and dpi.
    fn main_screen() -> Option<(Rect, u32)> {
        // SAFETY: plain reads.
        unsafe {
            let monitor = MonitorFromPoint(POINT::default(), MONITOR_DEFAULTTOPRIMARY);
            let mut info = MONITORINFO {
                cbSize: std::mem::size_of::<MONITORINFO>() as u32,
                ..Default::default()
            };
            if !GetMonitorInfoW(monitor, &mut info).as_bool() {
                return None;
            }
            let (mut dpi, mut dpi_y) = (96u32, 96u32);
            if GetDpiForMonitor(monitor, MDT_EFFECTIVE_DPI, &mut dpi, &mut dpi_y).is_err() {
                dpi = 96;
            }
            Some((rect_of(info.rcWork), dpi))
        }
    }

    /// Lays the window at the bottom-right of the main screen's work area,
    /// `css` × its scale (`placement`), without activating it; untouched
    /// if already there. Returns the screen's dpi.
    fn lay(raw: isize, css: (u32, u32)) -> u32 {
        let Some((work, dpi)) = main_screen() else {
            return 96;
        };
        let h = hwnd(raw);
        // SAFETY: placement of a window that exists, async (never waits on
        // Chrome); it keeps its z-order (above every window, `reserve`).
        unsafe {
            if IsZoomed(h).as_bool() {
                // Maximized (a double click on the tab strip): Chrome
                // restores it itself, as on a click of its button, never
                // `SetWindowPlacement` from outside (`chrome_view::adopt`).
                // Done on Chrome's thread: waited for a moment, laid after.
                let _ = PostMessageW(
                    Some(h),
                    WM_SYSCOMMAND,
                    WPARAM(SC_RESTORE as usize),
                    LPARAM(0),
                );
                let until = now_ms() + 500;
                while IsZoomed(h).as_bool() && now_ms() < until {
                    std::thread::sleep(std::time::Duration::from_millis(20));
                }
                if IsZoomed(h).as_bool() {
                    return dpi;
                }
            } else if IsIconic(h).as_bool() {
                let _ = ShowWindow(h, SW_SHOWNOACTIVATE);
            }
            let (Some(outer), Some(frame)) = (window_rect(raw), frame_bounds(raw)) else {
                return dpi;
            };
            let margins = Margins {
                left: frame.x - outer.x,
                top: frame.y - outer.y,
                right: outer.right() - frame.right(),
                bottom: outer.bottom() - frame.bottom(),
            };
            let at = placement(work, css, dpi, margins);
            if at != outer {
                let _ = SetWindowPos(
                    h,
                    None,
                    at.x,
                    at.y,
                    at.width,
                    at.height,
                    SWP_NOACTIVATE | SWP_NOZORDER | SWP_ASYNCWINDOWPOS,
                );
            }
        }
        dpi
    }

    // ---- Filming -----------------------------------------------------------

    /// The capture thread: films the window's rectangle on the screen until
    /// it stops (`run`), pauses or ends by itself.
    fn film(app: AppHandle, pane_id: String, raw: isize, run: Arc<AtomicBool>) {
        let started = now_ms();
        let mut relaid = false;
        let mut last: Option<(u64, Rect)> = None;
        // First checked after `reserve`'s async z-order change had time.
        let mut checked = started;
        let mut covered = false;
        // What the clipboard held before the mirror was filmed never goes
        // to the Mac: only a change seen from here on.
        // SAFETY: plain read.
        let mut clipboard_seen = unsafe { GetClipboardSequenceNumber() };
        let mut copy_refused = None;
        while run.load(Ordering::SeqCst) {
            let tick = now_ms();
            // SAFETY: plain read.
            let why = if !unsafe { IsWindow(Some(hwnd(raw))) }.as_bool() {
                Some("its window closed")
            } else if chrome_view::reserved_window() != Some(raw) {
                Some("its window is no longer reserved")
            } else if tick.saturating_sub(LAST_ASKED.load(Ordering::SeqCst)) > IDLE_STOP_MS {
                Some("no request from the Mac for 30 s")
            } else if !crate::remote::mac::present_now() {
                Some("Alexis left the Mac")
            } else {
                None
            };
            if let Some(why) = why {
                stop_from_film(&app, &run, why);
                return;
            }
            if LOCAL_INPUT.load(Ordering::SeqCst) {
                pause(&app, &run);
                return;
            }
            // SAFETY: plain read.
            let clipboard = unsafe { GetClipboardSequenceNumber() };
            if clipboard != clipboard_seen {
                // The clipboard busy: tried again at the next picture.
                if let Some(seen) =
                    clipboard_changed(&app, &pane_id, raw, &run, clipboard, &mut copy_refused)
                {
                    clipboard_seen = seen;
                }
            }
            // Chrome may resize the window to the new screen's dpi after
            // the move (`WM_DPICHANGED`): laid again once. Maximized (the
            // Mac's double click on the tab strip): laid again at once.
            // SAFETY: plain read.
            let zoomed = unsafe { IsZoomed(hwnd(raw)) }.as_bool();
            if zoomed || (!relaid && tick.saturating_sub(started) > 500) {
                if !zoomed {
                    relaid = true;
                }
                let css = MIRROR.lock().as_ref().map(|m| m.css);
                if let Some(css) = css {
                    lay(raw, css);
                }
            }
            if let Some(shot) = frame_bounds(raw).and_then(|r| r.intersect(&virtual_screen())) {
                if tick.saturating_sub(checked) >= COVER_CHECK_MS {
                    checked = tick;
                    covered = heal_cover(&pane_id, raw, &run, shot, covered);
                }
                match grab(shot) {
                    Ok((pixels, print)) if last != Some((print, shot)) => {
                        last = Some((print, shot));
                        send(&app, &pane_id, &run, shot, pixels);
                    }
                    Ok(_) => {}
                    Err(e) => {
                        stop_from_film(&app, &run, &format!("capture failed: {e}"));
                        return;
                    }
                }
            }
            let spent = now_ms().saturating_sub(tick);
            std::thread::sleep(std::time::Duration::from_millis(
                FRAME_MS.saturating_sub(spent).max(5),
            ));
        }
    }

    /// Whether a window covers the filmed one at the centre of `shot` (`was`:
    /// covered at the last check). Covered, the filmed window is put above
    /// every window again, without activating it: Alexis's own Chrome was
    /// seen over it on 17/12, cause unknown (`reserve`'s change is async).
    /// Logged once as it gets covered, with what covers it (process and
    /// class, never a title: it may be private) and whether the filmed
    /// window still was above every window, and once as it is free again.
    fn heal_cover(pane_id: &str, raw: isize, run: &Arc<AtomicBool>, shot: Rect, was: bool) -> bool {
        let centre = (shot.x + shot.width / 2, shot.y + shot.height / 2);
        let Some((at, root)) = under(raw, centre.0, centre.1) else {
            return was;
        };
        if belongs_to_filmed(at) {
            if was {
                log(&format!(
                    "pane {}: the filmed window is on top again",
                    short(pane_id)
                ));
            }
            return false;
        }
        // Done holding the mirror, still this capture's: a `stop` or a
        // `pause` meanwhile would queue its `unreserve` (no longer above
        // every window) before this, and the window would stay on top.
        let guard = MIRROR.lock();
        let current = guard
            .as_ref()
            .and_then(|m| m.run.as_ref())
            .is_some_and(|r| Arc::ptr_eq(r, run) && r.load(Ordering::SeqCst));
        if !current {
            return was;
        }
        // SAFETY: a plain read, then an async z-order change of a window
        // that exists (never waits on Chrome, moves no other window).
        let topmost = unsafe {
            let topmost = GetWindowLongPtrW(hwnd(raw), GWL_EXSTYLE) as u32 & WS_EX_TOPMOST.0 != 0;
            let _ = SetWindowPos(
                hwnd(raw),
                Some(HWND_TOPMOST),
                0,
                0,
                0,
                0,
                SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_ASYNCWINDOWPOS,
            );
            topmost
        };
        drop(guard);
        if !was {
            log(&format!(
                "pane {}: the filmed window is covered by {} ({}), {}; put above every window again",
                short(pane_id),
                process_name(root),
                class_name(root),
                if topmost {
                    "it still was topmost"
                } else {
                    "it was no longer topmost"
                }
            ));
        }
        true
    }

    /// The window at (`x`, `y`) next to the filmed window `raw`, and its
    /// root (named in the log). None: no window there.
    fn under(raw: isize, x: i32, y: i32) -> Option<(Under, HWND)> {
        // SAFETY: plain reads.
        unsafe {
            let at = WindowFromPoint(POINT { x, y });
            if at.0.is_null() {
                return None;
            }
            let root = GetAncestor(at, GA_ROOT);
            let owner = GetAncestor(at, GA_ROOTOWNER);
            let style = GetWindowLongPtrW(root, GWL_STYLE) as u32;
            let (mut theirs, mut chrome) = (0u32, 0u32);
            GetWindowThreadProcessId(root, Some(&mut theirs));
            GetWindowThreadProcessId(hwnd(raw), Some(&mut chrome));
            let under = Under {
                filmed: root == hwnd(raw),
                owned_by_filmed: owner == hwnd(raw),
                same_process: theirs != 0 && theirs == chrome,
                caption: style & WS_CAPTION.0 == WS_CAPTION.0,
                popup: style & WS_POPUP.0 != 0,
                owned: !owner.0.is_null() && owner != root,
            };
            Some((under, root))
        }
    }

    /// The file name of `window`'s program, for the log.
    fn process_name(window: HWND) -> String {
        let mut pid = 0u32;
        // SAFETY: plain read.
        unsafe { GetWindowThreadProcessId(window, Some(&mut pid)) };
        // SAFETY: the process handle is closed before returning.
        let path = unsafe {
            OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid)
                .ok()
                .and_then(|process| {
                    let mut buf = [0u16; 512];
                    let mut len = buf.len() as u32;
                    let read = QueryFullProcessImageNameW(
                        process,
                        PROCESS_NAME_WIN32,
                        PWSTR(buf.as_mut_ptr()),
                        &mut len,
                    )
                    .is_ok();
                    let _ = CloseHandle(process);
                    read.then(|| String::from_utf16_lossy(&buf[..len as usize]))
                })
        };
        match path {
            Some(path) => path.rsplit('\\').next().unwrap_or_default().to_string(),
            None => format!("process {pid}"),
        }
    }

    /// `window`'s class, for the log.
    fn class_name(window: HWND) -> String {
        let mut buf = [0u16; 256];
        // SAFETY: the buffer outlives the call.
        let n = unsafe { GetClassNameW(window, &mut buf) };
        String::from_utf16_lossy(&buf[..n.max(0) as usize])
    }

    /// The screen's pixels in `shot` (RGBA) and their fingerprint.
    fn grab(shot: Rect) -> Result<(Vec<u8>, u64), String> {
        let (width, height) = (shot.width as u32, shot.height as u32);
        let pixels = crate::artifact_snip::grab_screen(shot.x, shot.y, width, height)?;
        let print = fingerprint(width, height, &pixels);
        Ok((pixels, print))
    }

    /// Sends one picture of `shot` to the Mac: JPEG, base64, its longest
    /// side at most `MAX_EDGE`.
    fn send(app: &AppHandle, pane_id: &str, run: &Arc<AtomicBool>, shot: Rect, rgba: Vec<u8>) {
        let (width, height) = (shot.width as u32, shot.height as u32);
        let rgb: Vec<u8> = rgba
            .chunks_exact(4)
            .flat_map(|px| [px[0], px[1], px[2]])
            .collect();
        let Some(mut picture) = image::RgbImage::from_raw(width, height, rgb) else {
            return;
        };
        let (out_w, out_h) = sent_size(width, height);
        if (out_w, out_h) != (width, height) {
            picture = image::imageops::resize(
                &picture,
                out_w,
                out_h,
                image::imageops::FilterType::Triangle,
            );
        }
        let mut jpeg = Vec::new();
        let encoded =
            picture.write_with_encoder(image::codecs::jpeg::JpegEncoder::new_with_quality(
                &mut std::io::Cursor::new(&mut jpeg),
                JPEG_QUALITY,
            ));
        if encoded.is_err() || !run.load(Ordering::SeqCst) {
            return;
        }
        // The Mac's fractions land in this rectangle from now on.
        {
            let mut guard = MIRROR.lock();
            match guard.as_mut() {
                Some(m) if m.run.as_ref().is_some_and(|r| Arc::ptr_eq(r, run)) => {
                    m.shot = Some(shot)
                }
                _ => return,
            }
        }
        let _ = app.emit(
            "chrome-mirror-frame",
            MirrorFrame {
                pane_id,
                data: base64::engine::general_purpose::STANDARD.encode(&jpeg),
                width: out_w,
                height: out_h,
            },
        );
    }

    // ---- The Mac's copies ---------------------------------------------------

    /// `CF_UNICODETEXT`.
    const UNICODE_TEXT: u32 = 13;

    /// pc1's clipboard changed while `run` films: its text goes to the Mac
    /// if `copy_for_mac` lets it, never logged (its size only); `changed`:
    /// the sequence number the capture saw, `refused`: the last refusal
    /// logged. Returns the change it judged (`changed`, or the number read
    /// with the clipboard open); None: the clipboard is busy, to be read
    /// again. One copy goes per copy of the Mac's.
    fn clipboard_changed(
        app: &AppHandle,
        pane_id: &str,
        raw: isize,
        run: &Arc<AtomicBool>,
        changed: u32,
        refused: &mut Option<&'static str>,
    ) -> Option<u32> {
        let (live, played_ago) = {
            let guard = MIRROR.lock();
            match guard.as_ref() {
                Some(m)
                    if m.phase == Phase::Live
                        && m.run.as_ref().is_some_and(|r| Arc::ptr_eq(r, run)) =>
                {
                    let ago = (m.played_at != 0).then(|| now_ms().saturating_sub(m.played_at));
                    (true, ago)
                }
                _ => (false, None),
            }
        };
        let gate = ClipboardChange {
            live,
            played_ago,
            local: LOCAL_INPUT.load(Ordering::SeqCst),
            foreground_filmed: filmed_in_front(raw),
            owner_filmed: false,
            text: false,
            bytes: 0,
        };
        let (seen, copy) = match copy_gate(gate) {
            // A later change is judged at the next picture.
            Err(why) => (changed, Err((why, None))),
            Ok(()) => read_copy(raw, gate)?,
        };
        match copy {
            // Read again: a pause may have come meanwhile.
            Ok(text) if run.load(Ordering::SeqCst) && !LOCAL_INPUT.load(Ordering::SeqCst) => {
                *refused = None;
                // Spent: another write of Chrome's in the same second stays.
                if let Some(m) = MIRROR.lock().as_mut() {
                    if m.run.as_ref().is_some_and(|r| Arc::ptr_eq(r, run)) {
                        m.played_at = 0;
                    }
                }
                log(&format!(
                    "pane {}: a copy sent to the Mac, {} bytes",
                    short(pane_id),
                    text.len()
                ));
                let _ = app.emit(
                    "chrome-mirror-clipboard",
                    MirrorClipboard {
                        pane_id,
                        text: &text,
                    },
                );
            }
            Ok(_) => {}
            // Logged once a row for one reason (another program copying
            // often while filmed).
            Err((why, _)) if *refused == Some(why) => {}
            Err((why, bytes)) => {
                *refused = Some(why);
                let size = bytes.map_or(String::new(), |b| format!(" ({b} bytes)"));
                log(&format!(
                    "pane {}: a copy not sent to the Mac, {why}{size}",
                    short(pane_id)
                ));
            }
        }
        Some(seen)
    }

    /// Opens pc1's clipboard, a few tries: its writer may hold it a moment.
    fn open_clipboard() -> bool {
        for attempt in 0..5 {
            if attempt > 0 {
                std::thread::sleep(std::time::Duration::from_millis(10));
            }
            // SAFETY: opened for this thread, closed by `read_copy`.
            if unsafe { OpenClipboard(None) }.is_ok() {
                return true;
            }
        }
        false
    }

    /// Why a copy stays on pc1, with the size of Chrome's text when it was
    /// read (another program's is never measured).
    type Refusal = (&'static str, Option<usize>);

    /// Reads the clipboard's text for the Mac if `copy_for_mac` lets it,
    /// `gate` holding its `copy_gate` fields. Another program's copy is
    /// never touched: its data is not asked for (a delayed rendering would
    /// make it produce it). Returns the sequence number the clipboard had
    /// while open, and the text or why it stays; None: the clipboard could
    /// not be opened.
    fn read_copy(raw: isize, gate: ClipboardChange) -> Option<(u32, Result<String, Refusal>)> {
        if !open_clipboard() {
            return None;
        }
        // SAFETY: the clipboard is open on this thread until the
        // `CloseClipboard` below, whatever happens between.
        let out = unsafe {
            let seen = GetClipboardSequenceNumber();
            let owner_filmed = GetClipboardOwner().is_ok_and(|owner| same_process(owner, raw));
            // Its owner judged alone: the text is not read yet.
            let owned = ClipboardChange {
                owner_filmed,
                text: true,
                ..gate
            };
            let copy = match copy_for_mac(owned) {
                Err(why) => Err((why, None)),
                Ok(()) => clipboard_text().and_then(|text| {
                    let bytes = text.len();
                    copy_for_mac(ClipboardChange { bytes, ..owned })
                        .map(|()| text)
                        .map_err(|why| (why, Some(bytes)))
                }),
            };
            let _ = CloseClipboard();
            (seen, copy)
        };
        Some(out)
    }

    /// The clipboard's `CF_UNICODETEXT`, up to its first NUL. At most
    /// `COPY_MAX_BYTES` + 1 UTF-16 units are read: more than
    /// `COPY_MAX_BYTES` units make more UTF-8 bytes, too long.
    ///
    /// # Safety
    /// The clipboard is open on this thread.
    unsafe fn clipboard_text() -> Result<String, Refusal> {
        // SAFETY: the caller's; the data handle is the clipboard's while it
        // is open, locked and unlocked here, read within its size.
        unsafe {
            let Some(global) = IsClipboardFormatAvailable(UNICODE_TEXT)
                .ok()
                .and_then(|()| GetClipboardData(UNICODE_TEXT).ok())
                .map(|handle| HGLOBAL(handle.0))
            else {
                return Err(("no text", None));
            };
            let units = GlobalSize(global) / 2;
            let ptr = GlobalLock(global) as *const u16;
            if ptr.is_null() {
                return Err(("no text", None));
            }
            let read = units.min(COPY_MAX_BYTES + 1);
            let all = std::slice::from_raw_parts(ptr, read);
            let len = all.iter().position(|u| *u == 0).unwrap_or(read);
            let text = (len <= COPY_MAX_BYTES).then(|| String::from_utf16_lossy(&all[..len]));
            let _ = GlobalUnlock(global);
            match text {
                None => Err(("too long", None)),
                Some(text) if text.is_empty() => Err(("no text", Some(0))),
                Some(text) => Ok(text),
            }
        }
    }

    /// Whether window `a` and the filmed window (`filmed`, its raw handle)
    /// belong to one process.
    fn same_process(a: HWND, filmed: isize) -> bool {
        let pid = |window: HWND| {
            let mut pid = 0u32;
            // SAFETY: plain read into a local.
            unsafe { GetWindowThreadProcessId(window, Some(&mut pid)) };
            pid
        };
        let mine = pid(a);
        mine != 0 && mine == pid(hwnd(filmed))
    }

    // ---- Someone at pc1: low-level hooks ----------------------------------

    /// Whether the input a hook sees is someone's at pc1: anything but ours.
    unsafe extern "system" fn mouse_hook(code: i32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
        if code >= 0 {
            // SAFETY: Windows passes an MSLLHOOKSTRUCT for WH_MOUSE_LL.
            let info = unsafe { &*(lparam.0 as *const MSLLHOOKSTRUCT) };
            if ours(info.flags & LLMHF_INJECTED != 0, info.dwExtraInfo) {
                LAST_INJECTED.fetch_max(tick_ms(info.time), Ordering::Relaxed);
            } else {
                LOCAL_INPUT.store(true, Ordering::Relaxed);
            }
        }
        // SAFETY: passes the event on, as every hook must.
        unsafe { CallNextHookEx(None, code, wparam, lparam) }
    }

    unsafe extern "system" fn keyboard_hook(code: i32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
        if code >= 0 {
            // SAFETY: Windows passes a KBDLLHOOKSTRUCT for WH_KEYBOARD_LL.
            let info = unsafe { &*(lparam.0 as *const KBDLLHOOKSTRUCT) };
            if ours(info.flags.0 & LLKHF_INJECTED.0 != 0, info.dwExtraInfo) {
                LAST_INJECTED.fetch_max(tick_ms(info.time), Ordering::Relaxed);
            } else {
                LOCAL_INPUT.store(true, Ordering::Relaxed);
            }
        }
        // SAFETY: as above.
        unsafe { CallNextHookEx(None, code, wparam, lparam) }
    }

    /// Hooks pc1's mouse and keyboard while a mirror is filmed, on a thread
    /// of their own that pumps its messages. The callbacks only set a flag:
    /// a slow low-level hook slows the whole PC's mouse. Whether the hooks
    /// are on: not set, or no answer within 2 s, the mirror does not start
    /// (nobody at pc1 could pause it). A thread that answers late ends by
    /// itself; none other starts meanwhile (`HookSlot`).
    fn hooks_on() -> bool {
        match HOOKS.lock().begin() {
            Ok(false) => return true,
            Ok(true) => {}
            Err(_) => {
                log("hooks: the last hooks' thread never answered, none started");
                return false;
            }
        }
        let (ready, answered) = mpsc::channel::<()>();
        let spawned = std::thread::Builder::new()
            .name("chrome-mirror-hooks".into())
            .spawn(move || {
                // SAFETY: hooks set, pumped and removed on this thread.
                unsafe {
                    let mut msg = MSG::default();
                    // The message queue exists before the id is published:
                    // `hooks_off`'s WM_QUIT is never lost.
                    let _ = PeekMessageW(&mut msg, None, 0, 0, PM_NOREMOVE);
                    let module = GetModuleHandleW(None).ok().map(|m| m.into());
                    let mouse = SetWindowsHookExW(WH_MOUSE_LL, Some(mouse_hook), module, 0);
                    let keyboard =
                        SetWindowsHookExW(WH_KEYBOARD_LL, Some(keyboard_hook), module, 0);
                    let hooked = mouse.is_ok() && keyboard.is_ok();
                    if !hooked {
                        log("hooks not set: the mirror does not start");
                    }
                    let keep = HOOKS.lock().ready(GetCurrentThreadId(), hooked);
                    let _ = ready.send(());
                    if keep {
                        // 0: WM_QUIT, -1: an error.
                        while !matches!(GetMessageW(&mut msg, None, 0, 0).0, 0 | -1) {}
                    } else if hooked {
                        log("hooks set after their start gave up: removed");
                    }
                    if let Ok(h) = mouse {
                        let _ = UnhookWindowsHookEx(h);
                    }
                    if let Ok(h) = keyboard {
                        let _ = UnhookWindowsHookEx(h);
                    }
                }
            });
        if spawned.is_err() {
            HOOKS.lock().not_started();
            log("hooks thread not started");
            return false;
        }
        let _ = answered.recv_timeout(std::time::Duration::from_secs(2));
        let on = HOOKS.lock().settle();
        if !on {
            log("hooks not on (not set, or no answer within 2 s)");
        }
        on
    }

    fn hooks_off() {
        let id = HOOKS.lock().take();
        if id != 0 {
            // SAFETY: a posted message to the hooks' thread.
            unsafe {
                let _ = PostThreadMessageW(id, WM_QUIT, WPARAM(0), LPARAM(0));
            }
        }
    }

    // ---- The Mac's input --------------------------------------------------

    pub(super) fn input(pane_id: String, input: MirrorInput) -> Result<(), String> {
        {
            let guard = MIRROR.lock();
            input_gate(
                guard.as_ref().map(|m| (m.pane_id.as_str(), m.phase)),
                &pane_id,
            )?;
        }
        touch();
        let sender = INPUTS.get_or_init(|| {
            let (tx, rx) = mpsc::channel::<(String, MirrorInput)>();
            let _ = std::thread::Builder::new()
                .name("chrome-mirror-input".into())
                .spawn(move || {
                    while let Ok((pane, input)) = rx.recv() {
                        play(&pane, input);
                    }
                });
            tx
        });
        sender
            .send((pane_id, input))
            .map_err(|_| "no input thread".to_string())
    }

    /// Plays one input, checked again here: a pause may have come since,
    /// or someone at pc1 the hooks just saw (`LOCAL_INPUT`, read before the
    /// window takes the foreground from what they use, and before sending).
    fn play(pane_id: &str, input: MirrorInput) {
        let typing = matches!(input, MirrorInput::Key { .. } | MirrorInput::Text { .. });
        if typing {
            let target = {
                let guard = MIRROR.lock();
                let gate = guard.as_ref().map(|m| (m.pane_id.as_str(), m.phase));
                play_gate(gate, pane_id, LOCAL_INPUT.load(Ordering::SeqCst))
                    .ok()
                    .and(guard.as_ref().map(|m| m.hwnd))
            };
            let Some(target) = target else { return };
            if !focus(target) {
                log(&format!(
                    "pane {}: key dropped, its window could not take the foreground",
                    short(pane_id)
                ));
                return;
            }
        }
        // Held while sending: a pause waits for it, never comes in between.
        let mut guard = MIRROR.lock();
        let Some(m) = guard.as_mut() else { return };
        if play_gate(
            Some((m.pane_id.as_str(), m.phase)),
            pane_id,
            LOCAL_INPUT.load(Ordering::SeqCst),
        )
        .is_err()
        {
            return;
        }
        // The clipboard's change right after a copy goes to the Mac.
        let copies = may_copy(&input);
        let inputs = match input {
            MirrorInput::Mouse {
                action,
                x,
                y,
                button,
                modifiers,
                ..
            } => mouse(m, action, x, y, button, modifiers),
            MirrorInput::Wheel {
                x,
                y,
                dx,
                dy,
                modifiers,
            } => wheel(m, x, y, dx, dy, modifiers),
            MirrorInput::Key {
                action,
                code,
                key,
                modifiers,
            } => press(m, action, &code, &key, modifiers),
            MirrorInput::Text { text } => typed(&text),
        };
        deliver(&inputs);
        if copies && !inputs.is_empty() {
            m.played_at = now_ms();
        }
    }

    /// Whether the filmed window has the foreground, or a window of its
    /// own (a Chrome bubble or menu).
    fn filmed_in_front(raw: isize) -> bool {
        // SAFETY: plain reads.
        unsafe {
            let fg = GetForegroundWindow();
            fg == hwnd(raw) || GetAncestor(fg, GA_ROOTOWNER) == hwnd(raw)
        }
    }

    /// Whether the filmed window has the foreground (`filmed_in_front`),
    /// given it if not.
    fn focus(raw: isize) -> bool {
        if filmed_in_front(raw) {
            return true;
        }
        // SAFETY: foreground handover with the holder's input attached, as
        // `chrome_view` does (Arkadia is not the foreground process).
        unsafe {
            let holder = GetWindowThreadProcessId(GetForegroundWindow(), None);
            let ours = GetCurrentThreadId();
            let attached =
                holder != 0 && holder != ours && AttachThreadInput(ours, holder, true).as_bool();
            let _ = SetForegroundWindow(hwnd(raw));
            if attached {
                let _ = AttachThreadInput(ours, holder, false);
            }
        }
        filmed_in_front(raw)
    }

    /// Whether a click or a wheel at (`x`, `y`) lands on the filmed window
    /// or one of its Chrome's popups (a menu, a list, the passwords' list),
    /// not another app nor another Chrome window (`belongs_to_filmed`). A
    /// refused one is not played; a burst of refusals is logged once, with
    /// what is there (process and class, never a title).
    fn may_land(m: &mut Mirror, x: i32, y: i32) -> bool {
        let at = under(m.hwnd, x, y);
        let lands = at.is_some_and(|(at, _)| belongs_to_filmed(at));
        if !lands && !m.refused {
            let there = match at {
                Some((_, root)) => format!("{} ({})", process_name(root), class_name(root)),
                None => "no window".to_string(),
            };
            log(&format!(
                "pane {}: click refused: another window covers the filmed one, {there}",
                short(&m.pane_id)
            ));
        }
        m.refused = !lands;
        lands
    }

    fn button_bit(button: Button) -> u8 {
        match button {
            Button::Left => 1,
            Button::Right => 2,
            Button::Middle => 4,
            Button::None => 0,
        }
    }

    fn button_flags(button: Button, down: bool) -> MOUSE_EVENT_FLAGS {
        match (button, down) {
            (Button::Left, true) => MOUSEEVENTF_LEFTDOWN,
            (Button::Left, false) => MOUSEEVENTF_LEFTUP,
            (Button::Right, true) => MOUSEEVENTF_RIGHTDOWN,
            (Button::Right, false) => MOUSEEVENTF_RIGHTUP,
            (Button::Middle, true) => MOUSEEVENTF_MIDDLEDOWN,
            (Button::Middle, false) => MOUSEEVENTF_MIDDLEUP,
            (Button::None, _) => MOUSE_EVENT_FLAGS(0),
        }
    }

    fn mouse_input(x: i32, y: i32, data: u32, flags: MOUSE_EVENT_FLAGS) -> INPUT {
        let (dx, dy) = to_absolute(x, y, virtual_screen());
        INPUT {
            r#type: INPUT_MOUSE,
            Anonymous: INPUT_0 {
                mi: MOUSEINPUT {
                    dx,
                    dy,
                    mouseData: data,
                    dwFlags: flags
                        | MOUSEEVENTF_MOVE
                        | MOUSEEVENTF_ABSOLUTE
                        | MOUSEEVENTF_VIRTUALDESK,
                    time: 0,
                    dwExtraInfo: INPUT_MARK,
                },
            },
        }
    }

    fn key_input(vk: u16, extended: bool, up: bool) -> INPUT {
        let mut flags = KEYBD_EVENT_FLAGS(0);
        if extended {
            flags |= KEYEVENTF_EXTENDEDKEY;
        }
        if up {
            flags |= KEYEVENTF_KEYUP;
        }
        // SAFETY: plain read of the keyboard layout.
        let scan = unsafe { MapVirtualKeyW(vk as u32, MAPVK_VK_TO_VSC) } as u16;
        INPUT {
            r#type: INPUT_KEYBOARD,
            Anonymous: INPUT_0 {
                ki: KEYBDINPUT {
                    wVk: VIRTUAL_KEY(vk),
                    wScan: scan,
                    dwFlags: flags,
                    time: 0,
                    dwExtraInfo: INPUT_MARK,
                },
            },
        }
    }

    fn unit_input(unit: u16, up: bool) -> INPUT {
        let mut flags = KEYEVENTF_UNICODE;
        if up {
            flags |= KEYEVENTF_KEYUP;
        }
        INPUT {
            r#type: INPUT_KEYBOARD,
            Anonymous: INPUT_0 {
                ki: KEYBDINPUT {
                    wVk: VIRTUAL_KEY(0),
                    wScan: unit,
                    dwFlags: flags,
                    time: 0,
                    dwExtraInfo: INPUT_MARK,
                },
            },
        }
    }

    /// `inner` with the modifiers pressed before and released after.
    fn with_modifiers(modifiers: u8, inner: Vec<INPUT>) -> Vec<INPUT> {
        let keys = modifier_keys(modifiers);
        let mut out: Vec<INPUT> = keys.iter().map(|vk| key_input(*vk, false, false)).collect();
        out.extend(inner);
        out.extend(keys.iter().rev().map(|vk| key_input(*vk, false, true)));
        out
    }

    fn mouse(
        m: &mut Mirror,
        action: Press,
        fx: f64,
        fy: f64,
        button: Button,
        modifiers: u8,
    ) -> Vec<INPUT> {
        let Some(shot) = m.shot else {
            return Vec::new();
        };
        let (x, y) = picture_point(shot, fx, fy);
        let bit = button_bit(button);
        match action {
            Press::Move => vec![mouse_input(x, y, 0, MOUSE_EVENT_FLAGS(0))],
            Press::Down => {
                if bit == 0 || on_caption_buttons(shot, m.dpi, x, y) || !may_land(m, x, y) {
                    return Vec::new();
                }
                m.held_buttons |= bit;
                with_modifiers(
                    modifiers,
                    vec![mouse_input(x, y, 0, button_flags(button, true))],
                )
            }
            // Only a button we pressed is released: a press refused above
            // leaves nothing to release.
            Press::Up => {
                if bit == 0 || m.held_buttons & bit == 0 {
                    return Vec::new();
                }
                m.held_buttons &= !bit;
                with_modifiers(
                    modifiers,
                    vec![mouse_input(x, y, 0, button_flags(button, false))],
                )
            }
        }
    }

    fn wheel(m: &mut Mirror, fx: f64, fy: f64, dx: f64, dy: f64, modifiers: u8) -> Vec<INPUT> {
        let Some(shot) = m.shot else {
            return Vec::new();
        };
        let (x, y) = picture_point(shot, fx, fy);
        if !may_land(m, x, y) {
            return Vec::new();
        }
        // The browser's down (dy > 0) is the wheel's backward turn.
        let vertical = wheel_units(-dy, &mut m.wheel_rest.1);
        let horizontal = wheel_units(dx, &mut m.wheel_rest.0);
        let mut inner = vec![mouse_input(x, y, 0, MOUSE_EVENT_FLAGS(0))];
        if vertical != 0 {
            inner.push(mouse_input(x, y, vertical as u32, MOUSEEVENTF_WHEEL));
        }
        if horizontal != 0 {
            inner.push(mouse_input(x, y, horizontal as u32, MOUSEEVENTF_HWHEEL));
        }
        if inner.len() == 1 {
            return inner;
        }
        with_modifiers(modifiers, inner)
    }

    fn press(m: &mut Mirror, action: Press, code: &str, key: &str, modifiers: u8) -> Vec<INPUT> {
        let Some((vk, extended)) = virtual_key(code, key) else {
            return Vec::new();
        };
        match action {
            Press::Down => {
                if !m.held_keys.contains(&(vk, extended)) {
                    m.held_keys.push((vk, extended));
                }
                with_modifiers(modifiers, vec![key_input(vk, extended, false)])
            }
            Press::Up => {
                // The letter may differ from the press's (`key` changes
                // with a modifier let go first): the code's is tried too.
                let held = m
                    .held_keys
                    .iter()
                    .position(|k| *k == (vk, extended))
                    .or_else(|| {
                        let by_code = virtual_key(code, "")?;
                        m.held_keys.iter().position(|k| *k == by_code)
                    });
                let Some(i) = held else {
                    return Vec::new();
                };
                let (vk, extended) = m.held_keys.remove(i);
                vec![key_input(vk, extended, true)]
            }
            Press::Move => Vec::new(),
        }
    }

    fn typed(text: &str) -> Vec<INPUT> {
        let mut out = Vec::new();
        for stroke in text_strokes(text) {
            match stroke {
                Stroke::Unit(unit) => {
                    out.push(unit_input(unit, false));
                    out.push(unit_input(unit, true));
                }
                Stroke::LineBreak => {
                    out.push(key_input(VK_SHIFT, false, false));
                    out.push(key_input(VK_RETURN, false, false));
                    out.push(key_input(VK_RETURN, false, true));
                    out.push(key_input(VK_SHIFT, false, true));
                }
            }
        }
        out
    }

    /// Releases what the Mac pressed and did not release (the mirror
    /// ends): no button nor key stays down on pc1.
    fn release_held(m: &Mirror) {
        let mut inputs: Vec<INPUT> = m
            .held_keys
            .iter()
            .map(|(vk, extended)| key_input(*vk, *extended, true))
            .collect();
        for button in [Button::Left, Button::Right, Button::Middle] {
            if m.held_buttons & button_bit(button) != 0 {
                inputs.push(INPUT {
                    r#type: INPUT_MOUSE,
                    Anonymous: INPUT_0 {
                        mi: MOUSEINPUT {
                            dwFlags: button_flags(button, false),
                            dwExtraInfo: INPUT_MARK,
                            ..Default::default()
                        },
                    },
                });
            }
        }
        deliver(&inputs);
    }

    fn deliver(inputs: &[INPUT]) {
        if inputs.is_empty() {
            return;
        }
        // Stamped first: pc1's last input time reads it right after. Then
        // on return, and by the hooks on each of its events: a long paste
        // ends well after it began.
        let began = now_ms();
        INJECTION_BEGAN.store(began, Ordering::SeqCst);
        LAST_INJECTED.fetch_max(began, Ordering::SeqCst);
        // SAFETY: a slice of initialized INPUTs, its element size given.
        unsafe {
            SendInput(inputs, std::mem::size_of::<INPUT>() as i32);
        }
        LAST_INJECTED.fetch_max(now_ms(), Ordering::SeqCst);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fractions_land_on_the_virtual_desktop_s_absolute_scale() {
        // The main screen alone: 1920 wide from 0.
        let main = Rect {
            x: 0,
            y: 0,
            width: 1920,
            height: 1080,
        };
        assert_eq!(to_absolute(0, 0, main), (17, 30));
        let (right, bottom) = to_absolute(1919, 1079, main);
        assert!(right > 65_480 && right <= 65_535, "{right}");
        assert!(bottom > 65_470 && bottom <= 65_535, "{bottom}");
        // A screen left of and above the main one: the desktop starts
        // negative, the main screen's origin sits inside it.
        let desk = Rect {
            x: -1920,
            y: -400,
            width: 3840,
            height: 1480,
        };
        let (x, y) = to_absolute(0, 0, desk);
        // Pixel 0 is the desktop's 1920th of 3840, 400th of 1480.
        assert_eq!(x, ((1920.5 * 65536.0 / 3840.0) as i32));
        assert_eq!(y, ((400.5 * 65536.0 / 1480.0) as i32));
        assert_eq!(to_absolute(-1920, -400, desk), (8, 22));
        // Back to pixels the way Windows reads them: the same pixel.
        for px in [-1920, -1, 0, 1, 1919] {
            let (n, _) = to_absolute(px, 0, desk);
            assert_eq!(desk.x + (n as i64 * 3840 / 65536) as i32, px);
        }
        // Out of the desktop: held at its edge.
        assert_eq!(to_absolute(5000, 5000, main), (65_535, 65_535));
    }

    #[test]
    fn a_fraction_of_the_picture_is_a_pixel_of_the_filmed_window() {
        let shot = Rect {
            x: 100,
            y: 50,
            width: 800,
            height: 600,
        };
        assert_eq!(picture_point(shot, 0.0, 0.0), (100, 50));
        assert_eq!(picture_point(shot, 0.5, 0.5), (500, 350));
        // The far edge stays inside the window.
        assert_eq!(picture_point(shot, 1.0, 1.0), (899, 649));
        assert_eq!(picture_point(shot, f64::NAN, 2.0), (100, 649));
    }

    #[test]
    fn keys_map_to_windows_virtual_keys() {
        assert_eq!(virtual_key("KeyA", "a"), Some((0x41, false)));
        // Cmd+A on an AZERTY Mac: code KeyQ, key a.
        assert_eq!(virtual_key("KeyQ", "a"), Some((0x41, false)));
        assert_eq!(virtual_key("KeyZ", "Z"), Some((0x5A, false)));
        // Option changes the key: the code's letter then.
        assert_eq!(virtual_key("KeyE", "€"), Some((0x45, false)));
        assert_eq!(virtual_key("Digit0", "à"), Some((0x30, false)));
        assert_eq!(virtual_key("Digit7", "7"), Some((0x37, false)));
        assert_eq!(virtual_key("Numpad3", "3"), Some((0x63, false)));
        assert_eq!(virtual_key("F1", "F1"), Some((0x70, false)));
        assert_eq!(virtual_key("F12", "F12"), Some((0x7B, false)));
        assert_eq!(virtual_key("Enter", "Enter"), Some((0x0D, false)));
        assert_eq!(virtual_key("NumpadEnter", "Enter"), Some((0x0D, true)));
        assert_eq!(virtual_key("ArrowLeft", "ArrowLeft"), Some((0x25, true)));
        assert_eq!(virtual_key("Delete", "Delete"), Some((0x2E, true)));
        assert_eq!(virtual_key("Backspace", "Backspace"), Some((0x08, false)));
        assert_eq!(virtual_key("Escape", "Escape"), Some((0x1B, false)));
        assert_eq!(virtual_key("Tab", "Tab"), Some((0x09, false)));
        assert_eq!(virtual_key("Minus", ")"), Some((0xBD, false)));
        // Modifiers travel in `modifiers`, never as keys.
        for code in ["ShiftLeft", "ControlRight", "AltLeft", "MetaLeft", "Fn"] {
            assert_eq!(virtual_key(code, code), None, "{code}");
        }
        assert_eq!(virtual_key("F25", "F25"), None);
        assert_eq!(virtual_key("Keyboard", "Unidentified"), None);
    }

    #[test]
    fn the_mac_s_cmd_is_ctrl_held_once() {
        assert_eq!(modifier_keys(0), Vec::<u16>::new());
        assert_eq!(modifier_keys(4), vec![VK_CONTROL]);
        assert_eq!(modifier_keys(2 | 4), vec![VK_CONTROL]);
        assert_eq!(modifier_keys(1 | 8), vec![VK_MENU, VK_SHIFT]);
        assert_eq!(modifier_keys(15), vec![VK_CONTROL, VK_MENU, VK_SHIFT]);
    }

    #[test]
    fn clicks_on_the_caption_buttons_are_found_at_the_screen_s_scale() {
        let shot = Rect {
            x: 0,
            y: 0,
            width: 1200,
            height: 800,
        };
        // 96 dpi: 140 px wide, 40 high from the top-right corner.
        assert!(on_caption_buttons(shot, 96, 1199, 0));
        assert!(on_caption_buttons(shot, 96, 1060, 39));
        assert!(!on_caption_buttons(shot, 96, 1059, 10));
        assert!(!on_caption_buttons(shot, 96, 1100, 40));
        // 150 %: 210 by 60.
        assert!(on_caption_buttons(shot, 144, 990, 59));
        assert!(!on_caption_buttons(shot, 144, 989, 10));
        assert!(!on_caption_buttons(shot, 144, 1100, 60));
        // The window's own origin counts.
        let moved = Rect {
            x: -500,
            y: 300,
            ..shot
        };
        assert!(on_caption_buttons(moved, 96, 699, 300));
        assert!(!on_caption_buttons(moved, 96, 699, 340));
    }

    #[test]
    fn the_window_takes_the_view_s_size_at_scale_within_the_work_area() {
        let work = Rect {
            x: 0,
            y: 0,
            width: 2560,
            height: 1400,
        };
        let none = Margins::default();
        assert_eq!(
            placement(work, (1000, 700), 96, none),
            Rect {
                x: 1560,
                y: 700,
                width: 1000,
                height: 700
            }
        );
        // 150 %.
        assert_eq!(
            placement(work, (1000, 700), 144, none),
            Rect {
                x: 1060,
                y: 350,
                width: 1500,
                height: 1050
            }
        );
        // Bounded by the work area.
        assert_eq!(
            placement(work, (2000, 1200), 144, none),
            Rect {
                x: 0,
                y: 0,
                width: 2560,
                height: 1400
            }
        );
        // A taskbar on top, invisible borders around the visible frame:
        // the frame itself lands at the work area's bottom-right corner.
        let below_bar = Rect {
            x: 0,
            y: 48,
            width: 1920,
            height: 1032,
        };
        let borders = Margins {
            left: 7,
            top: 0,
            right: 7,
            bottom: 7,
        };
        assert_eq!(
            placement(below_bar, (800, 600), 96, borders),
            Rect {
                x: 1113,
                y: 480,
                width: 814,
                height: 607
            }
        );
    }

    #[test]
    fn the_window_sits_at_the_work_area_s_bottom_right_so_menus_open_inside() {
        // A taskbar on the left: the work area starts at x 60.
        let work = Rect {
            x: 60,
            y: 0,
            width: 1860,
            height: 1080,
        };
        let borders = Margins {
            left: 7,
            top: 0,
            right: 7,
            bottom: 7,
        };
        let at = placement(work, (900, 500), 96, borders);
        let frame = Rect {
            x: at.x + borders.left,
            y: at.y + borders.top,
            width: at.width - borders.left - borders.right,
            height: at.height - borders.top - borders.bottom,
        };
        // The visible frame ends at the work area's right and bottom
        // edges: no room for a menu below nor right of it.
        assert_eq!(frame.right(), work.right());
        assert_eq!(frame.bottom(), work.bottom());
        assert_eq!(frame.intersect(&work), Some(frame));
    }

    #[test]
    fn a_big_picture_shrinks_to_2000_px_on_its_long_side() {
        assert_eq!(sent_size(1500, 900), (1500, 900));
        assert_eq!(sent_size(2000, 1000), (2000, 1000));
        assert_eq!(sent_size(4000, 2000), (2000, 1000));
        assert_eq!(sent_size(1500, 3000), (1000, 2000));
        assert_eq!(sent_size(3000, 1), (2000, 1));
    }

    #[test]
    fn only_a_changed_picture_is_sent() {
        let a = vec![10u8; 4 * 6];
        let mut b = a.clone();
        assert_eq!(fingerprint(3, 2, &a), fingerprint(3, 2, &b));
        b[13] = 11;
        assert_ne!(fingerprint(3, 2, &a), fingerprint(3, 2, &b));
        // Same bytes, another shape.
        assert_ne!(fingerprint(3, 2, &a), fingerprint(2, 3, &a));
    }

    #[test]
    fn input_reaches_only_the_filmed_pane_while_filmed() {
        assert_eq!(input_gate(Some(("pane-a", Phase::Live)), "pane-a"), Ok(()));
        assert!(input_gate(Some(("pane-a", Phase::Live)), "pane-b").is_err());
        // Paused: pc1's foreground is someone else's.
        assert!(input_gate(Some(("pane-a", Phase::Paused)), "pane-a").is_err());
        assert!(input_gate(None, "pane-a").is_err());
    }

    #[test]
    fn nothing_is_played_once_someone_used_pc1() {
        assert_eq!(
            play_gate(Some(("pane-a", Phase::Live)), "pane-a", false),
            Ok(())
        );
        // The hooks saw someone: neither the focus nor the input.
        assert!(play_gate(Some(("pane-a", Phase::Live)), "pane-a", true).is_err());
        assert!(play_gate(Some(("pane-a", Phase::Live)), "pane-b", false).is_err());
        assert!(play_gate(Some(("pane-a", Phase::Paused)), "pane-a", false).is_err());
    }

    #[test]
    fn a_pause_outlasts_a_close_only_resume_ends_it() {
        let never = || -> bool { panic!("pc1's last input read for no start") };
        // Paused, then closed (the Mac switched tabs): no mirror left, the
        // pause kept answers.
        assert_eq!(opening(None, true, never), Opening::Paused);
        assert_eq!(
            opening(Some((Phase::Paused, 7)), true, never),
            Opening::Paused
        );
        assert_eq!(
            opening(Some((Phase::Live, 7)), false, never),
            Opening::Relay(7)
        );
        // Resumed (no pause kept), nobody at pc1: filmed.
        assert_eq!(opening(None, false, || false), Opening::Start);
    }

    #[test]
    fn a_first_open_right_after_someone_used_pc1_starts_paused() {
        assert_eq!(opening(None, false, || true), Opening::Lately);
        let now = 1_000_000;
        // Never injected: 29 s ago is lately, 30 s is not.
        assert!(recent_local_input(now, now - 29_000, (0, 0)));
        assert!(!recent_local_input(now, now - 30_000, (0, 0)));
        // pc1's last input is our injection's echo, up to 300 ms after it
        // (a tick before it, the clock's grain).
        let injected = now - 5_000;
        let once = (injected, injected);
        assert!(!recent_local_input(now, injected, once));
        assert!(!recent_local_input(now, injected + 300, once));
        assert!(!recent_local_input(now, injected - 15, once));
        // Later, or well before: someone's.
        assert!(recent_local_input(now, injected + 301, once));
        assert!(recent_local_input(now, injected - 1_000, once));
    }

    #[test]
    fn a_long_paste_s_last_keys_are_still_our_echo() {
        let now = 1_000_000;
        // One `SendInput` of thousands of keys: began 8 s ago, its last
        // event seen by the hooks 2 s ago.
        let paste = (now - 8_000, now - 2_000);
        assert!(!recent_local_input(now, now - 2_000, paste));
        assert!(!recent_local_input(now, now - 5_000, paste));
        // `SendInput` returned after its last event: still ours.
        assert!(!recent_local_input(
            now,
            now - 6_000,
            (now - 8_000, now - 1_000)
        ));
        // After its last sign, or before it began: someone's.
        assert!(recent_local_input(now, now - 1_699, paste));
        assert!(recent_local_input(now, now - 9_000, paste));
    }

    #[test]
    fn pc1_idle_counts_from_the_last_input_our_replays_aside() {
        let now = 10_000_000;
        let ten_minutes = 600_000;
        // Alexis typed 9 minutes ago: at pc1; 10 minutes: gone.
        assert!(local_input_within(now, now - 540_000, (0, 0), ten_minutes));
        assert!(!local_input_within(now, now - 600_000, (0, 0), ten_minutes));
        // The last input is a replay of the Mac's: nobody at pc1.
        let replay = (now - 60_000, now - 60_000);
        assert!(!local_input_within(now, now - 60_000, replay, ten_minutes));
        assert!(local_input_within(now, now - 30_000, replay, ten_minutes));
        // The idle itself: unknown behind a replay.
        assert_eq!(local_idle(now, now - 540_000, (0, 0)), Some(540_000));
        assert_eq!(local_idle(now, now - 60_000, replay), None);
    }

    #[test]
    fn a_pause_ends_with_its_window() {
        assert!(pause_holds(7, Some(7)));
        // Closed, or another window opened for the pane since.
        assert!(!pause_holds(7, None));
        assert!(!pause_holds(7, Some(9)));
    }

    #[test]
    fn someone_seen_before_the_previous_mirror_paused_pauses_the_next() {
        assert!(start_paused(true, true, false));
        // « Reprendre la main »: Alexis takes it back anyway.
        assert!(!start_paused(true, true, true));
        // Nobody seen, or no mirror filmed to have seen them.
        assert!(!start_paused(false, true, false));
        assert!(!start_paused(true, false, false));
    }

    #[test]
    fn hooks_that_never_answer_leave_no_second_thread() {
        let mut slot = HookSlot::new();
        assert_eq!(slot.begin(), Ok(true));
        // No answer within the delay: not on, and no other thread starts.
        assert!(!slot.settle());
        assert!(slot.begin().is_err());
        // It answers late: told to unhook and end; the next start may go.
        assert!(!slot.ready(40, true));
        assert_eq!(slot.take(), 0);
        assert_eq!(slot.begin(), Ok(true));
        assert!(slot.ready(44, true));
        assert!(slot.settle());
        assert_eq!(slot.begin(), Ok(false));
        assert_eq!(slot.take(), 44);
        // Hooks not set: not on, the next start may try again.
        assert_eq!(slot.begin(), Ok(true));
        assert!(!slot.ready(48, false));
        assert!(!slot.settle());
        assert_eq!(slot.begin(), Ok(true));
    }

    #[test]
    fn only_our_marked_injected_input_is_ours() {
        assert!(ours(true, INPUT_MARK));
        assert!(!ours(false, INPUT_MARK));
        assert!(!ours(true, 0));
        assert!(!ours(false, 0));
    }

    #[test]
    fn text_is_typed_unit_by_unit_line_breaks_apart() {
        assert_eq!(
            text_strokes("a\r\nb\nc\r"),
            vec![
                Stroke::Unit('a' as u16),
                Stroke::LineBreak,
                Stroke::Unit('b' as u16),
                Stroke::LineBreak,
                Stroke::Unit('c' as u16),
                Stroke::LineBreak,
            ]
        );
        // Outside the basic plane: its surrogate pair.
        assert_eq!(
            text_strokes("é😀"),
            vec![
                Stroke::Unit(0xE9),
                Stroke::Unit(0xD83D),
                Stroke::Unit(0xDE00)
            ]
        );
    }

    #[test]
    fn wheel_pixels_add_up_to_notches() {
        let mut rest = 0.0;
        assert_eq!(wheel_units(100.0, &mut rest), 120);
        assert_eq!(wheel_units(-100.0, &mut rest), -120);
        // A trackpad's small steps are not lost: 1.5 units each.
        let steps: Vec<i32> = (0..4).map(|_| wheel_units(1.25, &mut rest)).collect();
        assert_eq!(steps, vec![1, 2, 1, 2]);
        assert_eq!(wheel_units(f64::NAN, &mut rest), 0);
    }

    #[test]
    fn the_mac_s_input_reads_as_the_relay_rebuilds_it() {
        let mouse: MirrorInput = serde_json::from_value(serde_json::json!({
            "kind": "mouse", "type": "down", "x": 0.25, "y": 1, "button": "left",
            "clickCount": 1, "modifiers": 4
        }))
        .unwrap();
        assert!(matches!(
            mouse,
            MirrorInput::Mouse {
                action: Press::Down,
                button: Button::Left,
                modifiers: 4,
                ..
            }
        ));
        let key: MirrorInput = serde_json::from_value(serde_json::json!({
            "kind": "key", "type": "up", "code": "KeyC", "key": "c", "modifiers": 0
        }))
        .unwrap();
        assert!(matches!(
            key,
            MirrorInput::Key {
                action: Press::Up,
                ..
            }
        ));
        let text: MirrorInput =
            serde_json::from_value(serde_json::json!({ "kind": "text", "text": "hé" })).unwrap();
        assert!(matches!(text, MirrorInput::Text { .. }));
        let wheel: MirrorInput = serde_json::from_value(serde_json::json!({
            "kind": "wheel", "x": 0.5, "y": 0.5, "dx": 0, "dy": -40.5, "modifiers": 0
        }))
        .unwrap();
        assert!(matches!(wheel, MirrorInput::Wheel { .. }));
    }

    #[test]
    fn the_frame_s_pane_comes_first() {
        let json = serde_json::to_string(&MirrorFrame {
            pane_id: "abc",
            data: "xyz".into(),
            width: 2,
            height: 1,
        })
        .unwrap();
        assert!(json.starts_with(r#"{"paneId":"abc","#), "{json}");
    }

    /// The Mac copied in the filmed window: a key played 300 ms ago, the
    /// filmed Chrome's text of 12 bytes.
    fn copied() -> ClipboardChange {
        ClipboardChange {
            live: true,
            played_ago: Some(300),
            local: false,
            foreground_filmed: true,
            owner_filmed: true,
            text: true,
            bytes: 12,
        }
    }

    #[test]
    fn the_mac_s_copy_in_the_filmed_window_goes_to_the_mac() {
        assert_eq!(copy_for_mac(copied()), Ok(()));
        let longest = ClipboardChange {
            played_ago: Some(COPY_AFTER_INPUT_MS - 1),
            bytes: COPY_MAX_BYTES,
            ..copied()
        };
        assert_eq!(copy_for_mac(longest), Ok(()));
    }

    #[test]
    fn no_copy_leaves_unless_the_mirror_is_filmed() {
        let paused = ClipboardChange {
            live: false,
            ..copied()
        };
        assert!(copy_for_mac(paused).is_err());
        assert!(copy_gate(paused).is_err());
    }

    #[test]
    fn no_copy_leaves_without_a_key_or_click_of_the_mac_s_lately() {
        // None since the mirror was filmed: what pc1 held at the open, or
        // copied before a resume, stays.
        let never = ClipboardChange {
            played_ago: None,
            ..copied()
        };
        assert!(copy_for_mac(never).is_err());
        let late = ClipboardChange {
            played_ago: Some(COPY_AFTER_INPUT_MS),
            ..copied()
        };
        assert!(copy_for_mac(late).is_err());
        assert!(copy_gate(late).is_err());
    }

    #[test]
    fn no_copy_leaves_once_someone_used_pc1() {
        let local = ClipboardChange {
            local: true,
            ..copied()
        };
        assert!(copy_for_mac(local).is_err());
        assert!(copy_gate(local).is_err());
    }

    #[test]
    fn no_copy_leaves_unless_the_filmed_window_is_in_front() {
        // Alexis's own Chrome in front: same process as the filmed window
        // (every profile shares it), its copy stays on pc1.
        let elsewhere = ClipboardChange {
            foreground_filmed: false,
            ..copied()
        };
        assert!(copy_for_mac(elsewhere).is_err());
        assert!(copy_gate(elsewhere).is_err());
    }

    #[test]
    fn only_the_filmed_chrome_s_copy_leaves() {
        // Another program wrote the clipboard (a password manager, the
        // clipboard's sync).
        let other = ClipboardChange {
            owner_filmed: false,
            ..copied()
        };
        assert!(copy_for_mac(other).is_err());
    }

    #[test]
    fn only_text_leaves() {
        let picture = ClipboardChange {
            text: false,
            ..copied()
        };
        assert!(copy_for_mac(picture).is_err());
    }

    #[test]
    fn a_copy_over_1_mib_stays_on_pc1() {
        let long = ClipboardChange {
            bytes: COPY_MAX_BYTES + 1,
            ..copied()
        };
        assert!(copy_for_mac(long).is_err());
    }

    #[test]
    fn the_copy_s_pane_comes_first() {
        let json = serde_json::to_string(&MirrorClipboard {
            pane_id: "abc",
            text: "été",
        })
        .unwrap();
        assert_eq!(json, r#"{"paneId":"abc","text":"été"}"#);
    }

    fn key(code: &str, key: &str, modifiers: u8) -> MirrorInput {
        MirrorInput::Key {
            action: Press::Down,
            code: code.into(),
            key: key.into(),
            modifiers,
        }
    }

    fn click(action: Press, button: Button) -> MirrorInput {
        MirrorInput::Mouse {
            action,
            x: 0.5,
            y: 0.5,
            button,
            _click_count: 1,
            modifiers: 0,
        }
    }

    #[test]
    fn cmd_c_cmd_x_and_a_left_click_may_copy() {
        assert!(may_copy(&key("KeyC", "c", 4)));
        assert!(may_copy(&key("KeyX", "x", 2)));
        // An AZERTY Mac: Cmd+C keeps its letter.
        assert!(may_copy(&key("KeyC", "c", 4 | 8)));
        // Chrome's « Copier », a page's copy button.
        assert!(may_copy(&click(Press::Up, Button::Left)));
    }

    #[test]
    fn other_inputs_never_open_the_copy_window() {
        assert!(!may_copy(&key("KeyC", "c", 0)));
        assert!(!may_copy(&key("KeyV", "v", 4)));
        assert!(!may_copy(&key("Enter", "Enter", 0)));
        assert!(!may_copy(&MirrorInput::Key {
            action: Press::Up,
            code: "KeyC".into(),
            key: "c".into(),
            modifiers: 4,
        }));
        assert!(!may_copy(&click(Press::Down, Button::Left)));
        assert!(!may_copy(&click(Press::Up, Button::Right)));
        assert!(!may_copy(&click(Press::Move, Button::None)));
        assert!(!may_copy(&MirrorInput::Wheel {
            x: 0.5,
            y: 0.5,
            dx: 0.0,
            dy: 120.0,
            modifiers: 0,
        }));
        assert!(!may_copy(&MirrorInput::Text { text: "c".into() }));
    }

    /// A browser window of the filmed window's Chrome (style 16C80000).
    fn browser_window() -> Under {
        Under {
            same_process: true,
            caption: true,
            ..Under::default()
        }
    }

    #[test]
    fn the_filmed_window_itself_takes_the_click() {
        assert!(belongs_to_filmed(Under {
            filmed: true,
            ..browser_window()
        }));
    }

    #[test]
    fn a_popup_the_filmed_window_owns_takes_the_click() {
        // A menu, a list, the passwords' list.
        assert!(belongs_to_filmed(Under {
            owned_by_filmed: true,
            same_process: true,
            popup: true,
            owned: true,
            ..Under::default()
        }));
    }

    #[test]
    fn an_unowned_popup_of_chrome_takes_the_click() {
        assert!(belongs_to_filmed(Under {
            same_process: true,
            popup: true,
            ..Under::default()
        }));
    }

    #[test]
    fn another_browser_window_of_the_same_chrome_is_refused() {
        // Alexis's own Chrome (another profile), in the same process.
        assert!(!belongs_to_filmed(browser_window()));
    }

    #[test]
    fn a_bubble_another_browser_window_owns_is_refused() {
        // Style 96000000: a popup without caption, owned by Alexis's own
        // Chrome window.
        assert!(!belongs_to_filmed(Under {
            same_process: true,
            popup: true,
            owned: true,
            ..Under::default()
        }));
    }

    #[test]
    fn a_captioned_popup_of_chrome_is_refused() {
        assert!(!belongs_to_filmed(Under {
            popup: true,
            ..browser_window()
        }));
    }

    #[test]
    fn another_app_s_window_is_refused() {
        assert!(!belongs_to_filmed(Under {
            popup: true,
            ..Under::default()
        }));
        assert!(!belongs_to_filmed(Under {
            caption: true,
            ..Under::default()
        }));
    }
}
