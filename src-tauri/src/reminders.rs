//! Reminders left for Arkadia by `~/.claude/scripts/rappel.mjs`: one JSON
//! file per reminder in `%LOCALAPPDATA%\Arkadia\reminders\<id>.json` (on the
//! Mac `~/Library/Application Support/Arkadia/reminders`)
//! (`{ id, conversation, subject, prompt, at, createdAt, repeat? }`, `at` in
//! ISO UTC). Arkadia is not open all the time: the page reads the folder at
//! startup, then every minute, and lists those that fell due beside the
//! sidebar. The daily instance also watches the folder (`spawn_watcher`) and
//! tells the page at once when a file comes, goes or changes, so a reminder
//! dropped by the script does not wait for the next minute.
//!
//! « Lancer » first claims a reminder (its file moves to `reminders\done\`,
//! a claim that fails once the file is gone), then opens its chat, notes the
//! chat's pane on the history entry, and gives the reminder back if the chat
//! could not open. « × » and « Arrêter » claim it the same way, with no chat.
//! `done\` is the history: each file there carries how it ended (`outcome`),
//! when (`doneAt`) and, for a launch, its pane (`paneId`); the older ones
//! carry none of these and read as launched.
//!
//! A reminder with a `repeat` is a series, one file for all of it. Claimed
//! (launched or dismissed), it leaves a copy in `done\` (id
//! `<id>_<its due time>`, `seriesId: <id>`) and its own file gets the next `at`:
//! the first step of `every` days, weeks or months from `anchorAt` that is
//! strictly after now, so a series left alone for 3 days comes back once.
//! `anchorAt` (local date and time, no zone) is where the rhythm started: a
//! reminder put off (`at` moved) only moves that passage, the series keeps
//! its weekday, its day of the month and its hour. Stopped, a series moves to
//! `done\` like any other reminder.
//!
//! `repeat.times` limits a series: the passages left, the next one included.
//! Each claim (a launch or a « × ») takes one off; the claim of the last one
//! ends the series, which goes to `done\` with no file left. Put off or given
//! another rhythm, a series keeps its `times`.
//!
//! Arkadia Lab and a debug build (`tauri dev`) leave the folder to the daily
//! instance: they list nothing, so one reminder is never launched twice.
//!
//! The folder is one list for pc1 and the Mac: Syncthing (folder
//! `a-arkadia-reminders`, send and receive on both sides) copies it between
//! them, so both daily instances may see the same file. A claim is a rename,
//! which is atomic on one machine only; across the two it is made idempotent
//! by names every machine works out alike: a series' passage goes to
//! `done\<id>_<its due time>` (never the time of the claim), and a claim
//! refuses (`rappel déjà pris`) when that file, or the `done\<id>` of a
//! single reminder taken the same way, is already there, a copy that the
//! other machine's claim brought. What stays open is the sync's own delay
//! (a second or two with its file watcher, 10 s at worst by its scan): two claims of one reminder inside it both succeed, and
//! the conflict copy Syncthing then keeps (`*.sync-conflict-*`) is ignored.

use std::path::{Path, PathBuf};
use std::sync::mpsc::{channel, RecvTimeoutError};
use std::sync::Once;
use std::time::{Duration as StdDuration, Instant};

use chrono::{
    DateTime, Datelike, Days, Local, NaiveDate, NaiveDateTime, SecondsFormat, TimeZone, Utc,
};
use notify::{Config, Event, EventKind, RecommendedWatcher, RecursiveMode, Watcher};
use serde::{Deserialize, Deserializer, Serialize};
use serde_json::{Map, Value};
use tauri::{AppHandle, Emitter};

use crate::sessions::SessionEntry;

#[derive(Serialize, Deserialize, Debug, Clone, Copy, PartialEq)]
#[serde(rename_all = "lowercase")]
pub enum Unit {
    Day,
    Week,
    Month,
}

#[derive(Serialize, Deserialize, Debug, Clone, Copy, PartialEq)]
pub struct Repeat {
    /// At least 1.
    every: u32,
    unit: Unit,
    /// Passages left, the next one included; absent is a series that never
    /// ends. A value that is not an integer from 1 up reads as absent.
    #[serde(
        default,
        deserialize_with = "lenient_times",
        skip_serializing_if = "Option::is_none"
    )]
    times: Option<u32>,
}

/// How a claimed reminder ended.
#[derive(Serialize, Deserialize, Debug, Clone, Copy, PartialEq, Default)]
#[serde(rename_all = "lowercase")]
pub enum Outcome {
    /// Also what the files from before `outcome` existed are taken for.
    #[default]
    Launched,
    Dismissed,
    Stopped,
}

/// A `repeat` field as the files hold it; one that is not a rhythm (`every`
/// under 1, an unknown unit) is no repeat, never a reason to lose the file.
fn repeat_of(value: Option<&Value>) -> Option<Repeat> {
    serde_json::from_value::<Repeat>(value?.clone())
        .ok()
        .filter(|r| r.every >= 1)
}

/// An `outcome` as the files hold it; one that is not known is a launch, as
/// the files from before `outcome` existed (the page reads it so too).
fn outcome_of(value: Option<&Value>) -> Outcome {
    value
        .and_then(|v| serde_json::from_value::<Outcome>(v.clone()).ok())
        .unwrap_or_default()
}

fn lenient_outcome<'de, D: Deserializer<'de>>(d: D) -> Result<Outcome, D::Error> {
    Ok(outcome_of(Option::<Value>::deserialize(d)?.as_ref()))
}

/// A `times` as the files hold it: an integer from 1 up, else none (an endless
/// series, never a reason to lose the file).
fn lenient_times<'de, D: Deserializer<'de>>(d: D) -> Result<Option<u32>, D::Error> {
    Ok(Option::<Value>::deserialize(d)?
        .and_then(|v| v.as_u64())
        .and_then(|n| u32::try_from(n).ok())
        .filter(|n| *n >= 1))
}

fn lenient_repeat<'de, D: Deserializer<'de>>(d: D) -> Result<Option<Repeat>, D::Error> {
    Ok(repeat_of(Option::<Value>::deserialize(d)?.as_ref()))
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Reminder {
    /// Its file's name, given by `rappel.mjs` (`r-<day>-<hex>`; older ones: their Resend id).
    id: String,
    /// The conversation (project) the prompt is for.
    conversation: String,
    subject: String,
    prompt: String,
    /// When it falls due, ISO UTC.
    at: String,
    #[serde(default)]
    created_at: Option<String>,
    #[serde(default, deserialize_with = "lenient_repeat")]
    repeat: Option<Repeat>,
    /// A series' rhythm origin, local date and time with no zone (see the
    /// top): the page reads its weekday there, `at` being a put-off passage.
    #[serde(default)]
    anchor_at: Option<String>,
}

/// A file of `done\`.
#[derive(Serialize, Deserialize, Debug, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct HistoryEntry {
    /// Its file's name in `done\`.
    id: String,
    conversation: String,
    subject: String,
    prompt: String,
    /// When it was due, ISO UTC.
    at: String,
    #[serde(default)]
    created_at: Option<String>,
    #[serde(default, deserialize_with = "lenient_repeat")]
    repeat: Option<Repeat>,
    /// The live file of the series this is one passage of.
    #[serde(default)]
    series_id: Option<String>,
    #[serde(default, deserialize_with = "lenient_outcome")]
    outcome: Outcome,
    /// ISO UTC; absent from the oldest files.
    #[serde(default)]
    done_at: Option<String>,
    /// The pane of the chat a launch opened.
    #[serde(default)]
    pane_id: Option<String>,
}

fn reminders_dir() -> PathBuf {
    dirs::data_local_dir()
        .unwrap_or_else(|| PathBuf::from("."))
        .join("Arkadia")
        .join("reminders")
}

/// A reminder's id names a file of the folder: letters, digits, dashes, nothing that
/// could reach another folder. Also the peer link's check of `reminderLaunch`.
pub(crate) fn valid_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 128
        && id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

fn file_of(dir: &Path, id: &str) -> Result<PathBuf, String> {
    if !valid_id(id) {
        return Err(format!("identifiant de rappel invalide : {id}"));
    }
    Ok(dir.join(format!("{id}.json")))
}

fn done_file_of(dir: &Path, id: &str) -> Result<PathBuf, String> {
    file_of(dir, id)?;
    Ok(dir.join("done").join(format!("{id}.json")))
}

/// A copy Syncthing keeps when both machines changed a file at once
/// (`<name>.sync-conflict-<date>-<time>-<device>.json`): never a reminder.
fn is_conflict_file(path: &Path) -> bool {
    path.file_name()
        .and_then(|n| n.to_str())
        .is_some_and(|n| n.contains(".sync-conflict-"))
}

/// The folder's readable `.json` files, temp and conflict files left out. The
/// id is the file's name, whatever the file says.
fn read_all<T: serde::de::DeserializeOwned>(dir: &Path) -> Vec<(String, T)> {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return Vec::new();
    };
    entries
        .flatten()
        .filter_map(|entry| {
            let path = entry.path();
            if !path.is_file()
                || path.extension().is_none_or(|e| e != "json")
                || is_conflict_file(&path)
            {
                return None;
            }
            let id = path.file_stem()?.to_str()?.to_owned();
            if !valid_id(&id) {
                return None;
            }
            let text = std::fs::read_to_string(&path).ok()?;
            Some((id, serde_json::from_str(&text).ok()?))
        })
        .collect()
}

/// The folder's reminders, done ones (`done\`), temp files and unreadable
/// files left out.
fn list_in(dir: &Path) -> Vec<Reminder> {
    read_all::<Reminder>(dir)
        .into_iter()
        .map(|(id, mut reminder)| {
            reminder.id = id;
            reminder
        })
        .collect()
}

/// A `conversation` that is a pasted text, not a project's name (a few very
/// old files hold one): those stay out of the history.
fn aberrant(conversation: &str) -> bool {
    conversation.contains('\n') || conversation.chars().count() > 200
}

fn done_ms(entry: &HistoryEntry) -> i64 {
    [entry.done_at.as_deref(), Some(entry.at.as_str())]
        .into_iter()
        .flatten()
        .find_map(|t| DateTime::parse_from_rfc3339(t).ok())
        .map_or(0, |t| t.timestamp_millis())
}

/// `done\`, the latest first (by `doneAt`, by `at` for the files without).
fn history_in(dir: &Path) -> Vec<HistoryEntry> {
    let mut list: Vec<HistoryEntry> = read_all::<HistoryEntry>(&dir.join("done"))
        .into_iter()
        .filter(|(_, e)| !aberrant(&e.conversation))
        .map(|(id, mut entry)| {
            entry.id = id;
            entry
        })
        .collect();
    list.sort_by(|a, b| done_ms(b).cmp(&done_ms(a)).then_with(|| a.id.cmp(&b.id)));
    list
}

fn iso(t: DateTime<Utc>) -> String {
    t.to_rfc3339_opts(SecondsFormat::Millis, true)
}

fn read_object(file: &Path) -> Result<Map<String, Value>, String> {
    let text = std::fs::read_to_string(file).map_err(|e| e.to_string())?;
    match serde_json::from_str(&text) {
        Ok(Value::Object(fields)) => Ok(fields),
        Ok(_) => Err(format!("rappel illisible : {}", file.display())),
        Err(e) => Err(format!("rappel illisible : {} ({e})", file.display())),
    }
}

/// The file replaced whole, through a temp file first, so a crash never
/// leaves half of it (as `rappel.mjs` writes its own).
fn write_object(file: &Path, fields: &Map<String, Value>) -> Result<(), String> {
    let out = serde_json::to_string_pretty(fields).map_err(|e| e.to_string())?;
    crate::durable_file::write_whole(file, out).map_err(|e| e.to_string())
}

/// Reads the file, lets `edit` change its fields, writes it back. A file a
/// claim moved away meanwhile is not written again.
fn update_file(file: &Path, edit: impl FnOnce(&mut Map<String, Value>)) -> Result<(), String> {
    let mut fields = read_object(file)?;
    edit(&mut fields);
    if !file.exists() {
        return Err(format!("rappel déjà pris : {}", file.display()));
    }
    write_object(file, &fields)
}

/// What a claim adds to a file of `done\`.
const HISTORY_FIELDS: [&str; 5] = ["outcome", "doneAt", "paneId", "seriesId", "liveId"];

/// The `<day>`-th of a month never goes past that month's end.
fn days_in_month(year: i32, month: u32) -> Option<u32> {
    let first = NaiveDate::from_ymd_opt(year, month, 1)?;
    let next = if month == 12 {
        NaiveDate::from_ymd_opt(year + 1, 1, 1)?
    } else {
        NaiveDate::from_ymd_opt(year, month + 1, 1)?
    };
    Some(next.signed_duration_since(first).num_days() as u32)
}

/// A local wall-clock time as an instant. An ambiguous one (the clocks go
/// back) is its first; a missing one (they go forward) is an hour later.
fn instant_in<Tz: TimeZone>(tz: &Tz, at: NaiveDateTime) -> Option<DateTime<Utc>> {
    tz.from_local_datetime(&at)
        .earliest()
        .or_else(|| {
            tz.from_local_datetime(&(at + chrono::Duration::hours(1)))
                .earliest()
        })
        .map(|t| t.with_timezone(&Utc))
}

/// How `anchorAt` is written: the local date and time, no zone.
const ANCHOR_FORMAT: &str = "%Y-%m-%dT%H:%M:%S";

fn anchor_text(anchor: NaiveDateTime) -> String {
    anchor.format(ANCHOR_FORMAT).to_string()
}

/// The local date and time of an instant (`at`, ISO UTC), as `anchorAt`.
fn local_of<Tz: TimeZone>(tz: &Tz, at: &str) -> Option<NaiveDateTime> {
    Some(
        DateTime::parse_from_rfc3339(at)
            .ok()?
            .with_timezone(tz)
            .naive_local(),
    )
}

/// Where a series' rhythm started: its `anchorAt`, else (a series from before
/// `anchorAt`, or one `rappel.mjs` wrote) the local time of its `at`.
fn anchor_in<Tz: TimeZone>(tz: &Tz, fields: &Map<String, Value>) -> Option<NaiveDateTime> {
    fields
        .get("anchorAt")
        .and_then(Value::as_str)
        .and_then(|t| NaiveDateTime::parse_from_str(t, ANCHOR_FORMAT).ok())
        .or_else(|| local_of(tz, fields.get("at")?.as_str()?))
}

/// The `n`-th step of `repeat` from `anchor`, on the local clock: the hour
/// of `anchor` at every step (9:00 stays 9:00 across a clock change), and a
/// month keeps the day of `anchor`, brought back to the month's last day when
/// it has none.
fn step<Tz: TimeZone>(
    tz: &Tz,
    anchor: NaiveDateTime,
    repeat: Repeat,
    n: u32,
) -> Option<DateTime<Utc>> {
    let steps = u64::from(n) * u64::from(repeat.every);
    let date = anchor.date();
    let date = match repeat.unit {
        Unit::Day => date.checked_add_days(Days::new(steps))?,
        Unit::Week => date.checked_add_days(Days::new(steps * 7))?,
        Unit::Month => {
            let total = i64::from(date.year()) * 12 + i64::from(date.month0()) + steps as i64;
            let year = i32::try_from(total.div_euclid(12)).ok()?;
            let month = total.rem_euclid(12) as u32 + 1;
            NaiveDate::from_ymd_opt(year, month, date.day().min(days_in_month(year, month)?))?
        }
    };
    instant_in(tz, date.and_time(anchor.time()))
}

/// Past this many steps a series is not worth walking (54 years of days).
const MAX_STEPS: u32 = 20_000;

/// The first step from `anchor` (itself included) that is strictly after
/// `after`.
fn next_after<Tz: TimeZone>(
    tz: &Tz,
    anchor: NaiveDateTime,
    repeat: Repeat,
    after: DateTime<Utc>,
) -> Option<DateTime<Utc>> {
    (0..=MAX_STEPS).find_map(|n| step(tz, anchor, repeat, n).filter(|t| *t > after))
}

/// A series' file after a passage: the same fields, the next `at`, and its
/// `anchorAt` (a reminder put off has an `at` that is not on the rhythm). The
/// next step is after now and after the `at` that was taken, so a series
/// launched early does not come back with the passage it consumed. `times`
/// goes down by one; `None` when that passage was the last one: the series
/// ends there.
fn rearmed<Tz: TimeZone>(
    tz: &Tz,
    original: &Map<String, Value>,
    now: DateTime<Utc>,
) -> Result<Option<Map<String, Value>>, String> {
    let repeat = repeat_of(original.get("repeat")).ok_or("pas une série")?;
    if repeat.times == Some(1) {
        return Ok(None);
    }
    let at = original
        .get("at")
        .and_then(Value::as_str)
        .and_then(|t| DateTime::parse_from_rfc3339(t).ok())
        .ok_or("date du rappel illisible")?
        .with_timezone(&Utc);
    let anchor = anchor_in(tz, original).ok_or("date du rappel illisible")?;
    let next = next_after(tz, anchor, repeat, now.max(at)).ok_or("prochaine date introuvable")?;
    let mut fields = original.clone();
    fields.insert("at".into(), Value::String(iso(next)));
    fields.insert("anchorAt".into(), Value::String(anchor_text(anchor)));
    if let Some(times) = repeat.times {
        let left = Repeat {
            times: Some(times - 1),
            ..repeat
        };
        fields.insert(
            "repeat".into(),
            serde_json::to_value(left).map_err(|e| e.to_string())?,
        );
    }
    Ok(Some(fields))
}

/// `<id>_<timestamp>`, with `-2`, `-3`… when that name is taken in `done\`.
fn history_id(done_dir: &Path, id: &str, now: DateTime<Utc>) -> Result<String, String> {
    let base = format!("{id}_{}", now.format("%Y%m%dT%H%M%S"));
    let mut name = base.clone();
    let mut n = 1;
    while done_dir.join(format!("{name}.json")).exists() {
        n += 1;
        name = format!("{base}-{n}");
    }
    if !valid_id(&name) {
        return Err(format!("identifiant de rappel invalide : {name}"));
    }
    Ok(name)
}

/// A series passage's history id, `<id>_<its due time, UTC>`: the same on
/// every machine, unlike the time of the claim, so a passage that the other
/// machine already took (its copy came through Syncthing) is refused here
/// instead of launched a second time under another name.
fn passage_history_id(
    done_dir: &Path,
    id: &str,
    fields: &Map<String, Value>,
) -> Result<String, String> {
    let at = fields
        .get("at")
        .and_then(Value::as_str)
        .and_then(|t| DateTime::parse_from_rfc3339(t).ok())
        .ok_or("date du rappel illisible")?
        .with_timezone(&Utc);
    let name = format!("{id}_{}", at.format("%Y%m%dT%H%M%S"));
    if !valid_id(&name) {
        return Err(format!("identifiant de rappel invalide : {name}"));
    }
    if done_dir.join(format!("{name}.json")).exists() {
        return Err(format!("rappel déjà pris : {id}"));
    }
    Ok(name)
}

/// Whether the history file `older` is this very reminder, already claimed
/// (it carries `doneAt`, which a claim writes): the other machine took it and
/// its copy of `done\` came here before its removal from the folder did.
fn already_claimed(older: &Path, live: &Map<String, Value>) -> bool {
    let Ok(mut done) = read_object(older) else {
        return false;
    };
    if !done.contains_key("doneAt") {
        return false;
    }
    let mut live = live.clone();
    for fields in [&mut done, &mut live] {
        for key in HISTORY_FIELDS.iter().chain(&["id"]) {
            fields.remove(*key);
        }
    }
    done == live
}

/// « Lancer », « × » and « Arrêter » take it: its file moves to `done\` in
/// one rename, which fails once the file is gone (taken or put off
/// elsewhere): never two chats. Then the file gets `outcome` and `doneAt`,
/// and a series that is not stopped gets its file back with its next `at`
/// (one on its last passage, `times` at 1, does not: it ends in `done\`).
/// That file is written to a temp file first and renamed into place right
/// after the claim's rename, so a crash can only lose the series between two
/// renames. An older file of `done\` with the reminder's id is left alone:
/// the claim goes under a new name (`<id>_<timestamp>`). A series passage is
/// named after its due time instead (`passage_history_id`). Gives the id of
/// the history file. A claim of what a history file
/// already holds (a passage's `done\<id>_<due time>`, a reminder's
/// `done\<id>`) is refused, as one of a file that is gone: the other machine
/// took it first.
fn claim_in(dir: &Path, id: &str, outcome: Outcome, now: DateTime<Utc>) -> Result<String, String> {
    let file = file_of(dir, id)?;
    let taken = || format!("rappel déjà pris : {id}");
    let peek = read_object(&file).map_err(|e| if file.exists() { e } else { taken() })?;
    let next = if outcome != Outcome::Stopped && repeat_of(peek.get("repeat")).is_some() {
        rearmed(&Local, &peek, now)?
    } else {
        None
    };
    let mut rearm = next.is_some();
    let done_dir = dir.join("done");
    std::fs::create_dir_all(&done_dir).map_err(|e| e.to_string())?;
    let older_file = done_dir.join(format!("{id}.json"));
    let older = older_file.exists();
    if older && already_claimed(&older_file, &peek) {
        return Err(taken());
    }
    let done_id = if rearm {
        passage_history_id(&done_dir, id, &peek)?
    } else if older {
        history_id(&done_dir, id, now)?
    } else {
        id.to_owned()
    };
    let next_tmp = dir.join(format!(".{id}.next.tmp"));
    if let Some(next) = &next {
        write_object(&next_tmp, next)?;
    }
    let done = done_dir.join(format!("{done_id}.json"));
    if let Err(e) = std::fs::rename(&file, &done) {
        let _ = std::fs::remove_file(&next_tmp);
        return Err(if file.exists() {
            e.to_string()
        } else {
            taken()
        });
    }
    // From here on a failure gives the file back (over the re-armed one).
    let back = |e: String| {
        let _ = std::fs::remove_file(&next_tmp);
        let _ = std::fs::rename(&done, &file);
        e
    };
    if rearm {
        std::fs::rename(&next_tmp, &file).map_err(|e| back(e.to_string()))?;
    }
    let original = read_object(&done).map_err(back)?;
    if rearm && original != peek {
        // The file changed between the read and the claim: re-arm what was taken.
        match rearmed(&Local, &original, now).map_err(back)? {
            Some(next) => write_object(&file, &next).map_err(back)?,
            None => {
                // It was on its last passage by then: the series ends here.
                std::fs::remove_file(&file).map_err(|e| back(e.to_string()))?;
                rearm = false;
            }
        }
    }
    let mut entry = original;
    entry.insert("id".into(), Value::String(done_id.clone()));
    entry.insert(
        "outcome".into(),
        serde_json::to_value(outcome).map_err(|e| back(e.to_string()))?,
    );
    entry.insert("doneAt".into(), Value::String(iso(now)));
    if rearm {
        entry.insert("seriesId".into(), Value::String(id.to_owned()));
    } else if done_id != id {
        entry.insert("liveId".into(), Value::String(id.to_owned()));
    }
    write_object(&done, &entry).map_err(back)?;
    Ok(done_id)
}

/// Its chat could not open: the state before the claim comes back, the
/// reminder's own file as it was (a series' original `at` too) and nothing
/// left in `done\`.
fn unclaim_in(dir: &Path, done_id: &str) -> Result<(), String> {
    let done = done_file_of(dir, done_id)?;
    let mut fields = read_object(&done)?;
    let text = |key: &str| fields.get(key).and_then(Value::as_str).map(str::to_owned);
    let series = text("seriesId");
    // A single reminder claimed under a new name came from `liveId`.
    let live_id = series
        .clone()
        .or_else(|| text("liveId"))
        .unwrap_or_else(|| done_id.to_owned());
    let file = file_of(dir, &live_id)?;
    for key in HISTORY_FIELDS {
        fields.remove(key);
    }
    fields.insert("id".into(), Value::String(live_id));
    if series.is_some() {
        // The series' file was re-armed meanwhile: the original replaces it.
        write_object(&file, &fields)?;
        return std::fs::remove_file(&done).map_err(|e| e.to_string());
    }
    if file.exists() {
        return Err(format!("rappel déjà revenu : {done_id}"));
    }
    write_object(&done, &fields)?;
    std::fs::rename(&done, &file).map_err(|e| e.to_string())
}

/// The pane of the chat a launch opened, noted on its history file.
fn note_pane_in(dir: &Path, done_id: &str, pane_id: &str) -> Result<(), String> {
    if pane_id.is_empty() {
        return Err("volet vide".into());
    }
    update_file(&done_file_of(dir, done_id)?, |fields| {
        fields.insert("paneId".into(), Value::String(pane_id.to_owned()));
    })
}

/// Set to `at` (ISO UTC): the file keeps every other field, written whole to
/// a temp file first, so a crash never leaves half of it. A series keeps its
/// rhythm (`anchorAt`): only this passage moves.
fn set_at_in(dir: &Path, id: &str, at: &str) -> Result<(), String> {
    let file = file_of(dir, id)?;
    DateTime::parse_from_rfc3339(at).map_err(|e| format!("date invalide {at} : {e}"))?;
    update_file(&file, |fields| {
        // A series that has no `anchorAt` yet takes it from the `at` it has now.
        if repeat_of(fields.get("repeat")).is_some() && !has_anchor(fields) {
            pin_anchor(fields);
        }
        fields.insert("at".into(), Value::String(at.to_owned()));
    })
}

fn has_anchor(fields: &Map<String, Value>) -> bool {
    fields
        .get("anchorAt")
        .and_then(Value::as_str)
        .is_some_and(|t| NaiveDateTime::parse_from_str(t, ANCHOR_FORMAT).is_ok())
}

/// `anchorAt` made from the file's current `at`.
fn pin_anchor(fields: &mut Map<String, Value>) {
    let anchor = fields
        .get("at")
        .and_then(Value::as_str)
        .and_then(|t| local_of(&Local, t));
    if let Some(anchor) = anchor {
        fields.insert("anchorAt".into(), Value::String(anchor_text(anchor)));
    }
}

/// Makes the reminder a series, or (`None`) a single one again. A new rhythm
/// starts from the date the reminder has now, and keeps the passages left
/// (`times`) of the series it replaces, unless it brings its own.
fn set_repeat_in(dir: &Path, id: &str, repeat: Option<Repeat>) -> Result<(), String> {
    let file = file_of(dir, id)?;
    if repeat.is_some_and(|r| r.every < 1) {
        return Err("rythme invalide : every doit valoir au moins 1".into());
    }
    update_file(&file, |fields| {
        let kept = repeat_of(fields.get("repeat")).and_then(|r| r.times);
        let repeat = repeat.map(|r| Repeat {
            times: r.times.or(kept),
            ..r
        });
        match repeat.and_then(|r| serde_json::to_value(r).ok()) {
            Some(value) => {
                fields.insert("repeat".into(), value);
                pin_anchor(fields);
            }
            None => {
                fields.remove("repeat");
                fields.remove("anchorAt");
            }
        }
    })
}

/// « Remettre en attente »: back among the due reminders, `at` now, without
/// the history fields. A passage of a series comes back as a single reminder
/// under its history id (no `repeat`, so no `anchorAt` either); a stopped
/// series with its `repeat` and its rhythm: it is due now, then follows its
/// own weekday and hour again.
fn requeue_in(dir: &Path, done_id: &str, now: DateTime<Utc>) -> Result<(), String> {
    let done = done_file_of(dir, done_id)?;
    let file = file_of(dir, done_id)?;
    if file.exists() {
        return Err(format!("un rappel porte déjà cet identifiant : {done_id}"));
    }
    let mut fields = read_object(&done)?;
    if fields.contains_key("seriesId") {
        fields.remove("repeat");
        fields.remove("anchorAt");
    } else if repeat_of(fields.get("repeat")).is_some() && !has_anchor(&fields) {
        // A series that never had an `anchorAt` takes it from the `at` it
        // stopped on, before `at` becomes now.
        pin_anchor(&mut fields);
    }
    for key in HISTORY_FIELDS {
        fields.remove(key);
    }
    fields.insert("id".into(), Value::String(done_id.to_owned()));
    fields.insert("at".into(), Value::String(iso(now)));
    write_object(&done, &fields)?;
    std::fs::rename(&done, &file).map_err(|e| e.to_string())
}

/// The Claude chat a launch opened: the transcript, created around the
/// launch, whose first user message is the reminder's prompt.
fn find_session_in(
    dir: &Path,
    projects: &Path,
    done_id: &str,
) -> Result<Option<SessionEntry>, String> {
    const MINUTE: i64 = 60_000;
    const HOUR: i64 = 60 * MINUTE;
    const DAY: i64 = 24 * HOUR;
    let entry = read_object(&done_file_of(dir, done_id)?)?;
    // A dismissed or stopped passage opened no chat: the one of another
    // passage of its series is not its own.
    if outcome_of(entry.get("outcome")) != Outcome::Launched {
        return Ok(None);
    }
    let Some(prompt) = entry.get("prompt").and_then(Value::as_str) else {
        return Ok(None);
    };
    let when = |key: &str| {
        entry
            .get(key)
            .and_then(Value::as_str)
            .and_then(|t| DateTime::parse_from_rfc3339(t).ok())
            .map(|t| t.timestamp_millis())
    };
    let (from, to, near) = match (when("doneAt"), when("at")) {
        (Some(done), _) => (done - 10 * MINUTE, done + DAY, done),
        (None, Some(at)) => (at - HOUR, at + 7 * DAY, at),
        (None, None) => return Ok(None),
    };
    let ms = |t: i64| t.max(0) as u64;
    Ok(crate::sessions::find_by_first_prompt(
        projects,
        prompt,
        (ms(from), ms(to)),
        ms(near),
    ))
}

/// What tells `rappel.mjs` that this Arkadia re-arms series, and counts their
/// passages down (`repeatTimes`): a file beside
/// the folder, never in it.
fn write_features_in(dir: &Path) -> Result<(), String> {
    let parent = dir.parent().ok_or("dossier des rappels sans parent")?;
    crate::durable_file::write_whole(
        &parent.join("reminders-features.json"),
        "{ \"repeat\": true, \"repeatTimes\": true }",
    )
    .map_err(|e| e.to_string())
}

/// Whether this instance launches reminders: only the daily build, as
/// `pip_follow::ENABLED`.
const ENABLED: bool = !crate::lab::LAB && !cfg!(debug_assertions);

/// Every reminder of the folder, due or not: the page picks the due ones.
#[tauri::command]
pub async fn reminders_list() -> Vec<Reminder> {
    if !ENABLED {
        return Vec::new();
    }
    static FEATURES: Once = Once::new();
    FEATURES.call_once(|| {
        if let Err(e) = write_features_in(&reminders_dir()) {
            eprintln!("[reminders] features file: {e}");
        }
    });
    list_in(&reminders_dir())
}

/// The history (`done\`), the latest first.
#[tauri::command]
pub async fn reminders_history() -> Vec<HistoryEntry> {
    if !ENABLED {
        return Vec::new();
    }
    history_in(&reminders_dir())
}

/// Takes the reminder; gives the id of its history file.
#[tauri::command]
pub async fn reminder_claim(id: String, outcome: Outcome) -> Result<String, String> {
    claim_in(&reminders_dir(), &id, outcome, Utc::now())
}

#[tauri::command]
pub async fn reminder_unclaim(done_id: String) -> Result<(), String> {
    unclaim_in(&reminders_dir(), &done_id)
}

#[tauri::command]
pub async fn reminder_note_pane(done_id: String, pane_id: String) -> Result<(), String> {
    note_pane_in(&reminders_dir(), &done_id, &pane_id)
}

#[tauri::command]
pub async fn reminder_set_at(id: String, at: String) -> Result<(), String> {
    set_at_in(&reminders_dir(), &id, &at)
}

#[tauri::command]
pub async fn reminder_set_repeat(id: String, repeat: Option<Repeat>) -> Result<(), String> {
    set_repeat_in(&reminders_dir(), &id, repeat)
}

#[tauri::command]
pub async fn reminder_requeue(done_id: String) -> Result<(), String> {
    requeue_in(&reminders_dir(), &done_id, Utc::now())
}

/// The Claude session a launch opened, for the read-only preview; `None`
/// when no transcript matches.
#[tauri::command]
pub async fn reminder_find_session(done_id: String) -> Result<Option<SessionEntry>, String> {
    let Some(projects) = crate::sessions::projects_root() else {
        return Ok(None);
    };
    find_session_in(&reminders_dir(), &projects, &done_id)
}

/// Whether a changed path is a reminder file: a `.json` straight in the
/// folder. `done\` (the folder itself or what it holds), the temp files
/// (`<id>.json.tmp`, `.<id>.next.tmp`) and Syncthing's conflict copies are
/// left out.
fn is_reminder_file(dir: &Path, path: &Path) -> bool {
    path.parent() == Some(dir)
        && path.extension().is_some_and(|e| e == "json")
        && !is_conflict_file(path)
}

/// A burst of changes (a temp file written then renamed, a claim) is one
/// event: once the first change is seen, the page is told when the folder
/// has been quiet this long...
const QUIET: StdDuration = StdDuration::from_millis(80);
/// ...or when the burst has lasted this long.
const BURST_MAX: StdDuration = StdDuration::from_millis(250);

/// Tells the page (`reminders-changed`) when the folder changes, for the
/// app's lifetime. Only the daily build, as the commands: Lab and `tauri dev`
/// list nothing. On a failure the page's minute poll stays the fallback.
pub fn spawn_watcher(app: AppHandle) {
    if !ENABLED {
        return;
    }
    std::thread::spawn(move || {
        if let Err(e) = run_watcher(&app, &reminders_dir()) {
            eprintln!("[arkadia reminders] watcher stopped: {e}");
        }
    });
}

fn run_watcher(app: &AppHandle, dir: &Path) -> notify::Result<()> {
    // Missing on a fresh machine: the watch would fail.
    std::fs::create_dir_all(dir)?;
    // FSEvents reports real paths, so a symlinked data folder must be resolved
    // for `is_reminder_file` to recognise them (Windows keeps its own paths:
    // `canonicalize` there gives a `\\?\` form the watcher never reports).
    #[cfg(target_os = "macos")]
    let dir = &std::fs::canonicalize(dir)?;
    let (tx, rx) = channel::<notify::Result<Event>>();
    let mut watcher = RecommendedWatcher::new(tx, Config::default())?;
    watcher.watch(dir, RecursiveMode::NonRecursive)?;
    // A watcher error (a full event buffer) may hide a change: read again.
    let relevant = |event: &notify::Result<Event>| {
        event.as_ref().map_or(true, |e| {
            !matches!(e.kind, EventKind::Access(_))
                && e.paths.iter().any(|p| is_reminder_file(dir, p))
        })
    };
    loop {
        // Waits for a change that matters, then for the burst to settle.
        match rx.recv() {
            Ok(event) if relevant(&event) => {}
            Ok(_) => continue,
            Err(_) => return Ok(()),
        }
        let started = Instant::now();
        loop {
            let Some(left) = BURST_MAX.checked_sub(started.elapsed()) else {
                break;
            };
            match rx.recv_timeout(QUIET.min(left)) {
                Ok(_) => {}
                Err(RecvTimeoutError::Timeout) => break,
                Err(RecvTimeoutError::Disconnected) => return Ok(()),
            }
        }
        let _ = app.emit_to("main", "reminders-changed", ());
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::{Duration, FixedOffset, LocalResult};

    fn write(dir: &Path, name: &str, text: &str) {
        std::fs::write(dir.join(name), text).unwrap();
    }

    const ONE: &str = r#"{
  "id": "abc-1",
  "conversation": "Arkadia",
  "subject": "Rappel : lire la sonde",
  "prompt": "Lis la sonde.",
  "at": "2026-11-17T08:00:00.000Z",
  "createdAt": "2026-11-16T10:00:00.000Z"
}"#;

    /// A local wall-clock time, whatever the machine's zone.
    fn local(y: i32, m: u32, d: u32, h: u32, min: u32) -> DateTime<Utc> {
        Local
            .with_ymd_and_hms(y, m, d, h, min, 0)
            .unwrap()
            .with_timezone(&Utc)
    }

    fn series_file(id: &str, at: DateTime<Utc>, repeat: &str) -> String {
        format!(
            r#"{{"id":"{id}","conversation":"Arkadia","subject":"Rappel : sonde","prompt":"Lis la sonde.","at":"{}","createdAt":"2026-11-16T10:00:00.000Z","repeat":{repeat}}}"#,
            iso(at)
        )
    }

    const DAILY: &str = r#"{"every":1,"unit":"day"}"#;
    const MONTHLY: &str = r#"{"every":1,"unit":"month"}"#;

    fn value(path: &Path) -> Value {
        serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap()
    }

    fn at_of(dir: &Path, id: &str) -> DateTime<Utc> {
        let v = value(&dir.join(format!("{id}.json")));
        DateTime::parse_from_rfc3339(v["at"].as_str().unwrap())
            .unwrap()
            .with_timezone(&Utc)
    }

    fn done_names(dir: &Path) -> Vec<String> {
        let mut names: Vec<String> = std::fs::read_dir(dir.join("done"))
            .map(|d| {
                d.flatten()
                    .map(|e| e.file_name().to_string_lossy().into_owned())
                    .collect()
            })
            .unwrap_or_default();
        names.sort();
        names
    }

    #[test]
    fn watches_only_json_files_at_the_top_of_the_folder() {
        let dir = Path::new("C:/data/reminders");
        assert!(is_reminder_file(dir, &dir.join("abc-1.json")));
        assert!(!is_reminder_file(dir, &dir.join("abc-1.json.tmp")));
        assert!(!is_reminder_file(dir, &dir.join(".abc-1.next.tmp")));
        assert!(!is_reminder_file(dir, &dir.join("done")));
        assert!(!is_reminder_file(dir, &dir.join("done").join("abc-1.json")));
        assert!(!is_reminder_file(dir, Path::new("C:/data/abc-1.json")));
        assert!(!is_reminder_file(
            dir,
            &dir.join("abc-1.sync-conflict-20261215-101010-ABCDEFG.json")
        ));
    }

    #[test]
    fn lists_the_folder_without_done_temp_or_broken_files() {
        let dir = tempfile::tempdir().unwrap();
        write(dir.path(), "abc-1.json", ONE);
        write(dir.path(), "abc-2.json.tmp", ONE);
        write(dir.path(), "broken.json", "{ not json");
        // What Syncthing keeps when both machines changed a file: not a reminder.
        let conflict = "abc-1.sync-conflict-20261215-101010-ABCDEFG.json";
        write(dir.path(), conflict, ONE);
        std::fs::create_dir(dir.path().join("done")).unwrap();
        write(&dir.path().join("done"), "old.json", ONE);
        write(&dir.path().join("done"), conflict, ONE);
        let list = list_in(dir.path());
        assert_eq!(list.len(), 1);
        assert_eq!(history_in(dir.path()).len(), 1);
        assert_eq!(list[0].id, "abc-1");
        assert_eq!(list[0].conversation, "Arkadia");
        assert_eq!(
            list[0].created_at.as_deref(),
            Some("2026-11-16T10:00:00.000Z")
        );
        assert_eq!(list[0].repeat, None);
    }

    #[test]
    fn a_repeat_that_is_no_rhythm_does_not_lose_the_file() {
        let dir = tempfile::tempdir().unwrap();
        write(
            dir.path(),
            "a.json",
            &series_file("a", Utc::now(), r#"{"every":2,"unit":"week"}"#),
        );
        write(
            dir.path(),
            "b.json",
            &series_file("b", Utc::now(), r#"{"every":0,"unit":"day"}"#),
        );
        let list = list_in(dir.path());
        assert_eq!(list.len(), 2);
        let repeat = |id: &str| list.iter().find(|r| r.id == id).unwrap().repeat;
        assert_eq!(
            repeat("a"),
            Some(Repeat {
                every: 2,
                unit: Unit::Week,
                times: None,
            })
        );
        assert_eq!(repeat("b"), None);
    }

    #[test]
    fn a_claimed_reminder_moves_to_done_with_its_outcome() {
        let dir = tempfile::tempdir().unwrap();
        write(dir.path(), "abc-1.json", ONE);
        let now = Utc::now();
        let done_id = claim_in(dir.path(), "abc-1", Outcome::Launched, now).unwrap();
        assert_eq!(done_id, "abc-1");
        assert!(!dir.path().join("abc-1.json").exists());
        let v = value(&dir.path().join("done").join("abc-1.json"));
        assert_eq!(v["outcome"], "launched");
        assert_eq!(v["doneAt"], iso(now));
        assert_eq!(v["prompt"], "Lis la sonde.");
        assert!(list_in(dir.path()).is_empty());
    }

    #[test]
    fn a_reminder_gone_cannot_be_claimed() {
        let dir = tempfile::tempdir().unwrap();
        write(dir.path(), "abc-1.json", ONE);
        claim_in(dir.path(), "abc-1", Outcome::Dismissed, Utc::now()).unwrap();
        assert!(claim_in(dir.path(), "abc-1", Outcome::Launched, Utc::now()).is_err());
        assert!(claim_in(dir.path(), "never-there", Outcome::Launched, Utc::now()).is_err());
        assert!(!dir.path().join("done").join("never-there.json").exists());
    }

    #[test]
    fn a_claim_never_touches_an_older_history_file_of_its_id() {
        let dir = tempfile::tempdir().unwrap();
        let done = dir.path().join("done");
        std::fs::create_dir(&done).unwrap();
        write(&done, "abc-1.json", ONE);
        write(dir.path(), "abc-1.json", ONE);
        let done_id = claim_in(dir.path(), "abc-1", Outcome::Launched, Utc::now()).unwrap();
        // The older file stays as it was; the claim has a new name.
        assert_ne!(done_id, "abc-1");
        assert!(valid_id(&done_id));
        assert_eq!(done_names(dir.path()).len(), 2);
        assert_eq!(
            std::fs::read_to_string(done.join("abc-1.json")).unwrap(),
            ONE
        );
        assert_eq!(
            value(&done.join(format!("{done_id}.json")))["outcome"],
            "launched"
        );
    }

    #[test]
    fn a_claim_under_a_new_name_is_given_back_under_its_own() {
        let dir = tempfile::tempdir().unwrap();
        let done = dir.path().join("done");
        std::fs::create_dir(&done).unwrap();
        write(&done, "abc-1.json", ONE);
        write(dir.path(), "abc-1.json", ONE);
        let before = value(&dir.path().join("abc-1.json"));
        let done_id = claim_in(dir.path(), "abc-1", Outcome::Launched, Utc::now()).unwrap();
        unclaim_in(dir.path(), &done_id).unwrap();
        assert_eq!(value(&dir.path().join("abc-1.json")), before);
        assert_eq!(done_names(dir.path()), vec!["abc-1.json".to_string()]);
    }

    #[test]
    fn a_series_claimed_is_re_armed_and_leaves_a_copy() {
        let dir = tempfile::tempdir().unwrap();
        let at = local(2026, 12, 10, 9, 0);
        let now = local(2026, 12, 10, 9, 30);
        write(dir.path(), "s1.json", &series_file("s1", at, DAILY));
        let done_id = claim_in(dir.path(), "s1", Outcome::Launched, now).unwrap();
        assert!(done_id.starts_with("s1_"));
        assert!(valid_id(&done_id));
        assert_eq!(at_of(dir.path(), "s1"), local(2026, 12, 11, 9, 0));
        assert_eq!(done_names(dir.path()), vec![format!("{done_id}.json")]);
        let copy = value(&dir.path().join("done").join(format!("{done_id}.json")));
        assert_eq!(copy["seriesId"], "s1");
        assert_eq!(copy["outcome"], "launched");
        assert_eq!(copy["id"], done_id.as_str());
        assert_eq!(copy["at"], iso(at));
        let live = list_in(dir.path());
        assert_eq!(live.len(), 1);
        assert_eq!(live[0].id, "s1");
        assert!(live[0].repeat.is_some());
        // Dismissed re-arms too, and a second passage in the same second gets its own name.
        let again = claim_in(dir.path(), "s1", Outcome::Dismissed, now).unwrap();
        assert_ne!(again, done_id);
        assert_eq!(at_of(dir.path(), "s1"), local(2026, 12, 12, 9, 0));
    }

    #[test]
    fn a_passage_is_named_after_its_due_time_not_its_claim() {
        let dir = tempfile::tempdir().unwrap();
        let at = local(2026, 12, 10, 9, 0);
        write(dir.path(), "s1.json", &series_file("s1", at, DAILY));
        let done_id = claim_in(
            dir.path(),
            "s1",
            Outcome::Launched,
            local(2026, 12, 10, 9, 30),
        )
        .unwrap();
        assert_eq!(
            done_id,
            format!("s1_{}", at.format("%Y%m%dT%H%M%S")),
            "the claim's time never enters the name"
        );
    }

    #[test]
    fn a_passage_the_other_machine_took_is_not_launched_again() {
        let dir = tempfile::tempdir().unwrap();
        let at = local(2026, 12, 10, 9, 0);
        let text = series_file("s1", at, DAILY);
        write(dir.path(), "s1.json", &text);
        let first = claim_in(
            dir.path(),
            "s1",
            Outcome::Launched,
            local(2026, 12, 10, 9, 0),
        )
        .unwrap();
        let live = std::fs::read_to_string(dir.path().join("s1.json")).unwrap();
        // This machine's file is still the old passage (the claim's rename has not
        // reached it yet), but the other machine's history copy has.
        write(dir.path(), "s1.json", &text);
        let err = claim_in(
            dir.path(),
            "s1",
            Outcome::Launched,
            local(2026, 12, 10, 9, 0) + Duration::seconds(3),
        )
        .unwrap_err();
        assert!(err.contains("déjà pris"), "{err}");
        assert_eq!(done_names(dir.path()), vec![format!("{first}.json")]);
        // Nothing was moved or re-armed by the refusal.
        assert_eq!(
            std::fs::read_to_string(dir.path().join("s1.json")).unwrap(),
            text
        );
        assert_ne!(live, text);
    }

    #[test]
    fn a_single_reminder_the_other_machine_took_is_not_launched_again() {
        let dir = tempfile::tempdir().unwrap();
        write(dir.path(), "abc-1.json", ONE);
        claim_in(dir.path(), "abc-1", Outcome::Launched, Utc::now()).unwrap();
        let taken = std::fs::read_to_string(dir.path().join("done").join("abc-1.json")).unwrap();
        // The other machine's history copy is here, its removal of the file not yet.
        write(dir.path(), "abc-1.json", ONE);
        let err = claim_in(dir.path(), "abc-1", Outcome::Launched, Utc::now()).unwrap_err();
        assert!(err.contains("déjà pris"), "{err}");
        assert_eq!(done_names(dir.path()), vec!["abc-1.json".to_string()]);
        assert_eq!(
            std::fs::read_to_string(dir.path().join("done").join("abc-1.json")).unwrap(),
            taken
        );
    }

    #[test]
    fn a_new_reminder_with_an_id_already_in_the_history_is_still_claimed() {
        let dir = tempfile::tempdir().unwrap();
        write(dir.path(), "abc-1.json", ONE);
        claim_in(dir.path(), "abc-1", Outcome::Launched, Utc::now()).unwrap();
        // Same id, another reminder (another prompt): not what the history holds.
        write(
            dir.path(),
            "abc-1.json",
            &ONE.replace("Lis la sonde.", "Autre chose."),
        );
        let done_id = claim_in(dir.path(), "abc-1", Outcome::Launched, Utc::now()).unwrap();
        assert_ne!(done_id, "abc-1");
        assert_eq!(done_names(dir.path()).len(), 2);
    }

    #[test]
    fn a_series_three_days_late_comes_back_once() {
        let dir = tempfile::tempdir().unwrap();
        let at = local(2026, 12, 7, 9, 0);
        let now = local(2026, 12, 10, 14, 0);
        write(dir.path(), "s1.json", &series_file("s1", at, DAILY));
        claim_in(dir.path(), "s1", Outcome::Launched, now).unwrap();
        assert_eq!(done_names(dir.path()).len(), 1);
        let next = at_of(dir.path(), "s1");
        assert_eq!(next, local(2026, 12, 11, 9, 0));
        assert!(next > now);
    }

    #[test]
    fn a_series_launched_early_skips_the_occurrence_it_consumed() {
        let dir = tempfile::tempdir().unwrap();
        let at = local(2026, 12, 12, 9, 0);
        let now = local(2026, 12, 10, 14, 0);
        write(
            dir.path(),
            "s1.json",
            &series_file("s1", at, r#"{"every":1,"unit":"week"}"#),
        );
        claim_in(dir.path(), "s1", Outcome::Launched, now).unwrap();
        assert_eq!(at_of(dir.path(), "s1"), local(2026, 12, 19, 9, 0));
    }

    #[test]
    fn a_monthly_series_from_the_31st_keeps_its_day_without_drifting() {
        let dir = tempfile::tempdir().unwrap();
        write(
            dir.path(),
            "s1.json",
            &series_file("s1", local(2026, 1, 31, 9, 0), MONTHLY),
        );
        claim_in(
            dir.path(),
            "s1",
            Outcome::Launched,
            local(2026, 1, 31, 10, 0),
        )
        .unwrap();
        assert_eq!(at_of(dir.path(), "s1"), local(2026, 2, 28, 9, 0));
        claim_in(
            dir.path(),
            "s1",
            Outcome::Launched,
            local(2026, 2, 28, 10, 0),
        )
        .unwrap();
        assert_eq!(at_of(dir.path(), "s1"), local(2026, 3, 31, 9, 0));
        claim_in(
            dir.path(),
            "s1",
            Outcome::Launched,
            local(2026, 3, 31, 10, 0),
        )
        .unwrap();
        assert_eq!(at_of(dir.path(), "s1"), local(2026, 4, 30, 9, 0));
        // A leap year's February has a 29th, and December rolls into January.
        write(
            dir.path(),
            "s2.json",
            &series_file("s2", local(2027, 12, 31, 9, 0), MONTHLY),
        );
        claim_in(
            dir.path(),
            "s2",
            Outcome::Launched,
            local(2027, 12, 31, 10, 0),
        )
        .unwrap();
        assert_eq!(at_of(dir.path(), "s2"), local(2028, 1, 31, 9, 0));
        claim_in(
            dir.path(),
            "s2",
            Outcome::Launched,
            local(2028, 1, 31, 10, 0),
        )
        .unwrap();
        assert_eq!(at_of(dir.path(), "s2"), local(2028, 2, 29, 9, 0));
    }

    #[test]
    fn a_weekly_series_put_off_to_the_next_day_keeps_its_weekday() {
        let dir = tempfile::tempdir().unwrap();
        // Monday the 7th, put off to the Tuesday.
        write(
            dir.path(),
            "s1.json",
            &series_file(
                "s1",
                local(2026, 12, 7, 9, 0),
                r#"{"every":1,"unit":"week"}"#,
            ),
        );
        set_at_in(dir.path(), "s1", &iso(local(2026, 12, 8, 9, 0))).unwrap();
        assert_eq!(at_of(dir.path(), "s1"), local(2026, 12, 8, 9, 0));
        claim_in(
            dir.path(),
            "s1",
            Outcome::Launched,
            local(2026, 12, 8, 9, 30),
        )
        .unwrap();
        assert_eq!(at_of(dir.path(), "s1"), local(2026, 12, 14, 9, 0));
        assert_eq!(
            value(&dir.path().join("s1.json"))["anchorAt"],
            "2026-12-07T09:00:00"
        );
    }

    #[test]
    fn a_daily_series_put_off_to_another_hour_keeps_its_hour() {
        let dir = tempfile::tempdir().unwrap();
        write(
            dir.path(),
            "s1.json",
            &series_file("s1", local(2026, 12, 10, 9, 0), DAILY),
        );
        set_at_in(dir.path(), "s1", &iso(local(2026, 12, 10, 14, 23))).unwrap();
        claim_in(
            dir.path(),
            "s1",
            Outcome::Launched,
            local(2026, 12, 10, 14, 30),
        )
        .unwrap();
        assert_eq!(at_of(dir.path(), "s1"), local(2026, 12, 11, 9, 0));
    }

    #[test]
    fn a_monthly_series_of_the_31st_put_off_to_the_1st_keeps_its_day() {
        let dir = tempfile::tempdir().unwrap();
        write(
            dir.path(),
            "s1.json",
            &series_file("s1", local(2026, 1, 31, 9, 0), MONTHLY),
        );
        set_at_in(dir.path(), "s1", &iso(local(2026, 2, 1, 9, 0))).unwrap();
        claim_in(
            dir.path(),
            "s1",
            Outcome::Launched,
            local(2026, 2, 1, 10, 0),
        )
        .unwrap();
        assert_eq!(at_of(dir.path(), "s1"), local(2026, 2, 28, 9, 0));
        claim_in(
            dir.path(),
            "s1",
            Outcome::Launched,
            local(2026, 2, 28, 10, 0),
        )
        .unwrap();
        assert_eq!(at_of(dir.path(), "s1"), local(2026, 3, 31, 9, 0));
    }

    #[test]
    fn put_off_twice_a_series_still_keeps_its_first_rhythm() {
        let dir = tempfile::tempdir().unwrap();
        write(
            dir.path(),
            "s1.json",
            &series_file(
                "s1",
                local(2026, 12, 7, 9, 0),
                r#"{"every":1,"unit":"week"}"#,
            ),
        );
        set_at_in(dir.path(), "s1", &iso(local(2026, 12, 8, 9, 0))).unwrap();
        set_at_in(dir.path(), "s1", &iso(local(2026, 12, 15, 14, 23))).unwrap();
        assert_eq!(
            value(&dir.path().join("s1.json"))["anchorAt"],
            "2026-12-07T09:00:00"
        );
        claim_in(
            dir.path(),
            "s1",
            Outcome::Dismissed,
            local(2026, 12, 15, 15, 0),
        )
        .unwrap();
        assert_eq!(at_of(dir.path(), "s1"), local(2026, 12, 21, 9, 0));
    }

    #[test]
    fn changing_the_rhythm_starts_it_again_from_the_current_date() {
        let dir = tempfile::tempdir().unwrap();
        write(
            dir.path(),
            "s1.json",
            &series_file("s1", local(2026, 12, 7, 9, 0), DAILY),
        );
        set_at_in(dir.path(), "s1", &iso(local(2026, 12, 9, 18, 0))).unwrap();
        set_repeat_in(
            dir.path(),
            "s1",
            Some(Repeat {
                every: 1,
                unit: Unit::Week,
                times: None,
            }),
        )
        .unwrap();
        assert_eq!(
            value(&dir.path().join("s1.json"))["anchorAt"],
            "2026-12-09T18:00:00"
        );
        claim_in(
            dir.path(),
            "s1",
            Outcome::Launched,
            local(2026, 12, 9, 18, 5),
        )
        .unwrap();
        assert_eq!(at_of(dir.path(), "s1"), local(2026, 12, 16, 18, 0));
        // A single reminder again has no rhythm origin left.
        set_repeat_in(dir.path(), "s1", None).unwrap();
        assert!(value(&dir.path().join("s1.json")).get("anchorAt").is_none());
    }

    /// Paris-like clocks in 2026: forward 02:00 to 03:00 on 29 March, back
    /// 03:00 to 02:00 on 25 October, whatever the machine's zone.
    #[derive(Clone, Copy, Debug)]
    struct Paris;

    impl Paris {
        fn winter() -> FixedOffset {
            FixedOffset::east_opt(3600).unwrap()
        }
        fn summer() -> FixedOffset {
            FixedOffset::east_opt(7200).unwrap()
        }
    }

    impl TimeZone for Paris {
        type Offset = FixedOffset;

        fn from_offset(_: &FixedOffset) -> Self {
            Paris
        }

        fn offset_from_local_date(&self, _: &NaiveDate) -> LocalResult<FixedOffset> {
            LocalResult::Single(Paris::winter())
        }

        fn offset_from_local_datetime(&self, local: &NaiveDateTime) -> LocalResult<FixedOffset> {
            let at = |m: u32, d: u32, h: u32| {
                NaiveDate::from_ymd_opt(2026, m, d)
                    .unwrap()
                    .and_hms_opt(h, 0, 0)
                    .unwrap()
            };
            if *local < at(3, 29, 2) {
                LocalResult::Single(Paris::winter())
            } else if *local < at(3, 29, 3) {
                LocalResult::None
            } else if *local < at(10, 25, 2) {
                LocalResult::Single(Paris::summer())
            } else if *local < at(10, 25, 3) {
                LocalResult::Ambiguous(Paris::summer(), Paris::winter())
            } else {
                LocalResult::Single(Paris::winter())
            }
        }

        fn offset_from_utc_date(&self, utc: &NaiveDate) -> FixedOffset {
            self.offset_from_utc_datetime(&utc.and_hms_opt(12, 0, 0).unwrap())
        }

        fn offset_from_utc_datetime(&self, utc: &NaiveDateTime) -> FixedOffset {
            let at = |m: u32, d: u32| {
                NaiveDate::from_ymd_opt(2026, m, d)
                    .unwrap()
                    .and_hms_opt(1, 0, 0)
                    .unwrap()
            };
            if *utc >= at(3, 29) && *utc < at(10, 25) {
                Paris::summer()
            } else {
                Paris::winter()
            }
        }
    }

    fn utc(y: i32, m: u32, d: u32, h: u32, min: u32) -> DateTime<Utc> {
        Utc.with_ymd_and_hms(y, m, d, h, min, 0).unwrap()
    }

    #[test]
    fn a_series_in_the_clock_change_gap_comes_back_at_its_own_hour() {
        let anchor = NaiveDate::from_ymd_opt(2026, 3, 27)
            .unwrap()
            .and_hms_opt(2, 30, 0)
            .unwrap();
        let daily = Repeat {
            every: 1,
            unit: Unit::Day,
            times: None,
        };
        // 02:30 does not exist on the 29th: that day it is 03:30 (01:30 UTC).
        let gap = next_after(&Paris, anchor, daily, utc(2026, 3, 28, 1, 31)).unwrap();
        assert_eq!(gap, utc(2026, 3, 29, 1, 30));
        // And the day after it is 02:30 again (00:30 UTC), not 03:30.
        let after = next_after(&Paris, anchor, daily, gap).unwrap();
        assert_eq!(after, utc(2026, 3, 30, 0, 30));
        // The same through the file a claim writes.
        let mut fields = Map::new();
        fields.insert("at".into(), Value::String(iso(gap)));
        fields.insert("anchorAt".into(), Value::String(anchor_text(anchor)));
        fields.insert("repeat".into(), serde_json::to_value(daily).unwrap());
        let next = rearmed(&Paris, &fields, gap).unwrap().unwrap();
        assert_eq!(next["at"], iso(after));
    }

    #[test]
    fn a_stopped_series_moves_to_done_without_re_arming() {
        let dir = tempfile::tempdir().unwrap();
        write(
            dir.path(),
            "s1.json",
            &series_file("s1", local(2026, 12, 10, 9, 0), DAILY),
        );
        let done_id = claim_in(
            dir.path(),
            "s1",
            Outcome::Stopped,
            local(2026, 12, 10, 10, 0),
        )
        .unwrap();
        assert_eq!(done_id, "s1");
        assert!(list_in(dir.path()).is_empty());
        let v = value(&dir.path().join("done").join("s1.json"));
        assert_eq!(v["outcome"], "stopped");
        assert!(v.get("seriesId").is_none());
        assert_eq!(v["repeat"]["unit"], "day");
    }

    #[test]
    fn unclaiming_brings_a_single_reminder_back_as_it_was() {
        let dir = tempfile::tempdir().unwrap();
        write(dir.path(), "abc-1.json", ONE);
        let before = value(&dir.path().join("abc-1.json"));
        let done_id = claim_in(dir.path(), "abc-1", Outcome::Launched, Utc::now()).unwrap();
        note_pane_in(dir.path(), &done_id, "pane-7").unwrap();
        unclaim_in(dir.path(), &done_id).unwrap();
        assert_eq!(value(&dir.path().join("abc-1.json")), before);
        assert!(done_names(dir.path()).is_empty());
        assert!(unclaim_in(dir.path(), &done_id).is_err());
    }

    #[test]
    fn unclaiming_a_single_reminder_refuses_to_overwrite_a_live_file() {
        let dir = tempfile::tempdir().unwrap();
        write(dir.path(), "abc-1.json", ONE);
        let done_id = claim_in(dir.path(), "abc-1", Outcome::Launched, Utc::now()).unwrap();
        write(dir.path(), "abc-1.json", ONE);
        assert!(unclaim_in(dir.path(), &done_id).is_err());
    }

    #[test]
    fn unclaiming_a_series_restores_its_original_file_and_date() {
        let dir = tempfile::tempdir().unwrap();
        write(
            dir.path(),
            "s1.json",
            &series_file("s1", local(2026, 1, 31, 9, 0), MONTHLY),
        );
        let before = value(&dir.path().join("s1.json"));
        let done_id = claim_in(
            dir.path(),
            "s1",
            Outcome::Launched,
            local(2026, 1, 31, 10, 0),
        )
        .unwrap();
        assert_ne!(value(&dir.path().join("s1.json")), before);
        unclaim_in(dir.path(), &done_id).unwrap();
        assert_eq!(value(&dir.path().join("s1.json")), before);
        assert!(done_names(dir.path()).is_empty());
    }

    #[test]
    fn requeuing_a_launched_reminder_makes_it_due_without_history_fields() {
        let dir = tempfile::tempdir().unwrap();
        write(dir.path(), "abc-1.json", ONE);
        let done_id = claim_in(dir.path(), "abc-1", Outcome::Launched, Utc::now()).unwrap();
        note_pane_in(dir.path(), &done_id, "pane-7").unwrap();
        let now = Utc::now();
        requeue_in(dir.path(), &done_id, now).unwrap();
        assert!(done_names(dir.path()).is_empty());
        let v = value(&dir.path().join("abc-1.json"));
        assert_eq!(v["at"], iso(now));
        for key in HISTORY_FIELDS {
            assert!(v.get(key).is_none(), "{key} left");
        }
        assert_eq!(v["prompt"], "Lis la sonde.");
    }

    #[test]
    fn requeuing_a_passage_of_a_series_gives_a_single_reminder() {
        let dir = tempfile::tempdir().unwrap();
        write(
            dir.path(),
            "s1.json",
            &series_file("s1", local(2026, 12, 10, 9, 0), DAILY),
        );
        let done_id = claim_in(
            dir.path(),
            "s1",
            Outcome::Launched,
            local(2026, 12, 10, 10, 0),
        )
        .unwrap();
        requeue_in(dir.path(), &done_id, Utc::now()).unwrap();
        let v = value(&dir.path().join(format!("{done_id}.json")));
        assert!(v.get("repeat").is_none());
        assert!(v.get("seriesId").is_none());
        assert_eq!(v["id"], done_id.as_str());
        // The series itself is still there, re-armed.
        assert!(dir.path().join("s1.json").exists());
        assert!(done_names(dir.path()).is_empty());
    }

    #[test]
    fn requeuing_a_stopped_series_gives_it_back_its_repeat() {
        let dir = tempfile::tempdir().unwrap();
        write(
            dir.path(),
            "s1.json",
            &series_file("s1", local(2026, 12, 10, 9, 0), DAILY),
        );
        claim_in(
            dir.path(),
            "s1",
            Outcome::Stopped,
            local(2026, 12, 10, 10, 0),
        )
        .unwrap();
        requeue_in(dir.path(), "s1", Utc::now()).unwrap();
        let live = list_in(dir.path());
        assert_eq!(live.len(), 1);
        assert_eq!(
            live[0].repeat,
            Some(Repeat {
                every: 1,
                unit: Unit::Day,
                times: None,
            })
        );
    }

    #[test]
    fn requeuing_a_stopped_series_keeps_its_rhythm() {
        let dir = tempfile::tempdir().unwrap();
        // Monday the 7th at 9:00, put off to the Tuesday, then stopped.
        write(
            dir.path(),
            "s1.json",
            &series_file(
                "s1",
                local(2026, 12, 7, 9, 0),
                r#"{"every":1,"unit":"week"}"#,
            ),
        );
        set_at_in(dir.path(), "s1", &iso(local(2026, 12, 8, 9, 0))).unwrap();
        claim_in(
            dir.path(),
            "s1",
            Outcome::Stopped,
            local(2026, 12, 8, 10, 0),
        )
        .unwrap();
        // Put back on a Wednesday afternoon.
        let now = local(2026, 12, 9, 14, 37);
        requeue_in(dir.path(), "s1", now).unwrap();
        let v = value(&dir.path().join("s1.json"));
        assert_eq!(v["anchorAt"], "2026-12-07T09:00:00");
        assert_eq!(v["at"], iso(now));
        // Launched, it comes back the following Monday at 9:00.
        claim_in(
            dir.path(),
            "s1",
            Outcome::Launched,
            local(2026, 12, 9, 14, 40),
        )
        .unwrap();
        assert_eq!(at_of(dir.path(), "s1"), local(2026, 12, 14, 9, 0));
    }

    #[test]
    fn requeuing_a_stopped_series_without_anchor_pins_the_one_it_stopped_on() {
        let dir = tempfile::tempdir().unwrap();
        write(
            dir.path(),
            "s1.json",
            &series_file(
                "s1",
                local(2026, 12, 7, 9, 0),
                r#"{"every":1,"unit":"week"}"#,
            ),
        );
        claim_in(
            dir.path(),
            "s1",
            Outcome::Stopped,
            local(2026, 12, 7, 10, 0),
        )
        .unwrap();
        requeue_in(dir.path(), "s1", local(2026, 12, 9, 14, 37)).unwrap();
        assert_eq!(
            value(&dir.path().join("s1.json"))["anchorAt"],
            "2026-12-07T09:00:00"
        );
    }

    #[test]
    fn the_list_carries_the_anchor_of_a_series_put_off() {
        let dir = tempfile::tempdir().unwrap();
        write(
            dir.path(),
            "s1.json",
            &series_file(
                "s1",
                local(2026, 12, 7, 9, 0),
                r#"{"every":1,"unit":"week"}"#,
            ),
        );
        write(dir.path(), "abc-1.json", ONE);
        set_at_in(dir.path(), "s1", &iso(local(2026, 12, 8, 9, 0))).unwrap();
        let list: Vec<Value> = list_in(dir.path())
            .iter()
            .map(|r| serde_json::to_value(r).unwrap())
            .collect();
        let series = list.iter().find(|r| r["id"] == "s1").unwrap();
        assert_eq!(series["anchorAt"], "2026-12-07T09:00:00");
        let single = list.iter().find(|r| r["id"] == "abc-1").unwrap();
        assert!(single["anchorAt"].is_null());
    }

    #[test]
    fn requeuing_a_passage_of_a_series_drops_its_anchor() {
        let dir = tempfile::tempdir().unwrap();
        write(
            dir.path(),
            "s1.json",
            &series_file("s1", local(2026, 12, 10, 9, 0), DAILY),
        );
        set_at_in(dir.path(), "s1", &iso(local(2026, 12, 10, 18, 0))).unwrap();
        let done_id = claim_in(
            dir.path(),
            "s1",
            Outcome::Launched,
            local(2026, 12, 10, 18, 5),
        )
        .unwrap();
        requeue_in(dir.path(), &done_id, Utc::now()).unwrap();
        let v = value(&dir.path().join(format!("{done_id}.json")));
        assert!(v.get("repeat").is_none());
        assert!(v.get("anchorAt").is_none());
    }

    #[test]
    fn requeuing_is_refused_while_a_live_file_has_the_id() {
        let dir = tempfile::tempdir().unwrap();
        write(dir.path(), "abc-1.json", ONE);
        let done_id = claim_in(dir.path(), "abc-1", Outcome::Dismissed, Utc::now()).unwrap();
        write(dir.path(), "abc-1.json", ONE);
        assert!(requeue_in(dir.path(), &done_id, Utc::now()).is_err());
        assert_eq!(done_names(dir.path()), vec!["abc-1.json".to_string()]);
    }

    #[test]
    fn the_history_reads_old_files_and_leaves_out_aberrant_ones() {
        let dir = tempfile::tempdir().unwrap();
        let done = dir.path().join("done");
        std::fs::create_dir(&done).unwrap();
        // Before `outcome`: no fields to read, so launched, no doneAt.
        write(&done, "old.json", ONE);
        write(
            &done,
            "new.json",
            r#"{"id":"new","conversation":"Arkadia","subject":"s","prompt":"p","at":"2026-11-10T08:00:00.000Z","outcome":"dismissed","doneAt":"2026-12-09T09:23:00.000Z","paneId":"p1"}"#,
        );
        write(
            &done,
            "mid.json",
            r#"{"id":"mid","conversation":"Arkadia","subject":"s","prompt":"p","at":"2026-11-30T08:00:00.000Z","outcome":"stopped","doneAt":"2026-12-01T09:00:00.000Z"}"#,
        );
        write(
            &done,
            "weird.json",
            r#"{"id":"weird","conversation":"Une phrase\nsur deux lignes","subject":"s","prompt":"p","at":"2026-12-10T08:00:00.000Z"}"#,
        );
        write(&done, "broken.json", "{ nope");
        let list = history_in(dir.path());
        let ids: Vec<&str> = list.iter().map(|e| e.id.as_str()).collect();
        assert_eq!(ids, vec!["new", "mid", "old"]);
        let old = &list[2];
        assert_eq!(old.outcome, Outcome::Launched);
        assert_eq!(old.done_at, None);
        assert_eq!(list[0].outcome, Outcome::Dismissed);
        assert_eq!(list[0].pane_id.as_deref(), Some("p1"));
        assert_eq!(list[1].outcome, Outcome::Stopped);
    }

    #[test]
    fn set_at_and_set_repeat_keep_the_other_fields() {
        let dir = tempfile::tempdir().unwrap();
        write(dir.path(), "abc-1.json", ONE);
        set_at_in(dir.path(), "abc-1", "2026-11-18T08:00:00.000Z").unwrap();
        set_repeat_in(
            dir.path(),
            "abc-1",
            Some(Repeat {
                every: 2,
                unit: Unit::Day,
                times: None,
            }),
        )
        .unwrap();
        let list = list_in(dir.path());
        assert_eq!(list[0].at, "2026-11-18T08:00:00.000Z");
        assert_eq!(list[0].prompt, "Lis la sonde.");
        assert_eq!(
            list[0].repeat,
            Some(Repeat {
                every: 2,
                unit: Unit::Day,
                times: None,
            })
        );
        set_repeat_in(dir.path(), "abc-1", None).unwrap();
        assert_eq!(list_in(dir.path())[0].repeat, None);
        assert!(set_repeat_in(
            dir.path(),
            "abc-1",
            Some(Repeat {
                every: 0,
                unit: Unit::Day,
                times: None,
            })
        )
        .is_err());
        assert!(!dir.path().join("abc-1.json.tmp").exists());
    }

    #[test]
    fn a_launch_notes_its_pane_on_the_history_file() {
        let dir = tempfile::tempdir().unwrap();
        write(dir.path(), "abc-1.json", ONE);
        let done_id = claim_in(dir.path(), "abc-1", Outcome::Launched, Utc::now()).unwrap();
        note_pane_in(dir.path(), &done_id, "pane-7").unwrap();
        assert_eq!(history_in(dir.path())[0].pane_id.as_deref(), Some("pane-7"));
        assert!(note_pane_in(dir.path(), &done_id, "").is_err());
    }

    #[test]
    fn refuses_ids_and_dates_it_cannot_trust() {
        let dir = tempfile::tempdir().unwrap();
        write(dir.path(), "abc-1.json", ONE);
        assert!(claim_in(dir.path(), "..\\abc-1", Outcome::Launched, Utc::now()).is_err());
        assert!(unclaim_in(dir.path(), "../abc-1").is_err());
        assert!(requeue_in(dir.path(), "a/b", Utc::now()).is_err());
        assert!(set_at_in(dir.path(), "abc-1/../x", "2026-11-18T08:00:00Z").is_err());
        assert!(set_at_in(dir.path(), "abc-1", "demain").is_err());
        assert_eq!(list_in(dir.path())[0].at, "2026-11-17T08:00:00.000Z");
    }

    /// A daily series with `times` passages left.
    fn counted(times: u32) -> String {
        format!(r#"{{"every":1,"unit":"day","times":{times}}}"#)
    }

    fn times_of(dir: &Path, id: &str) -> Option<u64> {
        value(&dir.join(format!("{id}.json")))["repeat"]["times"].as_u64()
    }

    #[test]
    fn a_launched_passage_takes_one_off_the_times_left() {
        let dir = tempfile::tempdir().unwrap();
        write(
            dir.path(),
            "s1.json",
            &series_file("s1", local(2026, 12, 10, 9, 0), &counted(3)),
        );
        let done_id = claim_in(
            dir.path(),
            "s1",
            Outcome::Launched,
            local(2026, 12, 10, 9, 5),
        )
        .unwrap();
        assert_eq!(times_of(dir.path(), "s1"), Some(2));
        assert_eq!(at_of(dir.path(), "s1"), local(2026, 12, 11, 9, 0));
        // The passage in the history is the series as it was taken.
        let copy = value(&dir.path().join("done").join(format!("{done_id}.json")));
        assert_eq!(copy["repeat"]["times"], 3);
    }

    #[test]
    fn the_last_passage_ends_the_series() {
        let dir = tempfile::tempdir().unwrap();
        write(
            dir.path(),
            "s1.json",
            &series_file("s1", local(2026, 12, 10, 9, 0), &counted(1)),
        );
        let done_id = claim_in(
            dir.path(),
            "s1",
            Outcome::Launched,
            local(2026, 12, 10, 9, 5),
        )
        .unwrap();
        assert!(!dir.path().join("s1.json").exists());
        assert!(list_in(dir.path()).is_empty());
        let history = history_in(dir.path());
        assert_eq!(history.len(), 1);
        assert_eq!(history[0].id, done_id);
        assert_eq!(history[0].outcome, Outcome::Launched);
    }

    #[test]
    fn skipping_a_passage_counts_as_one_and_the_last_ends_the_series() {
        let dir = tempfile::tempdir().unwrap();
        write(
            dir.path(),
            "s1.json",
            &series_file("s1", local(2026, 12, 10, 9, 0), &counted(2)),
        );
        let now = local(2026, 12, 10, 9, 5);
        claim_in(dir.path(), "s1", Outcome::Dismissed, now).unwrap();
        assert_eq!(times_of(dir.path(), "s1"), Some(1));
        claim_in(
            dir.path(),
            "s1",
            Outcome::Dismissed,
            local(2026, 12, 11, 9, 5),
        )
        .unwrap();
        assert!(!dir.path().join("s1.json").exists());
        assert_eq!(done_names(dir.path()).len(), 2);
    }

    #[test]
    fn passages_missed_in_a_row_count_as_one() {
        let dir = tempfile::tempdir().unwrap();
        write(
            dir.path(),
            "s1.json",
            &series_file("s1", local(2026, 12, 7, 9, 0), &counted(5)),
        );
        claim_in(
            dir.path(),
            "s1",
            Outcome::Launched,
            local(2026, 12, 10, 14, 0),
        )
        .unwrap();
        assert_eq!(times_of(dir.path(), "s1"), Some(4));
    }

    #[test]
    fn putting_a_passage_off_keeps_the_times_left() {
        let dir = tempfile::tempdir().unwrap();
        write(
            dir.path(),
            "s1.json",
            &series_file("s1", local(2026, 12, 10, 9, 0), &counted(3)),
        );
        set_at_in(dir.path(), "s1", &iso(local(2026, 12, 12, 18, 0))).unwrap();
        assert_eq!(times_of(dir.path(), "s1"), Some(3));
    }

    #[test]
    fn changing_the_rhythm_keeps_the_times_left_unless_it_brings_its_own() {
        let dir = tempfile::tempdir().unwrap();
        write(
            dir.path(),
            "s1.json",
            &series_file("s1", local(2026, 12, 10, 9, 0), &counted(3)),
        );
        let weekly = |times| Repeat {
            every: 1,
            unit: Unit::Week,
            times,
        };
        set_repeat_in(dir.path(), "s1", Some(weekly(None))).unwrap();
        let v = value(&dir.path().join("s1.json"));
        assert_eq!(v["repeat"]["unit"], "week");
        assert_eq!(v["repeat"]["times"], 3);
        set_repeat_in(dir.path(), "s1", Some(weekly(Some(7)))).unwrap();
        assert_eq!(times_of(dir.path(), "s1"), Some(7));
        // A series that was endless stays so.
        write(
            dir.path(),
            "s2.json",
            &series_file("s2", local(2026, 12, 10, 9, 0), DAILY),
        );
        set_repeat_in(dir.path(), "s2", Some(weekly(None))).unwrap();
        assert!(value(&dir.path().join("s2.json"))["repeat"]
            .get("times")
            .is_none());
    }

    #[test]
    fn a_stopped_series_comes_back_with_its_times_left() {
        let dir = tempfile::tempdir().unwrap();
        write(
            dir.path(),
            "s1.json",
            &series_file("s1", local(2026, 12, 10, 9, 0), &counted(4)),
        );
        let done_id = claim_in(
            dir.path(),
            "s1",
            Outcome::Stopped,
            local(2026, 12, 10, 9, 5),
        )
        .unwrap();
        requeue_in(dir.path(), &done_id, Utc::now()).unwrap();
        assert_eq!(times_of(dir.path(), &done_id), Some(4));
    }

    #[test]
    fn unclaiming_the_last_passage_gives_the_series_back() {
        let dir = tempfile::tempdir().unwrap();
        write(
            dir.path(),
            "s1.json",
            &series_file("s1", local(2026, 12, 10, 9, 0), &counted(1)),
        );
        let before = value(&dir.path().join("s1.json"));
        let done_id = claim_in(
            dir.path(),
            "s1",
            Outcome::Launched,
            local(2026, 12, 10, 9, 5),
        )
        .unwrap();
        unclaim_in(dir.path(), &done_id).unwrap();
        assert_eq!(value(&dir.path().join("s1.json")), before);
        assert!(done_names(dir.path()).is_empty());
    }

    #[test]
    fn a_times_that_is_not_a_count_leaves_an_endless_series() {
        let dir = tempfile::tempdir().unwrap();
        for (id, times) in [
            ("a", "0"),
            ("b", "-2"),
            ("c", "2.5"),
            ("d", r#""3""#),
            ("e", "null"),
            ("f", "99999999999"),
        ] {
            let repeat = format!(r#"{{"every":1,"unit":"day","times":{times}}}"#);
            write(
                dir.path(),
                &format!("{id}.json"),
                &series_file(id, local(2026, 12, 10, 9, 0), &repeat),
            );
        }
        write(
            dir.path(),
            "g.json",
            &series_file("g", local(2026, 12, 10, 9, 0), &counted(3)),
        );
        let list = list_in(dir.path());
        assert_eq!(list.len(), 7);
        for r in &list {
            let want = (r.id == "g").then_some(3);
            assert_eq!(r.repeat.unwrap().times, want, "{}", r.id);
        }
        // Claimed, a series with such a times is re-armed, not ended.
        claim_in(
            dir.path(),
            "a",
            Outcome::Launched,
            local(2026, 12, 10, 9, 5),
        )
        .unwrap();
        assert_eq!(at_of(dir.path(), "a"), local(2026, 12, 11, 9, 0));
    }

    #[test]
    fn the_features_file_lands_beside_the_folder() {
        let root = tempfile::tempdir().unwrap();
        let dir = root.path().join("reminders");
        std::fs::create_dir(&dir).unwrap();
        write_features_in(&dir).unwrap();
        let features = value(&root.path().join("reminders-features.json"));
        assert_eq!(features["repeat"], true);
        assert_eq!(features["repeatTimes"], true);
        assert!(std::fs::read_dir(&dir).unwrap().next().is_none());
    }

    /// A transcript whose first lines are noise, then the user's message.
    fn transcript(root: &Path, project: &str, session: &str, prompt: &str) -> PathBuf {
        let folder = root.join(project);
        std::fs::create_dir_all(&folder).unwrap();
        let path = folder.join(format!("{session}.jsonl"));
        let lines = [
            r#"{"type":"queue-operation","operation":"enqueue"}"#.to_string(),
            serde_json::json!({"type":"user","cwd":"C:\\work\\arkadia","message":{"role":"user","content":prompt}}).to_string(),
            r#"{"type":"ai-title","aiTitle":"Lire la sonde"}"#.to_string(),
        ];
        std::fs::write(&path, lines.join("\n") + "\n").unwrap();
        path
    }

    fn launched(dir: &Path, done_at: DateTime<Utc>) -> String {
        write(dir, "abc-1.json", ONE);
        claim_in(dir, "abc-1", Outcome::Launched, done_at).unwrap()
    }

    #[test]
    fn finds_the_session_a_launch_opened() {
        let dir = tempfile::tempdir().unwrap();
        let projects = tempfile::tempdir().unwrap();
        transcript(projects.path(), "p1", "other", "Autre chose.");
        transcript(projects.path(), "p2", "mine", "  Lis la sonde.\n");
        let done_id = launched(dir.path(), Utc::now());
        let found = find_session_in(dir.path(), projects.path(), &done_id)
            .unwrap()
            .unwrap();
        assert_eq!(found.id, "mine");
        assert!(found.path.ends_with("mine.jsonl"));
        assert_eq!(found.cwd, "C:\\work\\arkadia");
        assert_eq!(found.title, "Lire la sonde");
        assert!(!found.from_prompt);
    }

    #[test]
    fn finds_nothing_for_another_prompt_or_outside_the_window() {
        let dir = tempfile::tempdir().unwrap();
        let projects = tempfile::tempdir().unwrap();
        transcript(projects.path(), "p1", "other", "Autre chose.");
        let done_id = launched(dir.path(), Utc::now());
        assert!(find_session_in(dir.path(), projects.path(), &done_id)
            .unwrap()
            .is_none());
        // The right prompt, but its transcript was created now, 3 days after the launch.
        transcript(projects.path(), "p1", "mine", "Lis la sonde.");
        let old = tempfile::tempdir().unwrap();
        let old_id = launched(old.path(), Utc::now() - Duration::days(3));
        assert!(find_session_in(old.path(), projects.path(), &old_id)
            .unwrap()
            .is_none());
    }

    #[test]
    fn without_done_at_the_window_is_read_around_at() {
        let dir = tempfile::tempdir().unwrap();
        let done = dir.path().join("done");
        std::fs::create_dir(&done).unwrap();
        let projects = tempfile::tempdir().unwrap();
        transcript(projects.path(), "p1", "mine", "Lis la sonde.");
        let at = |t: DateTime<Utc>| {
            format!(
                r#"{{"id":"x","conversation":"Arkadia","subject":"s","prompt":"Lis la sonde.","at":"{}"}}"#,
                iso(t)
            )
        };
        write(&done, "near.json", &at(Utc::now() - Duration::days(2)));
        write(&done, "far.json", &at(Utc::now() - Duration::days(30)));
        assert!(find_session_in(dir.path(), projects.path(), "near")
            .unwrap()
            .is_some());
        assert!(find_session_in(dir.path(), projects.path(), "far")
            .unwrap()
            .is_none());
    }

    #[test]
    fn among_twins_the_session_created_closest_to_the_launch_wins() {
        let dir = tempfile::tempdir().unwrap();
        let projects = tempfile::tempdir().unwrap();
        transcript(projects.path(), "p1", "first", "Lis la sonde.");
        std::thread::sleep(std::time::Duration::from_millis(30));
        transcript(projects.path(), "p1", "second", "Lis la sonde.");
        let done_id = launched(dir.path(), Utc::now() + Duration::seconds(5));
        let found = find_session_in(dir.path(), projects.path(), &done_id)
            .unwrap()
            .unwrap();
        assert_eq!(found.id, "second");
    }

    #[test]
    fn a_series_whose_date_cannot_be_read_stays_in_place_when_claimed() {
        let dir = tempfile::tempdir().unwrap();
        write(
            dir.path(),
            "s1.json",
            r#"{"id":"s1","conversation":"Arkadia","subject":"s","prompt":"p","at":"bientôt","repeat":{"every":1,"unit":"day"}}"#,
        );
        assert!(claim_in(dir.path(), "s1", Outcome::Launched, Utc::now()).is_err());
        assert!(dir.path().join("s1.json").exists());
        assert!(done_names(dir.path()).is_empty());
    }

    #[test]
    fn a_re_armed_series_leaves_no_temp_file_behind() {
        let dir = tempfile::tempdir().unwrap();
        write(
            dir.path(),
            "s1.json",
            &series_file("s1", local(2026, 12, 10, 9, 0), DAILY),
        );
        claim_in(
            dir.path(),
            "s1",
            Outcome::Launched,
            local(2026, 12, 10, 10, 0),
        )
        .unwrap();
        let mut names: Vec<String> = std::fs::read_dir(dir.path())
            .unwrap()
            .flatten()
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .collect();
        names.sort();
        assert_eq!(names, vec!["done".to_string(), "s1.json".to_string()]);
    }

    #[test]
    fn an_unknown_outcome_reads_as_a_launch() {
        let dir = tempfile::tempdir().unwrap();
        let done = dir.path().join("done");
        std::fs::create_dir(&done).unwrap();
        write(
            &done,
            "odd.json",
            r#"{"id":"odd","conversation":"Arkadia","subject":"s","prompt":"p","at":"2026-11-10T08:00:00.000Z","outcome":"snoozed"}"#,
        );
        write(
            &done,
            "num.json",
            r#"{"id":"num","conversation":"Arkadia","subject":"s","prompt":"p","at":"2026-11-10T08:00:00.000Z","outcome":3}"#,
        );
        let list = history_in(dir.path());
        assert_eq!(list.len(), 2);
        assert!(list.iter().all(|e| e.outcome == Outcome::Launched));
    }

    #[test]
    fn an_edit_never_recreates_a_file_a_claim_just_moved() {
        let dir = tempfile::tempdir().unwrap();
        write(dir.path(), "abc-1.json", ONE);
        let file = dir.path().join("abc-1.json");
        // The claim lands between the read and the write.
        let result = update_file(&file, |_| {
            std::fs::remove_file(&file).unwrap();
        });
        assert!(result.is_err());
        assert!(!file.exists());
    }

    #[test]
    fn finds_no_session_for_a_dismissed_or_stopped_passage() {
        let dir = tempfile::tempdir().unwrap();
        let projects = tempfile::tempdir().unwrap();
        transcript(projects.path(), "p2", "mine", "Lis la sonde.");
        write(
            dir.path(),
            "s1.json",
            &series_file("s1", Utc::now(), DAILY).replace("Lis la sonde.", "Lis la sonde."),
        );
        let launched_id = claim_in(dir.path(), "s1", Outcome::Launched, Utc::now()).unwrap();
        // The series is re-armed: its next passage is dismissed.
        let dismissed_id = claim_in(dir.path(), "s1", Outcome::Dismissed, Utc::now()).unwrap();
        assert!(find_session_in(dir.path(), projects.path(), &launched_id)
            .unwrap()
            .is_some());
        assert!(find_session_in(dir.path(), projects.path(), &dismissed_id)
            .unwrap()
            .is_none());
        let stopped_id = claim_in(dir.path(), "s1", Outcome::Stopped, Utc::now()).unwrap();
        assert!(find_session_in(dir.path(), projects.path(), &stopped_id)
            .unwrap()
            .is_none());
    }
}
