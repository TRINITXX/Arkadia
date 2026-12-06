//! A past session, read whole for the recent-sessions layer's preview: every
//! message of the conversation, compactions crossed, shaped as the Agent SDK's
//! `SessionMessage` so the chat's own `reduceChat` builds the column from it,
//! and lean enough to cross the IPC (tool output and thoughts cut short).
//!
//! The chain rebuild follows the SDK's `getSessionMessages` (leaf choice, a
//! message's sibling lines, which lines it drops) with two differences: it
//! also steps over a compaction (`logicalParentUuid`), where the SDK stops, so
//! everything before it is kept; and it reads a transcript as a stream, one
//! line at a time, keeping each message already lightened.

use serde::Deserialize;
use serde_json::{json, Map, Value};
use std::collections::{HashMap, HashSet};
use std::fs::File;
use std::io::{BufRead, BufReader};
use std::path::Path;

/// A tool result's text, a tool's structured output stream.
const RESULT_CHARS: usize = 2_000;
/// Each string of a tool call's input.
const INPUT_CHARS: usize = 4_000;
const THINKING_CHARS: usize = 3_000;
/// A file change's diff: lines kept in all, and characters of each.
const PATCH_LINES: usize = 300;
const PATCH_LINE_CHARS: usize = 400;

/// The fields of a transcript line this module reads; any other is skipped
/// by the parser without being built (a line can hold megabytes).
#[derive(Deserialize)]
struct RawLine {
    #[serde(rename = "type")]
    kind: Option<String>,
    uuid: Option<String>,
    #[serde(rename = "parentUuid")]
    parent_uuid: Option<String>,
    #[serde(rename = "logicalParentUuid")]
    logical_parent_uuid: Option<String>,
    #[serde(rename = "isSidechain")]
    is_sidechain: Option<bool>,
    #[serde(rename = "teamName")]
    team_name: Option<Value>,
    timestamp: Option<String>,
    #[serde(rename = "sessionId")]
    session_id: Option<String>,
    #[serde(rename = "isMeta")]
    is_meta: Option<bool>,
    #[serde(rename = "isCompactSummary")]
    is_compact_summary: Option<bool>,
    #[serde(rename = "sourceToolAssistantUUID")]
    source_tool_assistant: Option<String>,
    message: Option<Value>,
    #[serde(rename = "toolUseResult")]
    tool_use_result: Option<Value>,
    error: Option<Value>,
    origin: Option<Value>,
    attachment: Option<Value>,
}

#[derive(Clone, Copy, PartialEq)]
enum Kind {
    User,
    Assistant,
    /// A queued command (what the user typed while Claude worked, or a
    /// task notification): becomes a user message when a reply follows it.
    Queued,
    /// `system`, `attachment`, `progress`: links of the chain, never shown.
    Other,
}

/// What the rebuild keeps of a line.
struct Node {
    kind: Kind,
    parent: Option<String>,
    logical_parent: Option<String>,
    /// Line position in the file (the last one of a repeated uuid).
    order: usize,
    /// Can end the conversation: not a team's, not progress nor a fork's brief.
    leaf_ok: bool,
    meta: bool,
    compact_summary: bool,
    /// Meta, yet shown (a peer's or a channel's message).
    meta_shown: bool,
    timestamp: String,
    /// An assistant message's API id (its lines, one per block, share it).
    msg_id: Option<String>,
    tool_use_ids: Vec<String>,
    tool_result_ids: Vec<String>,
    source_tool_assistant: Option<String>,
    /// The lightened message, for the lines shown.
    out: Option<Value>,
}

impl Node {
    fn is_tool_result(&self) -> bool {
        self.kind == Kind::User && self.parent.is_some() && !self.tool_result_ids.is_empty()
    }
}

/// The session's messages in conversation order (see the module doc).
#[tauri::command(async)]
pub fn session_preview(path: String) -> Result<Vec<Value>, String> {
    preview(Path::new(&path))
}

fn preview(path: &Path) -> Result<Vec<Value>, String> {
    // The page hands the path over: only a drive letter is opened, never a
    // network share or a device.
    if !crate::media::is_on_local_disk(path) {
        return Err("session_preview: not a local file".into());
    }
    let file = File::open(path).map_err(|e| format!("session_preview: {e}"))?;
    let stem = path
        .file_stem()
        .map(|s| s.to_string_lossy().into_owned())
        .unwrap_or_default();
    let (nodes, index) = read_nodes(file, &stem);
    let Some(start) = pick_start(&nodes, &index) else {
        return Ok(Vec::new());
    };
    let chain = walk_up(&nodes, &index, start);
    let list = with_siblings(&nodes, &index, chain);
    Ok(finish(&nodes, &list))
}

/// `Some` when a line's `teamName` is truthy, as the SDK reads it.
fn truthy(v: &Option<Value>) -> bool {
    match v {
        None | Some(Value::Null) | Some(Value::Bool(false)) => false,
        Some(Value::String(s)) => !s.is_empty(),
        Some(_) => true,
    }
}

fn str_of<'a>(v: &'a Value, key: &str) -> Option<&'a str> {
    v.get(key).and_then(Value::as_str)
}

/// Origins a meta line keeps showing under (the SDK's `OR`).
fn shown_origin(origin: &Option<Value>) -> bool {
    matches!(
        origin.as_ref().and_then(|o| str_of(o, "kind")),
        Some("channel" | "observer" | "observer-activity" | "slack-ping" | "peer")
    )
}

/// Reads the file line by line: the nodes in first-seen order, and each
/// uuid's place among them.
fn read_nodes(file: File, stem: &str) -> (Vec<Node>, HashMap<String, usize>) {
    let mut reader = BufReader::with_capacity(1 << 20, file);
    let mut buf: Vec<u8> = Vec::new();
    let mut nodes: Vec<Node> = Vec::new();
    let mut index: HashMap<String, usize> = HashMap::new();
    let mut line_no = 0usize;
    loop {
        buf.clear();
        match reader.read_until(b'\n', &mut buf) {
            Ok(0) | Err(_) => break,
            Ok(_) => {}
        }
        line_no += 1;
        let Ok(line) = serde_json::from_slice::<RawLine>(&buf) else {
            continue;
        };
        let (Some(kind), Some(uuid)) = (line.kind.clone(), line.uuid.clone()) else {
            continue;
        };
        if line.is_sidechain == Some(true) {
            continue;
        }
        let Some(node) = to_node(&kind, line, stem, line_no) else {
            continue;
        };
        match index.get(&uuid) {
            Some(&i) => nodes[i] = node,
            None => {
                index.insert(uuid, nodes.len());
                nodes.push(node);
            }
        }
    }
    (nodes, index)
}

fn to_node(kind: &str, line: RawLine, stem: &str, line_no: usize) -> Option<Node> {
    let team = truthy(&line.team_name);
    let meta = line.is_meta == Some(true);
    let progress = kind == "progress";
    let fork_brief = kind == "attachment"
        && line.attachment.as_ref().and_then(|a| str_of(a, "type")) == Some("fork_briefing");
    let mut node = Node {
        kind: Kind::Other,
        parent: line.parent_uuid.clone(),
        logical_parent: line.logical_parent_uuid.clone(),
        order: line_no,
        leaf_ok: !team && !progress && !fork_brief,
        meta,
        compact_summary: line.is_compact_summary == Some(true),
        meta_shown: meta && shown_origin(&line.origin),
        timestamp: line.timestamp.clone().unwrap_or_default(),
        msg_id: None,
        tool_use_ids: Vec::new(),
        tool_result_ids: Vec::new(),
        source_tool_assistant: line.source_tool_assistant.clone(),
        out: None,
    };
    let session_id = line.session_id.clone().unwrap_or_else(|| stem.to_string());
    match kind {
        "user" | "assistant" => {
            node.kind = if kind == "user" {
                Kind::User
            } else {
                Kind::Assistant
            };
            let message = line.message.as_ref()?;
            if node.kind == Kind::Assistant {
                node.msg_id = str_of(message, "id").map(str::to_string);
            }
            for block in message
                .get("content")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
            {
                match str_of(block, "type") {
                    Some("tool_use") if node.kind == Kind::Assistant => {
                        if let Some(id) = str_of(block, "id") {
                            node.tool_use_ids.push(id.to_string());
                        }
                    }
                    Some("tool_result") => {
                        if let Some(id) = str_of(block, "tool_use_id") {
                            node.tool_result_ids.push(id.to_string());
                        }
                    }
                    _ => {}
                }
            }
            if !team {
                node.out = Some(shape(
                    &line,
                    message.clone(),
                    &line.uuid.clone()?,
                    session_id,
                ));
            }
        }
        "attachment" => {
            let attachment = line.attachment.as_ref()?;
            if str_of(attachment, "type") == Some("queued_command") {
                node.kind = Kind::Queued;
                // A forwarded intent is the SDK's own, never a user's message.
                let prompt = attachment.get("prompt");
                let usable = matches!(prompt, Some(Value::String(_) | Value::Array(_)))
                    && attachment.get("forwardedIntent").is_none_or(Value::is_null);
                let attachment_meta =
                    attachment.get("isMeta").and_then(Value::as_bool) == Some(true);
                let origin = attachment.get("origin").cloned();
                if usable && !team && (!attachment_meta || shown_origin(&origin)) {
                    // The uuid the message is known by: its source's, if any.
                    let uuid = str_of(attachment, "source_uuid")
                        .filter(|s| !s.is_empty())
                        .map(str::to_string)
                        .or_else(|| line.uuid.clone())?;
                    let message = json!({
                        "role": "user",
                        "content": prompt.cloned().unwrap_or(Value::Null),
                    });
                    let fake = RawLine {
                        is_meta: Some(attachment_meta),
                        origin,
                        tool_use_result: None,
                        error: None,
                        ..line
                    };
                    node.out = Some(shape(&fake, message, &uuid, session_id));
                }
            }
        }
        _ => {}
    }
    Some(node)
}

/// A line's message in the SDK's `SessionMessage` shape, lightened.
fn shape(line: &RawLine, message: Value, uuid: &str, session_id: String) -> Value {
    let role = if line.kind.as_deref() == Some("assistant") {
        "assistant"
    } else {
        "user"
    };
    let mut msg = Map::new();
    msg.insert("role".into(), json!(role));
    let mut content = Value::Null;
    if let Value::Object(mut m) = message {
        content = m.remove("content").unwrap_or(Value::Null);
        for key in ["id", "model"] {
            if let Some(v) = m.remove(key) {
                if v.is_string() {
                    msg.insert(key.into(), v);
                }
            }
        }
    }
    msg.insert(
        "content".into(),
        lighten_content(content, role == "assistant"),
    );
    let mut out = Map::new();
    out.insert("type".into(), json!(role));
    out.insert("uuid".into(), json!(uuid));
    out.insert(
        "timestamp".into(),
        json!(line.timestamp.clone().unwrap_or_default()),
    );
    out.insert("session_id".into(), json!(session_id));
    out.insert("parent_tool_use_id".into(), Value::Null);
    out.insert("message".into(), Value::Object(msg));
    // The fields `reduceChat` reads of a message, and no other.
    if line.is_meta == Some(true) {
        out.insert("isMeta".into(), json!(true));
    }
    if let Some(Value::String(e)) = &line.error {
        out.insert("error".into(), json!(e));
    }
    if let Some(Value::Object(o)) = &line.origin {
        let mut origin = Value::Object(o.clone());
        cut_strings(&mut origin, INPUT_CHARS);
        out.insert("origin".into(), origin);
    }
    if let Some(result) = line.tool_use_result.clone().and_then(light_result) {
        out.insert("tool_use_result".into(), result);
    }
    Value::Object(out)
}

/// `text` cut to `max` characters, « … » after the cut (never inside a character).
fn cut(text: &str, max: usize) -> String {
    match text.char_indices().nth(max) {
        None => text.to_string(),
        Some((at, _)) => format!("{}…", &text[..at]),
    }
}

/// Every string of a value cut to `max` characters, at any depth.
fn cut_strings(v: &mut Value, max: usize) {
    match v {
        Value::String(s) => {
            if s.char_indices().nth(max).is_some() {
                *s = cut(s, max);
            }
        }
        Value::Array(a) => a.iter_mut().for_each(|x| cut_strings(x, max)),
        Value::Object(o) => o.values_mut().for_each(|x| cut_strings(x, max)),
        _ => {}
    }
}

/// A tool result's text, as the chat reads it (`resultText`): the text
/// blocks and the tool references, never an image.
fn result_text(content: Value) -> String {
    match content {
        Value::String(s) => cut(&s, RESULT_CHARS),
        Value::Array(blocks) => {
            let parts: Vec<String> = blocks
                .iter()
                .filter_map(|b| match str_of(b, "type") {
                    Some("text") => str_of(b, "text").map(|t| cut(t, RESULT_CHARS)),
                    Some("tool_reference") => {
                        Some(format!("→ {}", str_of(b, "tool_name").unwrap_or_default()))
                    }
                    _ => None,
                })
                .filter(|s| !s.is_empty())
                .collect();
            cut(&parts.join("\n"), RESULT_CHARS)
        }
        _ => String::new(),
    }
}

/// A message's content, lightened block by block. An assistant's blocks keep
/// their rank (the chat's item ids carry it): a block the chat ignores stays
/// as its bare type.
fn lighten_content(content: Value, assistant: bool) -> Value {
    let Value::Array(blocks) = content else {
        return content;
    };
    let mut out = Vec::with_capacity(blocks.len());
    for block in blocks {
        let Value::Object(mut b) = block else {
            continue;
        };
        let kind = b
            .get("type")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        match kind.as_str() {
            "text" => out.push(Value::Object(b)),
            "tool_use" => {
                let mut input = b.remove("input").unwrap_or(Value::Null);
                cut_strings(&mut input, INPUT_CHARS);
                out.push(json!({
                    "type": "tool_use",
                    "id": b.remove("id").unwrap_or(Value::Null),
                    "name": b.remove("name").unwrap_or(Value::Null),
                    "input": input,
                }));
            }
            "tool_result" => {
                let mut block = Map::new();
                block.insert("type".into(), json!("tool_result"));
                block.insert(
                    "tool_use_id".into(),
                    b.remove("tool_use_id").unwrap_or(Value::Null),
                );
                block.insert(
                    "content".into(),
                    json!(result_text(b.remove("content").unwrap_or(Value::Null))),
                );
                if b.get("is_error").and_then(Value::as_bool) == Some(true) {
                    block.insert("is_error".into(), json!(true));
                }
                out.push(Value::Object(block));
            }
            "thinking" => {
                let text = b.remove("thinking").unwrap_or(Value::Null);
                out.push(json!({
                    "type": "thinking",
                    "thinking": text.as_str().map(|t| cut(t, THINKING_CHARS)).unwrap_or_default(),
                }));
            }
            // The chat counts a user's image and shows « N image(s) » when
            // it has no data to draw: the cheapest block it still reads.
            "image" => out.push(json!({
                "type": "image",
                "source": { "type": "base64", "media_type": "image/png", "data": "" },
            })),
            // Kept bare in an assistant message (ranks), dropped in a user's.
            other if assistant => out.push(json!({ "type": other })),
            _ => {}
        }
    }
    Value::Array(out)
}

/// A tool's structured result, down to what the chat's `toolDetail` reads: a
/// file change's diff, a command's streams and how it ended.
fn light_result(raw: Value) -> Option<Value> {
    match raw {
        Value::String(s) => Some(json!(cut(&s, RESULT_CHARS))),
        Value::Object(mut o) => {
            let mut out = Map::new();
            for key in [
                "stdout",
                "stderr",
                "returnCodeInterpretation",
                "persistedOutputPath",
                "backgroundTaskId",
                "type",
            ] {
                if let Some(Value::String(s)) = o.remove(key) {
                    out.insert(key.into(), json!(cut(&s, RESULT_CHARS)));
                }
            }
            for key in ["interrupted", "backgroundedByUser"] {
                if let Some(v @ Value::Bool(_)) = o.remove(key) {
                    out.insert(key.into(), v);
                }
            }
            if let Some(v @ Value::Number(_)) = o.remove("timedOutAfterMs") {
                out.insert("timedOutAfterMs".into(), v);
            }
            // Only its being null matters (a rewrite too large to compare).
            if matches!(o.get("originalFile"), Some(Value::Null)) {
                out.insert("originalFile".into(), Value::Null);
            }
            if let Some(Value::Array(hunks)) = o.remove("structuredPatch") {
                out.insert("structuredPatch".into(), light_hunks(hunks));
            }
            (!out.is_empty()).then_some(Value::Object(out))
        }
        _ => None,
    }
}

fn light_hunks(hunks: Vec<Value>) -> Value {
    let mut budget = PATCH_LINES;
    let mut out = Vec::new();
    for hunk in hunks {
        if budget == 0 {
            break;
        }
        let Value::Object(mut h) = hunk else {
            continue;
        };
        let lines: Vec<Value> = match h.remove("lines") {
            Some(Value::Array(lines)) => lines
                .into_iter()
                .filter_map(|l| l.as_str().map(|s| json!(cut(s, PATCH_LINE_CHARS))))
                .take(budget)
                .collect(),
            _ => Vec::new(),
        };
        budget -= lines.len();
        let mut kept = Map::new();
        for key in ["oldStart", "oldLines", "newStart", "newLines"] {
            if let Some(v) = h.remove(key) {
                kept.insert(key.into(), v);
            }
        }
        kept.insert("lines".into(), Value::Array(lines));
        out.push(Value::Object(kept));
    }
    Value::Array(out)
}

/// The step up from a node: its parent, or past a compaction boundary (no
/// parent) the last message it summarized.
fn up(node: &Node, index: &HashMap<String, usize>) -> Option<usize> {
    node.parent
        .as_ref()
        .and_then(|p| index.get(p))
        .or_else(|| node.logical_parent.as_ref().and_then(|p| index.get(p)))
        .copied()
}

/// The newest line that ends a branch, climbed to its message: where the
/// conversation as the user last left it ends.
fn pick_start(nodes: &[Node], index: &HashMap<String, usize>) -> Option<usize> {
    let parents: HashSet<usize> = nodes
        .iter()
        .filter(|n| n.leaf_ok)
        .filter_map(|n| n.parent.as_ref().and_then(|p| index.get(p)).copied())
        .collect();
    let mut leaves: Vec<usize> = (0..nodes.len())
        .filter(|i| nodes[*i].leaf_ok && !parents.contains(i))
        .collect();
    leaves.sort_by_key(|i| std::cmp::Reverse(nodes[*i].order));
    let mut dead: HashSet<usize> = HashSet::new();
    for leaf in leaves {
        let mut seen: Vec<usize> = Vec::new();
        let mut at = Some(leaf);
        while let Some(i) = at {
            if dead.contains(&i) || seen.contains(&i) {
                break;
            }
            if matches!(nodes[i].kind, Kind::User | Kind::Assistant) {
                return Some(i);
            }
            seen.push(i);
            at = up(&nodes[i], index);
        }
        dead.extend(seen);
    }
    // No branch end leads to a message: the newest message there is.
    (0..nodes.len())
        .filter(|i| matches!(nodes[*i].kind, Kind::User | Kind::Assistant))
        .max_by_key(|i| (!nodes[*i].meta, nodes[*i].order))
}

/// From `start` up to the first line, chronological order. A cycle ends it.
fn walk_up(nodes: &[Node], index: &HashMap<String, usize>, start: usize) -> Vec<usize> {
    let mut seen: HashSet<usize> = HashSet::new();
    let mut chain = Vec::new();
    let mut at = Some(start);
    while let Some(i) = at {
        if !seen.insert(i) {
            break;
        }
        chain.push(i);
        at = up(&nodes[i], index);
    }
    chain.reverse();
    chain
}

/// A message Claude Code wrote line by line (one per block, a tool result
/// per call) is not one chain: the other lines of an assistant message on the
/// chain, and the results of its calls the chain skipped, come back right
/// after it (the SDK does the same).
fn with_siblings(nodes: &[Node], index: &HashMap<String, usize>, chain: Vec<usize>) -> Vec<usize> {
    let on_chain: HashSet<usize> = chain.iter().copied().collect();
    let mut chain_msgs: HashMap<&str, usize> = HashMap::new();
    for &i in &chain {
        if nodes[i].kind == Kind::Assistant {
            if let Some(id) = &nodes[i].msg_id {
                chain_msgs.insert(id, i);
            }
        }
    }
    if chain_msgs.is_empty() {
        return chain;
    }
    // Every assistant line by message id, the owner of each call, and the
    // result lines to look for.
    let mut by_msg: HashMap<&str, Vec<usize>> = HashMap::new();
    let mut owner: HashMap<&str, Option<usize>> = HashMap::new();
    let mut results: Vec<usize> = Vec::new();
    for (i, n) in nodes.iter().enumerate() {
        if let Some(id) = &n.msg_id {
            by_msg.entry(id).or_default().push(i);
            for call in &n.tool_use_ids {
                owner
                    .entry(call)
                    .and_modify(|o| {
                        *o = match *o {
                            Some(prev) if nodes[prev].msg_id == n.msg_id => Some(i),
                            _ => None,
                        }
                    })
                    .or_insert(Some(i));
            }
        } else if n.is_tool_result() {
            results.push(i);
        }
    }
    // Result lines hanging under an assistant line: by parent, by the line
    // the SDK names as their source, by the call they answer.
    let mut under: HashMap<usize, Vec<usize>> = HashMap::new();
    let mut hang = |to: usize, line: usize| {
        let list = under.entry(to).or_default();
        if !list.contains(&line) {
            list.push(line);
        }
    };
    for &r in &results {
        let n = &nodes[r];
        let parent = n.parent.as_ref().and_then(|p| index.get(p)).copied();
        if let Some(p) = parent {
            hang(p, r);
        }
        let source = n
            .source_tool_assistant
            .as_ref()
            .and_then(|s| index.get(s))
            .copied();
        if let Some(s) = source {
            if Some(s) != parent {
                hang(s, r);
            }
        }
        for call in &n.tool_result_ids {
            if let Some(Some(o)) = owner.get(call.as_str()) {
                hang(*o, r);
            }
        }
    }
    let answered: HashSet<&str> = chain
        .iter()
        .flat_map(|&i| nodes[i].tool_result_ids.iter().map(String::as_str))
        .collect();
    let mut included = on_chain;
    let mut after: HashMap<usize, Vec<usize>> = HashMap::new();
    let mut done: HashSet<&str> = HashSet::new();
    for &c in &chain {
        let Some(msg) = nodes[c].msg_id.as_deref() else {
            continue;
        };
        if nodes[c].kind != Kind::Assistant || !done.insert(msg) {
            continue;
        }
        let lines = &by_msg[msg];
        let line_set: HashSet<usize> = lines.iter().copied().collect();
        let mut other: Vec<usize> = lines
            .iter()
            .copied()
            .filter(|i| !included.contains(i))
            .collect();
        let mut direct: Vec<usize> = Vec::new();
        let mut indirect: Vec<usize> = Vec::new();
        let mut taken: HashSet<usize> = HashSet::new();
        for l in lines {
            for &h in under.get(l).into_iter().flatten() {
                if included.contains(&h) || !taken.insert(h) {
                    continue;
                }
                let parent = nodes[h].parent.as_ref().and_then(|p| index.get(p)).copied();
                if parent.is_some_and(|p| line_set.contains(&p)) {
                    direct.push(h);
                } else {
                    indirect.push(h);
                }
            }
        }
        if !indirect.is_empty() {
            let mut seen: HashSet<&str> = answered.clone();
            for &h in &direct {
                seen.extend(nodes[h].tool_result_ids.iter().map(String::as_str));
            }
            indirect.sort_by_key(|i| nodes[*i].order);
            for h in indirect {
                let fits = nodes[h].tool_result_ids.iter().any(|id| {
                    !seen.contains(id.as_str())
                        && matches!(owner.get(id.as_str()), Some(Some(o)) if line_set.contains(o))
                });
                if !fits {
                    continue;
                }
                seen.extend(nodes[h].tool_result_ids.iter().map(String::as_str));
                direct.push(h);
            }
        }
        if other.is_empty() && direct.is_empty() {
            continue;
        }
        other.sort_by(|a, b| nodes[*a].timestamp.cmp(&nodes[*b].timestamp));
        direct.sort_by(|a, b| nodes[*a].timestamp.cmp(&nodes[*b].timestamp));
        let added: Vec<usize> = other.into_iter().chain(direct).collect();
        included.extend(added.iter().copied());
        after.insert(chain_msgs[msg], added);
    }
    let mut list = Vec::with_capacity(chain.len() + after.len());
    for c in chain {
        list.push(c);
        if let Some(added) = after.get(&c) {
            list.extend(added);
        }
    }
    list
}

/// The lines to show, shaped. A queued command counts as a message once a
/// reply came after it, as the SDK reads it.
fn finish(nodes: &[Node], list: &[usize]) -> Vec<Value> {
    let mut replied = vec![false; list.len()];
    let mut next_is_reply = false;
    for k in (0..list.len()).rev() {
        let n = &nodes[list[k]];
        replied[k] = next_is_reply;
        if n.kind == Kind::Assistant || n.is_tool_result() {
            next_is_reply = true;
        } else if n.kind == Kind::User && !n.meta && !n.compact_summary {
            next_is_reply = false;
        }
    }
    let present: HashSet<&str> = list
        .iter()
        .filter(|&&i| nodes[i].kind != Kind::Queued)
        .filter_map(|&i| nodes[i].out.as_ref().and_then(|o| str_of(o, "uuid")))
        .collect();
    let mut shown: HashSet<String> = HashSet::new();
    let mut out = Vec::new();
    for (k, &i) in list.iter().enumerate() {
        let n = &nodes[i];
        let Some(message) = &n.out else {
            continue;
        };
        if n.kind == Kind::Queued && !replied[k] {
            continue;
        }
        let uuid = str_of(message, "uuid").unwrap_or_default();
        if n.kind == Kind::Queued && present.contains(uuid) {
            continue;
        }
        // A meta line stays out, but for the origins that keep it.
        if n.meta && !n.meta_shown && n.kind != Kind::Queued {
            continue;
        }
        if !shown.insert(uuid.to_string()) {
            continue;
        }
        out.push(message.clone());
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    /// A transcript written to a temp file, one JSON line each.
    fn transcript(name: &str, lines: &[Value]) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("arkadia-preview-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join(format!("{name}.jsonl"));
        let mut file = File::create(&path).unwrap();
        for line in lines {
            writeln!(file, "{line}").unwrap();
        }
        path
    }

    fn user(uuid: &str, parent: Option<&str>, text: &str) -> Value {
        json!({
            "type": "user", "uuid": uuid, "parentUuid": parent, "isSidechain": false,
            "timestamp": "2026-12-01T10:00:00.000Z", "sessionId": "s1",
            "message": { "role": "user", "content": text },
        })
    }

    fn assistant(uuid: &str, parent: Option<&str>, content: Value) -> Value {
        json!({
            "type": "assistant", "uuid": uuid, "parentUuid": parent, "isSidechain": false,
            "timestamp": "2026-12-01T10:00:01.000Z", "sessionId": "s1",
            "message": { "id": format!("msg_{uuid}"), "role": "assistant", "model": "m", "content": content },
        })
    }

    fn uuids(messages: &[Value]) -> Vec<&str> {
        messages
            .iter()
            .map(|m| m["uuid"].as_str().unwrap())
            .collect()
    }

    #[test]
    fn refuses_a_path_outside_a_local_drive() {
        for p in [
            r"\\serveur\partage\x.jsonl",
            r"/\serveur\partage\x.jsonl",
            r"\\.\pipe\x",
            "relative.jsonl",
        ] {
            assert!(session_preview(p.into()).is_err(), "{p}");
        }
    }

    #[test]
    fn crosses_a_compaction() {
        let path = transcript(
            "compaction",
            &[
                user("u1", None, "before"),
                assistant(
                    "a1",
                    Some("u1"),
                    json!([{ "type": "text", "text": "answer" }]),
                ),
                json!({
                    "type": "system", "subtype": "compact_boundary", "uuid": "b1",
                    "parentUuid": null, "logicalParentUuid": "a1", "isSidechain": false,
                }),
                json!({
                    "type": "user", "uuid": "sum", "parentUuid": "b1", "isCompactSummary": true,
                    "timestamp": "2026-12-01T10:05:00.000Z",
                    "message": { "role": "user", "content": "This session is being continued from a previous conversation" },
                }),
                assistant(
                    "a2",
                    Some("sum"),
                    json!([{ "type": "text", "text": "after" }]),
                ),
            ],
        );
        let messages = preview(&path).unwrap();
        assert_eq!(uuids(&messages), ["u1", "a1", "sum", "a2"]);
        assert_eq!(messages[0]["type"], "user");
        assert_eq!(messages[0]["session_id"], "s1");
        assert_eq!(messages[0]["parent_tool_use_id"], Value::Null);
    }

    #[test]
    fn drops_sidechain_and_lines_without_uuid() {
        let mut side = assistant(
            "side",
            Some("a1"),
            json!([{ "type": "text", "text": "agent" }]),
        );
        side["isSidechain"] = json!(true);
        let mut nameless = user("x", Some("a1"), "no id");
        nameless.as_object_mut().unwrap().remove("uuid");
        let path = transcript(
            "sidechain",
            &[
                user("u1", None, "hi"),
                assistant("a1", Some("u1"), json!([{ "type": "text", "text": "yo" }])),
                side,
                nameless,
                assistant("a2", Some("a1"), json!([{ "type": "text", "text": "ok" }])),
            ],
        );
        assert_eq!(uuids(&preview(&path).unwrap()), ["u1", "a1", "a2"]);
    }

    #[test]
    fn drops_an_abandoned_branch() {
        // The user went back and edited their second message: the first
        // attempt (u2, a2) is no longer the conversation.
        let path = transcript(
            "branch",
            &[
                user("u1", None, "one"),
                assistant("a1", Some("u1"), json!([{ "type": "text", "text": "r1" }])),
                user("u2", Some("a1"), "two"),
                assistant("a2", Some("u2"), json!([{ "type": "text", "text": "r2" }])),
                user("u2b", Some("a1"), "two, reworded"),
                assistant("a3", Some("u2b"), json!([{ "type": "text", "text": "r3" }])),
            ],
        );
        assert_eq!(uuids(&preview(&path).unwrap()), ["u1", "a1", "u2b", "a3"]);
    }

    #[test]
    fn keeps_the_results_of_parallel_calls() {
        // Two calls of one message: the chain follows the second line only.
        let call = |uuid: &str, parent: &str, id: &str| {
            let mut line = assistant(
                uuid,
                Some(parent),
                json!([{ "type": "tool_use", "id": id, "name": "Read", "input": {} }]),
            );
            line["message"]["id"] = json!("msg_shared");
            line
        };
        let result = |uuid: &str, parent: &str, id: &str| {
            json!({
                "type": "user", "uuid": uuid, "parentUuid": parent, "isSidechain": false,
                "timestamp": "2026-12-01T10:00:02.000Z",
                "message": { "role": "user", "content": [{ "type": "tool_result", "tool_use_id": id, "content": "ok" }] },
            })
        };
        let path = transcript(
            "parallel",
            &[
                user("u1", None, "go"),
                call("c1", "u1", "t1"),
                call("c2", "c1", "t2"),
                result("r1", "c1", "t1"),
                result("r2", "c2", "t2"),
                assistant(
                    "a1",
                    Some("r2"),
                    json!([{ "type": "text", "text": "done" }]),
                ),
            ],
        );
        assert_eq!(
            uuids(&preview(&path).unwrap()),
            ["u1", "c1", "c2", "r1", "r2", "a1"]
        );
    }

    #[test]
    fn cuts_on_characters_never_inside_one() {
        assert_eq!(cut("abcdef", 3), "abc…");
        assert_eq!(cut("abc", 3), "abc");
        // Two- and four-byte characters: the cut lands on a boundary.
        assert_eq!(cut("éééé", 2), "éé…");
        assert_eq!(cut("😀😀😀", 2), "😀😀…");
    }

    #[test]
    fn lightens_tool_output_thoughts_and_images() {
        let long = "é".repeat(2_500);
        let path = transcript(
            "light",
            &[
                json!({
                    "type": "user", "uuid": "u1", "parentUuid": null, "isSidechain": false,
                    "message": { "role": "user", "content": [
                        { "type": "text", "text": "look" },
                        { "type": "image", "source": { "type": "base64", "media_type": "image/jpeg", "data": "AAAA".repeat(1000) } },
                    ] },
                }),
                assistant(
                    "a1",
                    Some("u1"),
                    json!([
                        { "type": "thinking", "thinking": "😀".repeat(3_100), "signature": "sig" },
                        { "type": "redacted_thinking", "data": "secret" },
                        { "type": "tool_use", "id": "t1", "name": "Write", "input": { "content": "ü".repeat(4_100), "n": 3 } },
                    ]),
                ),
                json!({
                    "type": "user", "uuid": "r1", "parentUuid": "a1", "isSidechain": false,
                    "toolUseResult": { "stdout": long, "interrupted": false, "content": "dropped" },
                    "message": { "role": "user", "content": [
                        { "type": "tool_result", "tool_use_id": "t1", "is_error": true, "content": [
                            { "type": "text", "text": long },
                            { "type": "image", "source": { "type": "base64", "data": "BBBB" } },
                        ] },
                    ] },
                }),
            ],
        );
        let messages = preview(&path).unwrap();
        let image = &messages[0]["message"]["content"][1];
        assert_eq!(image["type"], "image");
        assert_eq!(image["source"]["data"], "");
        let blocks = messages[1]["message"]["content"].as_array().unwrap();
        // The redacted block keeps its rank, without its data.
        assert_eq!(blocks.len(), 3);
        assert_eq!(blocks[0].get("signature"), None);
        let thought = blocks[0]["thinking"].as_str().unwrap();
        assert_eq!(thought.chars().count(), 3_001);
        assert!(thought.ends_with('…'));
        assert_eq!(blocks[1], json!({ "type": "redacted_thinking" }));
        let written = blocks[2]["input"]["content"].as_str().unwrap();
        assert_eq!(written.chars().count(), 4_001);
        assert_eq!(blocks[2]["input"]["n"], 3);
        let result = &messages[2]["message"]["content"][0];
        let text = result["content"].as_str().unwrap();
        assert_eq!(text.chars().count(), 2_001);
        assert!(text.ends_with('…'));
        assert_eq!(result["is_error"], true);
        let detail = &messages[2]["tool_use_result"];
        assert_eq!(detail["stdout"].as_str().unwrap().chars().count(), 2_001);
        assert_eq!(detail.get("content"), None);
    }

    /// The biggest transcript of `~/.claude/projects` (two levels down).
    /// `cargo test --release --lib session_preview -- --ignored --nocapture`
    #[test]
    #[ignore]
    fn times_the_biggest_transcript() {
        let root = dirs::home_dir().unwrap().join(".claude").join("projects");
        let mut biggest: Option<(u64, std::path::PathBuf)> = None;
        for project in std::fs::read_dir(root).unwrap().flatten() {
            let Ok(files) = std::fs::read_dir(project.path()) else {
                continue;
            };
            for f in files.flatten() {
                let p = f.path();
                if p.extension().is_some_and(|e| e == "jsonl") {
                    let size = f.metadata().map(|m| m.len()).unwrap_or(0);
                    if biggest.as_ref().is_none_or(|(s, _)| size > *s) {
                        biggest = Some((size, p));
                    }
                }
            }
        }
        let (size, path) = biggest.unwrap();
        let start = std::time::Instant::now();
        let messages = preview(&path).unwrap();
        let ms = start.elapsed().as_millis();
        let json_len = serde_json::to_string(&messages).unwrap().len();
        println!(
            "{}: {} MB read, {} messages, {} KB of JSON, {} ms",
            path.display(),
            size / 1_000_000,
            messages.len(),
            json_len / 1000,
            ms
        );
    }
}
