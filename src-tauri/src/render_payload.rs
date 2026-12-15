//! A pane's frame as the page draws it (`terminal-render`): the cells of a
//! `TerminalState` grouped into runs that look alike.
//!
//! Shared with the Mac app, which includes this file by `#[path]`
//! (`mac/src-tauri/src/sessions.rs`): both send the same JSON. It uses no
//! module of the crate but `terminal_state`, included the same way there.

use std::sync::atomic::{AtomicU32, Ordering};

use serde::Serialize;
use termwiz::color::ColorAttribute;

use crate::terminal_state::{MouseEncoding, MouseProtocol, TerminalCell, TerminalState};

#[derive(Serialize, Clone, PartialEq, Eq)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum CellColor {
    /// Default fg/bg — frontend resolves via the active palette.
    Default,
    /// ANSI 16 index (0..15) — frontend remaps via the active palette.
    Ansi { idx: u8 },
    /// xterm-256 cube/grayscale (already resolved to a hex) or true RGB. Palette-independent.
    Rgb { value: String },
}

#[derive(Serialize, Clone)]
pub struct CellRun {
    pub text: String,
    pub fg: CellColor,
    pub bg: CellColor,
    pub bold: bool,
    pub italic: bool,
    /// 0 = none, 1 = single, 2 = double, 3 = curly, 4 = dotted, 5 = dashed.
    pub underline_style: u8,
    pub strikethrough: bool,
    pub inverse: bool,
    /// SGR 2 (faint/dim). Renderer blends fg 50% toward bg.
    pub dim: bool,
    /// OSC 8 hyperlink target. `None` for non-hyperlink cells.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub hyperlink: Option<String>,
    /// Visual cell width per char in the run: 1 for normal, 2 for CJK / emoji.
    /// All chars in a run share the same width — runs split at width transitions.
    pub cell_width: u8,
}

#[derive(Serialize, Clone)]
pub struct RenderPayload {
    pub session_id: String,
    pub cols: u16,
    pub rows: u16,
    pub cursor_row: u16,
    pub cursor_col: u16,
    pub cursor_visible: bool,
    pub title: String,
    pub lines: Vec<Vec<CellRun>>,
    /// 0 = at the bottom (live). N = scrolled N lines into history.
    pub scroll_offset: u32,
    /// Maximum scroll offset = scrollback line count. 0 on alt screen.
    pub scroll_max: u32,
    /// Active mouse tracking protocol: 0=off, 1=X10 (1000), 2=button-event (1002),
    /// 3=any-event (1003). The frontend uses this to decide whether to forward
    /// mouse events to the PTY or run the local drag-select / click-to-open path.
    pub mouse_protocol: u8,
    /// True iff the running app enabled SGR encoding (mode 1006). Else legacy X10.
    pub mouse_sgr: bool,
    /// True iff the running app enabled bracketed paste (DEC mode 2004).
    /// The frontend wraps clipboard content with `\x1b[200~` … `\x1b[201~` when set.
    pub bracketed_paste: bool,
    /// Per visible row, the conversation message block it belongs to:
    /// 0 = none, 1 = user (`❯`), 2 = Claude (white `●`). The frontend paints
    /// a subtle background tint behind rows of kind 1/2.
    pub line_kinds: Vec<u8>,
}

/// Wez-inspired ANSI 16 palette for index 0..15.
const ANSI_16: [(u8, u8, u8); 16] = [
    (0x0a, 0x0a, 0x0a),
    (0xe5, 0x53, 0x4b),
    (0x84, 0xc4, 0x52),
    (0xee, 0xae, 0x4c),
    (0x4f, 0x9d, 0xff),
    (0xc6, 0x71, 0xff),
    (0x4e, 0xd1, 0xc7),
    (0xd0, 0xd0, 0xd0),
    (0x55, 0x55, 0x55),
    (0xff, 0x6b, 0x68),
    (0xa6, 0xe2, 0x6f),
    (0xff, 0xc7, 0x66),
    (0x71, 0xb1, 0xff),
    (0xd6, 0x96, 0xff),
    (0x6c, 0xe5, 0xdb),
    (0xfa, 0xfa, 0xfa),
];

fn xterm_256_to_rgb(idx: u8) -> (u8, u8, u8) {
    if idx < 16 {
        return ANSI_16[idx as usize];
    }
    if idx >= 232 {
        let v = 8 + (idx - 232) as u16 * 10;
        let v = v.min(255) as u8;
        return (v, v, v);
    }
    let i = idx - 16;
    let r = i / 36;
    let g = (i / 6) % 6;
    let b = i % 6;
    let levels = [0u8, 95, 135, 175, 215, 255];
    (levels[r as usize], levels[g as usize], levels[b as usize])
}

fn color_to_cell(color: &ColorAttribute) -> CellColor {
    match color {
        ColorAttribute::Default => CellColor::Default,
        ColorAttribute::PaletteIndex(i) if *i < 16 => CellColor::Ansi { idx: *i },
        ColorAttribute::PaletteIndex(i) => {
            let (r, g, b) = xterm_256_to_rgb(*i);
            CellColor::Rgb {
                value: format!("#{r:02x}{g:02x}{b:02x}"),
            }
        }
        ColorAttribute::TrueColorWithDefaultFallback(srgba)
        | ColorAttribute::TrueColorWithPaletteFallback(srgba, _) => {
            let r = (srgba.0.clamp(0.0, 1.0) * 255.0).round() as u8;
            let g = (srgba.1.clamp(0.0, 1.0) * 255.0).round() as u8;
            let b = (srgba.2.clamp(0.0, 1.0) * 255.0).round() as u8;
            CellColor::Rgb {
                value: format!("#{r:02x}{g:02x}{b:02x}"),
            }
        }
    }
}

struct RunParts<'a> {
    text: String,
    fg: CellColor,
    bg: CellColor,
    bold: bool,
    italic: bool,
    underline_style: u8,
    strikethrough: bool,
    inverse: bool,
    dim: bool,
    hyperlink: Option<&'a String>,
    cell_width: u8,
}

fn cell_to_run_parts(cell: &TerminalCell) -> RunParts<'_> {
    let attrs = &cell.attrs;
    let text = if cell.text.is_empty() {
        " ".to_string()
    } else {
        cell.text.clone()
    };
    RunParts {
        text,
        fg: color_to_cell(&attrs.fg),
        bg: color_to_cell(&attrs.bg),
        bold: attrs.bold,
        italic: attrs.italic,
        underline_style: attrs.underline,
        strikethrough: attrs.strikethrough,
        inverse: attrs.reverse,
        dim: attrs.dim,
        hyperlink: attrs.hyperlink.as_ref(),
        cell_width: cell.width.max(1),
    }
}

/// The frame of `term` for the pane `session_id`, at its scroll offset
/// (clamped to the history it still holds, and stored back if it moved).
pub fn render_payload(
    session_id: &str,
    term: &mut TerminalState,
    scroll_offset: &AtomicU32,
) -> RenderPayload {
    let (rows, cols) = term.screen_size();
    let (cursor_row, cursor_col) = term.cursor_position();
    let cursor_visible = term.cursor_visible();
    let title = term.title().to_string();

    let raw_offset = scroll_offset.load(Ordering::Acquire);
    let offset = term.clamp_scroll(raw_offset);
    if offset != raw_offset {
        scroll_offset.store(offset, Ordering::Release);
    }

    let blank = TerminalCell::default();
    let mut lines: Vec<Vec<CellRun>> = Vec::with_capacity(rows as usize);

    for row in 0..rows {
        let mut runs: Vec<CellRun> = Vec::new();
        let mut current: Option<CellRun> = None;

        for col in 0..cols {
            let cell = term.cell_at(offset, row, col).unwrap_or(&blank);
            // Skip continuation cells: their main on the left has already
            // contributed the grapheme; emitting an extra run for them would
            // double-render the wide char.
            if cell.width == 0 {
                continue;
            }
            let parts = cell_to_run_parts(cell);

            match current.as_mut() {
                Some(run)
                    if run.fg == parts.fg
                        && run.bg == parts.bg
                        && run.bold == parts.bold
                        && run.italic == parts.italic
                        && run.underline_style == parts.underline_style
                        && run.strikethrough == parts.strikethrough
                        && run.inverse == parts.inverse
                        && run.dim == parts.dim
                        && run.hyperlink.as_deref() == parts.hyperlink.map(|s| s.as_str())
                        && run.cell_width == parts.cell_width =>
                {
                    run.text.push_str(&parts.text);
                }
                _ => {
                    if let Some(run) = current.take() {
                        runs.push(run);
                    }
                    current = Some(CellRun {
                        text: parts.text,
                        fg: parts.fg,
                        bg: parts.bg,
                        bold: parts.bold,
                        italic: parts.italic,
                        underline_style: parts.underline_style,
                        strikethrough: parts.strikethrough,
                        inverse: parts.inverse,
                        dim: parts.dim,
                        hyperlink: parts.hyperlink.cloned(),
                        cell_width: parts.cell_width,
                    });
                }
            }
        }

        if let Some(run) = current.take() {
            runs.push(run);
        }
        lines.push(runs);
    }

    let scroll_max = term.scrollback_len() as u32;
    let mouse_protocol = match term.mouse_protocol() {
        MouseProtocol::None => 0,
        MouseProtocol::X10 => 1,
        MouseProtocol::ButtonEvent => 2,
        MouseProtocol::AnyEvent => 3,
    };
    let mouse_sgr = matches!(term.mouse_encoding(), MouseEncoding::Sgr);
    let bracketed_paste = term.bracketed_paste();
    let line_kinds = term.visible_line_kinds(offset);
    RenderPayload {
        session_id: session_id.to_string(),
        cols,
        rows,
        cursor_row,
        cursor_col,
        cursor_visible,
        title,
        lines,
        scroll_offset: offset,
        scroll_max,
        mouse_protocol,
        mouse_sgr,
        bracketed_paste,
        line_kinds,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The page of pc1, the phone and the Mac all read these names: the Mac's
    /// frames must stay pc1's.
    #[test]
    fn the_frame_keeps_its_json_names() {
        let mut term = TerminalState::new(2, 4);
        term.advance_bytes(b"\x1b[1;31mab\x1b[0m");
        let offset = AtomicU32::new(7);
        let payload = render_payload("p1", &mut term, &offset);
        // No history yet: the offset is pulled back to the live bottom.
        assert_eq!(offset.load(Ordering::Acquire), 0);
        let json = serde_json::to_value(&payload).unwrap();
        let mut keys: Vec<&str> = json
            .as_object()
            .unwrap()
            .keys()
            .map(|k| k.as_str())
            .collect();
        keys.sort_unstable();
        assert_eq!(
            keys,
            [
                "bracketed_paste",
                "cols",
                "cursor_col",
                "cursor_row",
                "cursor_visible",
                "line_kinds",
                "lines",
                "mouse_protocol",
                "mouse_sgr",
                "rows",
                "scroll_max",
                "scroll_offset",
                "session_id",
                "title"
            ]
        );
        assert_eq!(json["session_id"], "p1");
        let run = &json["lines"][0][0];
        assert_eq!(run["text"], "ab");
        assert_eq!(run["fg"], serde_json::json!({ "kind": "ansi", "idx": 1 }));
        assert_eq!(run["bg"], serde_json::json!({ "kind": "default" }));
        assert_eq!(run["bold"], true);
        assert_eq!(run["cell_width"], 1);
        assert!(run.get("hyperlink").is_none());
        for key in [
            "italic",
            "underline_style",
            "strikethrough",
            "inverse",
            "dim",
        ] {
            assert!(run.get(key).is_some(), "{key}");
        }
    }
}
