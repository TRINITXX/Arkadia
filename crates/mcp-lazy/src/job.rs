//! A server left behind by a stand-in the client killed would keep its memory
//! (and Playwright's server, its browser): whatever the stand-in starts dies
//! with it, however it ends ([`spawn`]).

use std::process::Command;

/// Windows never ends a process's children with it: the stand-in joins a job
/// that dies with its last handle, its own, so whatever it starts from then
/// on goes when it goes.
#[cfg(windows)]
fn bind(_cmd: &mut Command) {
    use windows_sys::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
        SetInformationJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
        JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    };
    use windows_sys::Win32::System::Threading::GetCurrentProcess;

    // SAFETY: plain Win32 calls on a handle this function creates and never
    // closes (the process's end closes it, which is what ends the job).
    unsafe {
        let job = CreateJobObjectW(std::ptr::null(), std::ptr::null());
        if job.is_null() {
            return;
        }
        let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
        info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        let set = SetInformationJobObject(
            job,
            JobObjectExtendedLimitInformation,
            std::ptr::from_ref(&info).cast(),
            std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
        );
        if set != 0 {
            AssignProcessToJobObject(job, GetCurrentProcess());
        }
    }
}

/// Unix has no job either: `cmd` joins the process group of a keeper, a
/// shell that waits on a pipe only this process holds. However the stand-in
/// ends, the pipe closes and the keeper ends the group: TERM first (Playwright
/// then closes the browser it started in a session of its own), KILL 2 s
/// later. No keeper: `cmd` stays in this process's group, as before.
#[cfg(unix)]
fn bind(cmd: &mut Command) {
    use std::os::unix::process::CommandExt;
    use std::sync::OnceLock;

    static KEEPER: OnceLock<Option<u32>> = OnceLock::new();
    let keeper = KEEPER.get_or_init(|| match keeper::start() {
        Ok((child, pipe)) => {
            // Held open until this process ends: its end is the signal.
            std::mem::forget(pipe);
            Some(child.id())
        }
        Err(e) => {
            eprintln!("mcp-lazy: no keeper, the server may outlive this stand-in: {e}");
            None
        }
    });
    if let Some(pid) = keeper {
        cmd.process_group(*pid as i32);
    }
}

#[cfg(not(any(windows, unix)))]
fn bind(_cmd: &mut Command) {}

/// Starts `cmd`, in the keeper's group when it can: a keeper gone before
/// (`EPERM`, its group no longer exists) leaves `cmd` alone in its own.
#[cfg(unix)]
pub fn spawn(cmd: &mut Command) -> std::io::Result<std::process::Child> {
    use std::os::unix::process::CommandExt;
    bind(cmd);
    match cmd.spawn() {
        Err(e) if e.kind() == std::io::ErrorKind::PermissionDenied => cmd.process_group(0).spawn(),
        other => other,
    }
}

#[cfg(not(unix))]
pub fn spawn(cmd: &mut Command) -> std::io::Result<std::process::Child> {
    bind(cmd);
    cmd.spawn()
}

#[cfg(unix)]
mod keeper {
    use std::os::unix::process::CommandExt;
    use std::process::{Child, ChildStdin, Command, Stdio};

    /// The keeper ignores the signals a terminal or a client sends its
    /// stand-in, waits for its input to end, then ends its group.
    const SCRIPT: &str = "trap '' HUP INT TERM; read _; kill -TERM 0; sleep 2; kill -KILL 0";

    /// A keeper leading a group of its own, and the pipe whose end starts it.
    pub fn start() -> std::io::Result<(Child, ChildStdin)> {
        let mut child = Command::new("/bin/sh")
            .args(["-c", SCRIPT])
            .process_group(0)
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()?;
        let pipe = child
            .stdin
            .take()
            .ok_or_else(|| std::io::Error::other("no keeper pipe"))?;
        Ok((child, pipe))
    }

    #[cfg(test)]
    mod tests {
        use super::*;
        use std::time::{Duration, Instant};

        /// The pipe closing ends what joined the keeper's group.
        #[test]
        fn a_closed_pipe_ends_the_group() {
            let (mut keeper, pipe) = start().unwrap();
            let mut server = Command::new("sleep")
                .arg("30")
                .process_group(keeper.id() as i32)
                .spawn()
                .unwrap();
            drop(pipe);
            let until = Instant::now() + Duration::from_secs(4);
            let ended = loop {
                if server.try_wait().unwrap().is_some() {
                    break true;
                }
                if Instant::now() > until {
                    break false;
                }
                std::thread::sleep(Duration::from_millis(50));
            };
            if !ended {
                let _ = server.kill();
            }
            let _ = server.wait();
            let _ = keeper.wait();
            assert!(ended, "the server outlived its keeper's pipe");
        }
    }
}
