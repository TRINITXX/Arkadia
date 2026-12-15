//! The Mac's iOS simulators as serve-sim serves them on `localhost:3200`,
//! through the tunnel `~/.claude/hooks/simulator-panel.mjs` keeps up. The
//! last iPhone tab of the panel closed, nobody watches them: every simulator
//! serve-sim lists as booted shuts down (serve-sim's own
//! `/grid/api/shutdown`), all asked at once. serve-sim, started with
//! `--exit-on-simulator-shutdown <its device>`, watches that one only and
//! exits a few seconds after it is off: a request sent one after the other
//! could find it gone, and `/api` names the device of its first state file,
//! not surely the one it watches. The next Claude command on the simulator
//! starts serve-sim again (the hook), its device included, and the device
//! the command names.

use std::time::Duration;

use serde_json::Value;

/// serve-sim's origin, as the panel shows it (`artifact_view.rs`).
const SERVE_SIM: &str = "http://localhost:3200";

/// `xcrun simctl shutdown` takes up to 30 s behind serve-sim's answer.
const SHUTDOWN_TIMEOUT: Duration = Duration::from_secs(40);

/// A simulator's UDID: 8-4-4-4-12 hexadecimal digits, nothing else.
pub(crate) fn is_udid(udid: &str) -> bool {
    let groups: Vec<&str> = udid.split('-').collect();
    let shape = [8, 4, 4, 4, 12];
    groups.len() == shape.len()
        && groups
            .iter()
            .zip(shape)
            .all(|(g, n)| g.len() == n && g.chars().all(|c| c.is_ascii_hexdigit()))
}

/// The device serve-sim shows, from its `/api` answer: a simulator's UDID,
/// else nothing, never any other text.
fn served_device(api: &Value) -> Option<&str> {
    api.get("device")?.as_str().filter(|udid| is_udid(udid))
}

/// What to shut down: every simulator serve-sim's `/grid/api` lists as
/// booted or still booting (the hook may have just started it), and the one
/// it serves (`/api`) even when the grid says nothing. Each one once,
/// whatever the case of its UDID, the served one last.
fn shutdown_targets(grid: Option<&Value>, served: Option<&str>) -> Vec<String> {
    let served = served.map(str::to_ascii_uppercase);
    let mut order: Vec<String> = Vec::new();
    let listed = grid
        .and_then(|g| g.get("devices")?.as_array())
        .into_iter()
        .flatten()
        .filter(|d| {
            matches!(
                d.get("state").and_then(Value::as_str),
                Some("Booted" | "Booting")
            )
        })
        .filter_map(|d| d.get("device")?.as_str())
        .filter(|udid| is_udid(udid))
        .map(str::to_ascii_uppercase);
    for udid in listed {
        if Some(&udid) != served.as_ref() && !order.contains(&udid) {
            order.push(udid);
        }
    }
    order.extend(served);
    order
}

/// Shuts down every simulator serve-sim has booted, all at once: each
/// request starts its `simctl shutdown` on arrival, before serve-sim exits.
/// Nothing listening (no tunnel, serve-sim already gone) is no error: there
/// is nothing left to stop. One refusal does not keep the others on.
#[tauri::command]
pub async fn simulator_shutdown() -> Result<(), String> {
    let client = reqwest::Client::builder()
        .timeout(SHUTDOWN_TIMEOUT)
        .no_proxy()
        .build()
        .map_err(|e| e.to_string())?;
    let read = |path: &str| {
        let request = client
            .get(format!("{SERVE_SIM}{path}"))
            .timeout(Duration::from_secs(3));
        async move { request.send().await.ok()?.json::<Value>().await.ok() }
    };
    let api = read("/api").await;
    let grid = read("/grid/api").await;
    let targets = shutdown_targets(grid.as_ref(), api.as_ref().and_then(served_device));
    let shutdowns = targets.into_iter().map(|udid| {
        let request = client
            .post(format!("{SERVE_SIM}/grid/api/shutdown"))
            .json(&serde_json::json!({ "udid": udid }));
        async move {
            match request.send().await {
                Ok(answer) if answer.status().is_success() => None,
                Ok(answer) => Some(format!("serve-sim refused {udid}: {}", answer.status())),
                Err(e) => Some(e.to_string()),
            }
        }
    });
    let failures = futures_util::future::join_all(shutdowns).await;
    failures.into_iter().flatten().next().map_or(Ok(()), Err)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn only_a_simulator_udid_is_sent_back() {
        let udid = "CC3B0AA0-BA77-45C3-A4F8-208836CF0216";
        assert_eq!(served_device(&json!({ "device": udid })), Some(udid));
        assert_eq!(
            served_device(&json!({ "device": "iPhone 17 Pro Max" })),
            None
        );
        assert_eq!(
            served_device(&json!({ "device": "CC3B0AA0-BA77-45C3-A4F8" })),
            None
        );
        assert_eq!(
            served_device(&json!({ "device": "CC3B0AA0-BA77-45C3-A4F8-208836CF021Z" })),
            None
        );
        assert_eq!(served_device(&json!({ "device": 3 })), None);
        assert_eq!(served_device(&json!({})), None);
    }

    #[test]
    fn every_booted_simulator_shuts_down() {
        let served = "CC3B0AA0-BA77-45C3-A4F8-208836CF0216";
        let duo = "79BD3AD2-9911-4935-B7F0-61DCD4D1C1DF";
        let ipad = "C2DDE787-C23E-432A-9FB0-F52119B02E68";
        let grid = json!({ "devices": [
            { "device": served, "state": "Booted" },
            { "device": duo, "state": "Booted" },
            { "device": ipad, "state": "Shutdown" },
            { "device": duo.to_lowercase(), "state": "Booted" },
            { "device": "2B7E39CD-BCEF-4771-A524-3813C5E5E3DB", "state": "Booting" },
            { "device": "not-a-udid; rm -rf /", "state": "Booted" },
            { "device": 7, "state": "Booted" },
        ]});
        let booting = "2B7E39CD-BCEF-4771-A524-3813C5E5E3DB";
        assert_eq!(
            shutdown_targets(Some(&grid), Some(&served.to_lowercase())),
            vec![duo, booting, served]
        );
        // No grid (an older serve-sim): the served device still goes.
        assert_eq!(shutdown_targets(None, Some(served)), vec![served]);
        assert_eq!(
            shutdown_targets(Some(&grid), None),
            vec![served, duo, booting]
        );
        assert!(shutdown_targets(Some(&json!({ "devices": "x" })), None).is_empty());
    }
}
