//! The Mac's iOS simulator as serve-sim serves it on `localhost:3200`, through
//! the tunnel `~/.claude/hooks/simulator-panel.mjs` keeps up. The last iPhone
//! tab of the panel closed, nobody watches it: the device serve-sim shows
//! shuts down (serve-sim's own `/grid/api/shutdown`), and serve-sim, started
//! with `--exit-on-simulator-shutdown`, exits with it. The next Claude command
//! on the simulator starts both again (the hook), the device included.

use std::time::Duration;

use serde_json::Value;

/// serve-sim's origin, as the panel shows it (`artifact_view.rs`).
const SERVE_SIM: &str = "http://localhost:3200";

/// `xcrun simctl shutdown` takes up to 30 s behind serve-sim's answer.
const SHUTDOWN_TIMEOUT: Duration = Duration::from_secs(40);

/// The device serve-sim shows, from its `/api` answer: a simulator's UDID
/// (8-4-4-4-12 hexadecimal digits), else nothing, never any other text.
fn served_device(api: &Value) -> Option<&str> {
    let udid = api.get("device")?.as_str()?;
    let groups: Vec<&str> = udid.split('-').collect();
    let shape = [8, 4, 4, 4, 12];
    let valid = groups.len() == shape.len()
        && groups
            .iter()
            .zip(shape)
            .all(|(g, n)| g.len() == n && g.chars().all(|c| c.is_ascii_hexdigit()));
    valid.then_some(udid)
}

/// Shuts down the simulator serve-sim shows. Nothing listening (no tunnel,
/// serve-sim already gone) is no error: there is nothing left to stop.
#[tauri::command]
pub async fn simulator_shutdown() -> Result<(), String> {
    let client = reqwest::Client::builder()
        .timeout(SHUTDOWN_TIMEOUT)
        .no_proxy()
        .build()
        .map_err(|e| e.to_string())?;
    let Ok(answer) = client
        .get(format!("{SERVE_SIM}/api"))
        .timeout(Duration::from_secs(3))
        .send()
        .await
    else {
        return Ok(());
    };
    let api: Value = answer.json().await.map_err(|e| e.to_string())?;
    let udid = served_device(&api).ok_or("serve-sim names no simulator")?;
    let done = client
        .post(format!("{SERVE_SIM}/grid/api/shutdown"))
        .json(&serde_json::json!({ "udid": udid }))
        .send()
        .await
        .map_err(|e| e.to_string())?;
    if !done.status().is_success() {
        return Err(format!("serve-sim refused: {}", done.status()));
    }
    Ok(())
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
}
