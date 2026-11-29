//! Keeps the default microphone awake while Arkadia is in front, so a
//! dictation hears its first words. A Bluetooth microphone (Alexis's DJI Mic
//! Mini, Hands-Free) sends its first sound 0.7 to 1.2 s after a capture
//! opens, and Claude Code opens one per dictation: the words said meanwhile
//! were lost. With another capture already open, its sound comes about 20 ms
//! after the start (measured 29/11/2026, Claude Code v2.1.332).
//!
//! This capture records nothing: its packets are dropped as they come, never
//! kept nor sent. It is open while an Arkadia window is in front (the side
//! `pip_follow` reads) and closes `RELEASE_AFTER` once another app took the
//! foreground. Windows shows its microphone icon meanwhile.
//!
//! - Nobody at the PC for `IDLE_RELEASE`: it closes too, so it never keeps
//!   the PC from sleeping nor the microphone's battery going all night.
//! - A microphone of the default output's own device (a Bluetooth headset):
//!   never held, its earphones would stay in call quality (mono, muffled)
//!   the whole time. Such a microphone wakes per dictation, as before.

use std::time::{Duration, Instant};

/// A quick look at another app keeps the microphone awake.
const RELEASE_AFTER: Duration = Duration::from_secs(60);
/// No key nor mouse for this long: nobody is there to dictate.
const IDLE_RELEASE: Duration = Duration::from_secs(5 * 60);

/// Whether Arkadia is in front, as far as the microphone goes.
#[derive(Clone, Copy, Debug, Default)]
struct Presence {
    in_front: bool,
    /// When another app took the foreground, while away.
    left_at: Option<Instant>,
}

impl Presence {
    /// `side`: Some(true) an Arkadia window in front, Some(false) another
    /// app, None neither (a notification, the Twitch PiP): the last side
    /// stays.
    fn see(&mut self, side: Option<bool>, now: Instant) {
        match side {
            Some(true) => {
                self.in_front = true;
                self.left_at = None;
            }
            Some(false) if self.in_front => {
                self.in_front = false;
                self.left_at = Some(now);
            }
            _ => {}
        }
    }

    /// `idle`: how long since the last key or mouse input.
    fn wants_mic(&self, now: Instant, idle: Duration) -> bool {
        let near = self.in_front
            || self
                .left_at
                .is_some_and(|at| now.duration_since(at) < RELEASE_AFTER);
        near && idle < IDLE_RELEASE
    }
}

#[cfg(windows)]
pub fn spawn() {
    let _ = std::thread::Builder::new()
        .name("mic-wake".into())
        .spawn(imp::run);
}

#[cfg(not(windows))]
pub fn spawn() {}

#[cfg(windows)]
mod imp {
    use super::Presence;
    use crate::popup::log_line;
    use std::time::{Duration, Instant};
    use windows::core::{Interface, GUID, PWSTR};
    use windows::Win32::Foundation::{E_FAIL, PROPERTYKEY};
    use windows::Win32::Media::Audio::{
        eCapture, eConsole, eRender, IAudioCaptureClient, IAudioClient, IAudioSessionControl,
        IAudioSessionControl2, IMMDevice, IMMDeviceEnumerator, MMDeviceEnumerator,
        AUDCLNT_SHAREMODE_SHARED,
    };
    use windows::Win32::System::Com::StructuredStorage::PropVariantClear;
    use windows::Win32::System::Com::{
        CoCreateInstance, CoInitializeEx, CoTaskMemFree, CLSCTX_ALL, COINIT_MULTITHREADED,
        STGM_READ,
    };
    use windows::Win32::System::SystemInformation::GetTickCount;
    use windows::Win32::System::Variant::VT_CLSID;
    use windows::Win32::UI::Input::KeyboardAndMouse::{GetLastInputInfo, LASTINPUTINFO};

    /// Packets are dropped this often: well inside the buffer.
    const TICK: Duration = Duration::from_millis(100);
    /// The foreground is read this often.
    const FRONT_EVERY: Duration = Duration::from_millis(250);
    /// The default devices are compared this often: the capture follows them.
    const DEVICE_EVERY: Duration = Duration::from_secs(2);
    /// After a refused opening (no microphone, access off in Windows, a
    /// headset's own microphone) or a lost microphone.
    const RETRY_AFTER: Duration = Duration::from_secs(10);
    /// The capture's buffer, in 100 ns units (500 ms).
    const BUFFER_HNS: i64 = 5_000_000;
    /// The physical device an endpoint belongs to (`PKEY_Device_ContainerId`):
    /// a Bluetooth headset's microphone and earphones share one.
    const CONTAINER_ID: PROPERTYKEY = PROPERTYKEY {
        fmtid: GUID::from_u128(0x8c7ed206_3f8a_4827_b3ab_ae9e1faefc6c),
        pid: 2,
    };

    /// The open capture on the default microphone.
    struct Held {
        client: IAudioClient,
        capture: IAudioCaptureClient,
        device: IMMDevice,
        device_id: String,
    }

    impl Held {
        fn open(devices: &IMMDeviceEnumerator) -> windows::core::Result<Held> {
            // SAFETY: COM calls on this thread's own objects; the mix format
            // is freed once Initialize copied it.
            unsafe {
                let device = devices.GetDefaultAudioEndpoint(eCapture, eConsole)?;
                if shares_output(devices, &device) {
                    return Err(windows::core::Error::new(
                        E_FAIL,
                        "the default microphone belongs to the output device",
                    ));
                }
                let device_id = take_string(device.GetId()?);
                let client: IAudioClient = device.Activate(CLSCTX_ALL, None)?;
                let format = client.GetMixFormat()?;
                let init =
                    client.Initialize(AUDCLNT_SHAREMODE_SHARED, 0, BUFFER_HNS, 0, format, None);
                CoTaskMemFree(Some(format as *const _));
                init?;
                // An open microphone may count as a call, and Windows then
                // turns the other sounds down (by 80 % unless set otherwise):
                // opted out before the start.
                if let Ok(session) = client.GetService::<IAudioSessionControl>() {
                    if let Ok(session) = session.cast::<IAudioSessionControl2>() {
                        let _ = session.SetDuckingPreference(true);
                    }
                }
                let capture: IAudioCaptureClient = client.GetService()?;
                client.Start()?;
                Ok(Held {
                    client,
                    capture,
                    device,
                    device_id,
                })
            }
        }

        /// Drops what came in. An error: the microphone went (unplugged,
        /// disconnected).
        fn drain(&self) -> windows::core::Result<()> {
            // SAFETY: each buffer taken is released at once, unread.
            unsafe {
                while self.capture.GetNextPacketSize()? > 0 {
                    let mut data = std::ptr::null_mut();
                    let mut frames = 0u32;
                    let mut flags = 0u32;
                    self.capture
                        .GetBuffer(&mut data, &mut frames, &mut flags, None, None)?;
                    self.capture.ReleaseBuffer(frames)?;
                }
                Ok(())
            }
        }

        /// Still the default microphone, and still not the output's device.
        fn still_right(&self, devices: &IMMDeviceEnumerator) -> bool {
            default_id(devices).as_deref() == Some(self.device_id.as_str())
                && !shares_output(devices, &self.device)
        }
    }

    impl Drop for Held {
        fn drop(&mut self) {
            // SAFETY: stops this thread's own capture before its release.
            unsafe {
                let _ = self.client.Stop();
            }
        }
    }

    fn take_string(text: PWSTR) -> String {
        // SAFETY: a string the device allocated with CoTaskMemAlloc, read
        // then freed once.
        unsafe {
            let owned = text.to_string().unwrap_or_default();
            CoTaskMemFree(Some(text.0 as *const _));
            owned
        }
    }

    fn default_id(devices: &IMMDeviceEnumerator) -> Option<String> {
        // SAFETY: plain COM reads.
        unsafe {
            let device = devices.GetDefaultAudioEndpoint(eCapture, eConsole).ok()?;
            Some(take_string(device.GetId().ok()?))
        }
    }

    fn container_of(device: &IMMDevice) -> Option<GUID> {
        // SAFETY: reads one property; the value is cleared once read.
        unsafe {
            let store = device.OpenPropertyStore(STGM_READ).ok()?;
            let mut value = store.GetValue(&CONTAINER_ID).ok()?;
            let inner = &value.Anonymous.Anonymous;
            let id = (inner.vt == VT_CLSID && !inner.Anonymous.puuid.is_null())
                .then(|| *inner.Anonymous.puuid);
            let _ = PropVariantClear(&mut value);
            id
        }
    }

    /// The microphone and the default output are one device (a headset).
    fn shares_output(devices: &IMMDeviceEnumerator, mic: &IMMDevice) -> bool {
        let Some(mic_box) = container_of(mic) else {
            return false;
        };
        // SAFETY: plain COM read.
        let output = unsafe { devices.GetDefaultAudioEndpoint(eRender, eConsole) };
        output.ok().and_then(|o| container_of(&o)) == Some(mic_box)
    }

    /// Since the last key or mouse input, anywhere on the PC.
    fn idle_for() -> Duration {
        let mut info = LASTINPUTINFO {
            cbSize: std::mem::size_of::<LASTINPUTINFO>() as u32,
            dwTime: 0,
        };
        // SAFETY: fills a struct this function owns.
        if !unsafe { GetLastInputInfo(&mut info) }.as_bool() {
            return Duration::ZERO;
        }
        // SAFETY: plain read of the tick count.
        let now = unsafe { GetTickCount() };
        Duration::from_millis(u64::from(now.wrapping_sub(info.dwTime)))
    }

    pub fn run() {
        // SAFETY: this thread's own COM apartment, never left.
        let devices: IMMDeviceEnumerator = unsafe {
            let _ = CoInitializeEx(None, COINIT_MULTITHREADED);
            match CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL) {
                Ok(devices) => devices,
                Err(e) => {
                    log_line(&format!("[mic] no audio devices: {e}"));
                    return;
                }
            }
        };
        let mut presence = Presence::default();
        let mut held: Option<Held> = None;
        let start = Instant::now();
        let mut front_at = start - FRONT_EVERY;
        let mut device_at = start;
        let mut retry_at: Option<Instant> = None;
        let mut last_refusal: Option<String> = None;
        loop {
            // Packets to drop only while held.
            std::thread::sleep(if held.is_some() { TICK } else { FRONT_EVERY });
            let now = Instant::now();
            if let Some(Err(e)) = held.as_ref().map(Held::drain) {
                log_line(&format!("[mic] lost: {e}"));
                held = None;
                // A link that drops as soon as it opens: no reopening loop.
                retry_at = Some(now + RETRY_AFTER);
            }
            if now.duration_since(front_at) < FRONT_EVERY {
                continue;
            }
            front_at = now;
            presence.see(crate::pip_follow::front_side(), now);
            if !presence.wants_mic(now, idle_for()) {
                if held.take().is_some() {
                    log_line("[mic] released");
                }
                continue;
            }
            if held.is_some() && now.duration_since(device_at) >= DEVICE_EVERY {
                device_at = now;
                if !held.as_ref().is_some_and(|h| h.still_right(&devices)) {
                    log_line("[mic] default devices changed");
                    held = None;
                }
            }
            if held.is_none() && retry_at.is_none_or(|at| now >= at) {
                match Held::open(&devices) {
                    Ok(h) => {
                        log_line("[mic] awake");
                        held = Some(h);
                        device_at = now;
                        retry_at = None;
                        last_refusal = None;
                    }
                    Err(e) => {
                        let refusal = e.message();
                        if last_refusal.as_deref() != Some(refusal.as_str()) {
                            log_line(&format!("[mic] not held: {refusal}"));
                        }
                        last_refusal = Some(refusal);
                        retry_at = Some(now + RETRY_AFTER);
                    }
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Someone at the PC.
    const ACTIVE: Duration = Duration::ZERO;

    #[test]
    fn asleep_until_arkadia_comes_in_front() {
        let now = Instant::now();
        let mut p = Presence::default();
        assert!(!p.wants_mic(now, ACTIVE));
        p.see(Some(false), now);
        assert!(!p.wants_mic(now, ACTIVE));
        p.see(Some(true), now);
        assert!(p.wants_mic(now, ACTIVE));
    }

    #[test]
    fn another_app_releases_it_after_the_delay() {
        let t0 = Instant::now();
        let mut p = Presence::default();
        p.see(Some(true), t0);
        p.see(Some(false), t0);
        // Seen again while away: the delay runs from the first time.
        p.see(Some(false), t0 + Duration::from_secs(30));
        assert!(p.wants_mic(t0 + RELEASE_AFTER - Duration::from_millis(1), ACTIVE));
        assert!(!p.wants_mic(t0 + RELEASE_AFTER, ACTIVE));
    }

    #[test]
    fn coming_back_in_time_keeps_it() {
        let t0 = Instant::now();
        let mut p = Presence::default();
        p.see(Some(true), t0);
        p.see(Some(false), t0);
        p.see(Some(true), t0 + Duration::from_secs(10));
        assert!(p.wants_mic(t0 + RELEASE_AFTER * 5, ACTIVE));
    }

    #[test]
    fn a_notification_or_the_pip_changes_nothing() {
        let t0 = Instant::now();
        let mut p = Presence::default();
        p.see(Some(true), t0);
        p.see(None, t0);
        assert!(p.wants_mic(t0 + RELEASE_AFTER * 5, ACTIVE));
        p.see(Some(false), t0);
        p.see(None, t0 + Duration::from_secs(30));
        assert!(!p.wants_mic(t0 + RELEASE_AFTER, ACTIVE));
    }

    #[test]
    fn nobody_at_the_pc_releases_it_even_in_front() {
        let now = Instant::now();
        let mut p = Presence::default();
        p.see(Some(true), now);
        assert!(p.wants_mic(now, IDLE_RELEASE - Duration::from_secs(1)));
        assert!(!p.wants_mic(now, IDLE_RELEASE));
        // Back at the PC: awake again.
        assert!(p.wants_mic(now, ACTIVE));
    }
}
