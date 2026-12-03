//! Chrome falls silent while a dictation is under way, and speaks again once
//! it is over (the user's ask of 03/12/2026): a video or a stream playing
//! meanwhile reached the microphone. The page tells when (`dictationMute.ts`,
//! from Claude Code's voice status); this thread mutes Chrome in Windows'
//! volume mixer, on every output, and unmutes only what it muted: a Chrome
//! muted by hand stays muted.
//!
//! - A Chrome sound that starts mid-dictation is muted too: the sessions are
//!   looked over again every `RESCAN` while muted.
//! - The page renews the mute while the dictation lasts: a minute without word
//!   (a page reloaded mid-dictation) and the sound comes back by itself.
//! - Windows may keep an app's mute across the app's restarts: the muted
//!   sessions are written down before the mute, and a session that could not
//!   be unmuted (Chrome closed mid-dictation, an Arkadia that died) is
//!   unmuted the next time Chrome shows up in the mixer.

use std::collections::HashSet;
use std::path::PathBuf;

/// Chrome's own processes, whatever their role: its sound plays from a
/// utility process.
fn is_chrome_exe(exe: &str) -> bool {
    exe.eq_ignore_ascii_case("chrome.exe")
}

/// A session identifier names its app's exe, ended by `%b`
/// (`{0.0.0.00000000}.{…}|\Device\HarddiskVolume3\…\chrome.exe%b{…}`): the
/// way to know a session whose process can't be read.
fn names_chrome(session_id: &str) -> bool {
    session_id.to_ascii_lowercase().contains("\\chrome.exe%b")
}

/// The sessions still to unmute, per instance: the Lab's mutes are its own,
/// and so are a `tauri dev` build's, which runs beside the daily Arkadia.
fn pending_path() -> PathBuf {
    dirs::data_local_dir()
        .unwrap_or_else(|| PathBuf::from("."))
        .join("Arkadia")
        .join(if crate::lab::LAB {
            "dictation-mute.lab.txt"
        } else if cfg!(debug_assertions) {
            "dictation-mute.dev.txt"
        } else {
            "dictation-mute.txt"
        })
}

fn parse_pending(text: &str) -> HashSet<String> {
    text.lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .map(str::to_owned)
        .collect()
}

fn format_pending<'a>(ids: impl IntoIterator<Item = &'a String>) -> String {
    let mut ids: Vec<&String> = ids.into_iter().collect();
    ids.sort();
    ids.dedup();
    ids.into_iter().map(|id| format!("{id}\n")).collect()
}

/// The page's word: a dictation is under way (true), or over (false).
// On the main thread, so the words keep their order: an async `true` then
// `false` could land swapped and leave Chrome muted. It only queues the word.
#[tauri::command]
pub fn dictation_mute_set(muted: bool) {
    #[cfg(windows)]
    imp::send(imp::Msg::Want(muted));
    #[cfg(not(windows))]
    let _ = muted;
}

/// Starts the thread, which first unmutes what an earlier run left muted.
#[cfg(windows)]
pub fn spawn() {
    imp::spawn();
}

#[cfg(not(windows))]
pub fn spawn() {}

/// Gives the sound back before Arkadia quits mid-dictation.
#[cfg(windows)]
pub fn restore_on_exit() {
    imp::restore_on_exit();
}

#[cfg(not(windows))]
pub fn restore_on_exit() {}

#[cfg(windows)]
mod imp {
    use super::{format_pending, is_chrome_exe, names_chrome, parse_pending, pending_path};
    use crate::popup::log_line;
    use std::collections::{HashMap, HashSet};
    use std::sync::mpsc::{channel, Receiver, RecvTimeoutError, Sender};
    use std::sync::OnceLock;
    use std::time::{Duration, Instant};
    use windows::core::{Interface, PWSTR};
    use windows::Win32::Foundation::CloseHandle;
    use windows::Win32::Media::Audio::{
        eRender, IAudioSessionControl2, IAudioSessionManager2, IMMDeviceEnumerator,
        ISimpleAudioVolume, MMDeviceEnumerator, DEVICE_STATE_ACTIVE,
    };
    use windows::Win32::System::Com::{
        CoCreateInstance, CoInitializeEx, CoTaskMemFree, CLSCTX_ALL, COINIT_MULTITHREADED,
    };
    use windows::Win32::System::Threading::{
        OpenProcess, QueryFullProcessImageNameW, PROCESS_NAME_WIN32,
        PROCESS_QUERY_LIMITED_INFORMATION,
    };

    /// While muted, a Chrome sound that just started is muted this soon.
    const RESCAN: Duration = Duration::from_millis(500);
    /// The page renews its word every 20 s (`RENEW_MS`): silent this long, it
    /// is gone.
    const LEASE: Duration = Duration::from_secs(60);
    /// Sessions left muted are looked for this often, until Chrome shows up.
    const PENDING_EVERY: Duration = Duration::from_secs(30);
    /// Arkadia's exit waits this long at most for the sound to come back.
    const EXIT_WAIT: Duration = Duration::from_millis(500);

    pub enum Msg {
        Want(bool),
        Exit(Sender<()>),
    }

    static TX: OnceLock<Sender<Msg>> = OnceLock::new();

    pub fn spawn() {
        let (tx, rx) = channel();
        if TX.set(tx).is_err() {
            return;
        }
        let _ = std::thread::Builder::new()
            .name("dictation-mute".into())
            .spawn(move || run(rx));
    }

    pub fn send(msg: Msg) {
        if let Some(tx) = TX.get() {
            let _ = tx.send(msg);
        }
    }

    pub fn restore_on_exit() {
        let (ack, done) = channel();
        send(Msg::Exit(ack));
        let _ = done.recv_timeout(EXIT_WAIT);
    }

    /// One Chrome session of the mixer.
    struct Session {
        /// Unique to this session (it names Chrome's process).
        instance: String,
        /// Shared by Chrome's sessions on one output across its restarts:
        /// what the pending file keeps.
        id: String,
        volume: ISimpleAudioVolume,
    }

    impl Session {
        fn is_muted(&self) -> bool {
            // SAFETY: plain COM read on this thread's object.
            unsafe { self.volume.GetMute() }.is_ok_and(|m| m.as_bool())
        }

        fn set_muted(&self, muted: bool) -> bool {
            // SAFETY: plain COM call on this thread's object; no event context.
            unsafe { self.volume.SetMute(muted, std::ptr::null()) }.is_ok()
        }
    }

    fn take_string(text: PWSTR) -> String {
        // SAFETY: a string the mixer allocated with CoTaskMemAlloc, read then
        // freed once.
        unsafe {
            let owned = text.to_string().unwrap_or_default();
            CoTaskMemFree(Some(text.0 as *const _));
            owned
        }
    }

    fn exe_name(pid: u32) -> Option<String> {
        // SAFETY: the process handle is closed before returning.
        unsafe {
            let process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid).ok()?;
            let mut buf = [0u16; 512];
            let mut len = buf.len() as u32;
            let read = QueryFullProcessImageNameW(
                process,
                PROCESS_NAME_WIN32,
                PWSTR(buf.as_mut_ptr()),
                &mut len,
            );
            let _ = CloseHandle(process);
            read.ok()?;
            let path = String::from_utf16_lossy(&buf[..len as usize]);
            path.rsplit(['\\', '/']).next().map(str::to_owned)
        }
    }

    /// Chrome's sessions on every active output.
    fn chrome_sessions(devices: &IMMDeviceEnumerator) -> Vec<Session> {
        let mut found = Vec::new();
        // SAFETY: plain COM reads on this thread's objects.
        unsafe {
            let Ok(outputs) = devices.EnumAudioEndpoints(eRender, DEVICE_STATE_ACTIVE) else {
                return found;
            };
            for i in 0..outputs.GetCount().unwrap_or(0) {
                let Ok(device) = outputs.Item(i) else {
                    continue;
                };
                let Ok(manager) = device.Activate::<IAudioSessionManager2>(CLSCTX_ALL, None) else {
                    continue;
                };
                let Ok(list) = manager.GetSessionEnumerator() else {
                    continue;
                };
                for j in 0..list.GetCount().unwrap_or(0) {
                    let Ok(control) = list
                        .GetSession(j)
                        .and_then(|c| c.cast::<IAudioSessionControl2>())
                    else {
                        continue;
                    };
                    let (Ok(id), Ok(instance)) = (
                        control.GetSessionIdentifier().map(take_string),
                        control.GetSessionInstanceIdentifier().map(take_string),
                    ) else {
                        continue;
                    };
                    // Pid 0: the system sounds. A process that can't be read
                    // (a session of several): its identifier tells.
                    let chrome = control
                        .GetProcessId()
                        .ok()
                        .filter(|&pid| pid != 0)
                        .and_then(exe_name)
                        .map_or_else(|| names_chrome(&id), |exe| is_chrome_exe(&exe));
                    if !chrome {
                        continue;
                    }
                    let Ok(volume) = control.cast::<ISimpleAudioVolume>() else {
                        continue;
                    };
                    found.push(Session {
                        instance,
                        id,
                        volume,
                    });
                }
            }
        }
        found
    }

    struct Mixer {
        devices: IMMDeviceEnumerator,
        /// The sessions this run muted, by instance.
        muted: HashMap<String, Session>,
        /// Sessions left muted (a dead run, Chrome closed mid-dictation):
        /// unmuted once seen again.
        pending: HashSet<String>,
    }

    impl Mixer {
        /// Writes down the sessions muted or left muted, `also` included;
        /// the file goes once there are none.
        fn write_down(&self, also: &[&Session]) {
            let path = pending_path();
            let ids: Vec<&String> = self
                .muted
                .values()
                .chain(also.iter().copied())
                .map(|s| &s.id)
                .chain(self.pending.iter())
                .collect();
            let result = if ids.is_empty() {
                match std::fs::remove_file(&path) {
                    Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
                    other => other,
                }
            } else {
                crate::durable_file::write_whole(&path, format_pending(ids))
            };
            if let Err(e) = result {
                log_line(&format!("[mute] pending file: {e}"));
            }
        }

        /// Mutes Chrome's sessions not muted yet.
        fn mute(&mut self) {
            let fresh: Vec<Session> = chrome_sessions(&self.devices)
                .into_iter()
                .filter(|s| !self.muted.contains_key(&s.instance) && !s.is_muted())
                .collect();
            if fresh.is_empty() {
                return;
            }
            // Down on disk first: a death right after still finds its way back.
            self.write_down(&fresh.iter().collect::<Vec<_>>());
            for session in fresh {
                if session.set_muted(true) {
                    self.muted.insert(session.instance.clone(), session);
                }
            }
            log_line(&format!("[mute] chrome muted ({})", self.muted.len()));
        }

        /// Unmutes what this run muted; a session gone meanwhile stays
        /// pending.
        fn unmute(&mut self) {
            if self.muted.is_empty() {
                return;
            }
            for (_, session) in self.muted.drain() {
                if !session.set_muted(false) {
                    self.pending.insert(session.id);
                }
            }
            self.write_down(&[]);
            log_line("[mute] chrome unmuted");
        }

        /// Unmutes the pending sessions Chrome shows again. Never while this
        /// run mutes: those would be its own.
        fn recover(&mut self) {
            if self.pending.is_empty() || !self.muted.is_empty() {
                return;
            }
            let mut seen = HashSet::new();
            for session in chrome_sessions(&self.devices) {
                if !self.pending.contains(&session.id) {
                    continue;
                }
                if session.is_muted() && !session.set_muted(false) {
                    continue;
                }
                seen.insert(session.id);
            }
            if seen.is_empty() {
                return;
            }
            self.pending.retain(|id| !seen.contains(id));
            self.write_down(&[]);
            log_line("[mute] chrome left muted earlier: unmuted");
        }
    }

    fn run(rx: Receiver<Msg>) {
        // SAFETY: this thread's own COM apartment, never left.
        let devices: IMMDeviceEnumerator = unsafe {
            let _ = CoInitializeEx(None, COINIT_MULTITHREADED);
            match CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL) {
                Ok(devices) => devices,
                Err(e) => {
                    log_line(&format!("[mute] no audio devices: {e}"));
                    return;
                }
            }
        };
        let pending = crate::durable_file::read_whole(&pending_path())
            .ok()
            .flatten()
            .map(|text| parse_pending(&text))
            .unwrap_or_default();
        let mut mixer = Mixer {
            devices,
            muted: HashMap::new(),
            pending,
        };
        mixer.recover();
        let mut want_until: Option<Instant> = None;
        loop {
            let wait = if want_until.is_some() {
                Some(RESCAN)
            } else if !mixer.pending.is_empty() {
                Some(PENDING_EVERY)
            } else {
                None
            };
            let msg = match wait {
                Some(wait) => rx.recv_timeout(wait),
                None => rx.recv().map_err(|_| RecvTimeoutError::Disconnected),
            };
            match msg {
                Ok(Msg::Want(true)) => want_until = Some(Instant::now() + LEASE),
                Ok(Msg::Want(false)) => want_until = None,
                Ok(Msg::Exit(ack)) => {
                    mixer.unmute();
                    let _ = ack.send(());
                    return;
                }
                Err(RecvTimeoutError::Timeout) => {}
                Err(RecvTimeoutError::Disconnected) => return,
            }
            if want_until.is_some_and(|until| Instant::now() >= until) {
                log_line("[mute] no word from the page: sound back");
                want_until = None;
            }
            if want_until.is_some() {
                mixer.mute();
            } else {
                mixer.unmute();
                mixer.recover();
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn knows_chrome_by_its_exe_or_its_session() {
        assert!(is_chrome_exe("chrome.exe"));
        assert!(is_chrome_exe("Chrome.EXE"));
        assert!(!is_chrome_exe("msedgewebview2.exe"));
        assert!(names_chrome(
            "{0.0.0.00000000}.{5a1b}|\\Device\\HarddiskVolume3\\Program Files\\Google\\Chrome\\Application\\chrome.exe%b{00000000-0000-0000-0000-000000000000}"
        ));
        assert!(!names_chrome(
            "{0.0.0.00000000}.{5a1b}|\\Device\\HarddiskVolume3\\Program Files\\Arkadia\\arkadia.exe%b{00000000-0000-0000-0000-000000000000}"
        ));
    }

    #[test]
    fn pending_sessions_round_trip_once_each() {
        let a = "{0.0.0.00000000}.{1}|chrome.exe%b{0}".to_string();
        let b = "{0.0.0.00000000}.{2}|chrome.exe%b{0}".to_string();
        let text = format_pending([&b, &a, &b]);
        assert_eq!(text.lines().count(), 2);
        assert_eq!(parse_pending(&text), HashSet::from([a, b]));
        assert!(parse_pending("\n  \n").is_empty());
    }
}
