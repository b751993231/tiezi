//! Realtime push via the self-hosted relay (third phase; replaces MQTT).
//!
//! The relay is a dumb WebSocket fan-out on the user's own server: it only
//! forwards sealed payloads between the user's devices and keeps nothing.
//! Protocol: notes/relay-protocol.md in the fork workspace. Payload formats
//! are unchanged from the MQTT era — clipboard frames still carry the JSON
//! message (or its `tze1:` sealed form), and WebDAV change hints still use
//! sync_notifications' SyncChangedNotice — only the transport and the
//! routing (an envelope `kind` instead of topics) are new.
use crate::database::DbState;
use crate::global_state::{LAST_APP_SET_HASH, LAST_APP_SET_TIMESTAMP};
use crate::infrastructure::repository::settings_repo::SettingsRepository;
use crate::services::sync_notifications::{self, NoticeReceiver};
use crate::{error, info};
use futures::{SinkExt, StreamExt};
use std::collections::hash_map::DefaultHasher;
use std::hash::{Hash, Hasher};
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, Manager};
use tauri_plugin_notification::NotificationExt;
use tokio::sync::mpsc;
use tokio::time::sleep;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::Message;

#[derive(Clone, Debug)]
struct RelayConfig {
    url: String,
    token: String,
}

// Global relay client state (same lifecycle shape as the old MQTT client).
static RELAY_RUNNING: AtomicBool = AtomicBool::new(false);
static RELAY_CONNECTED: AtomicBool = AtomicBool::new(false);
static RELAY_RECONNECT_ATTEMPTS: AtomicU32 = AtomicU32::new(0);
/// A connection that lasted this long resets the reconnect backoff.
const STABLE_CONNECTION: Duration = Duration::from_secs(60);
static RELAY_TASK_ACTIVE: AtomicBool = AtomicBool::new(false);
static RELAY_GENERATION: AtomicU64 = AtomicU64::new(0);
/// Fingerprint of the relay config the client loop last used (0 = none or
/// not yet read). Lets the watchdog notice when the address/token changed
/// while the loop was asleep in its reconnect backoff.
static RELAY_KNOWN_CONFIG_FP: AtomicU64 = AtomicU64::new(0);
static RELAY_WATCHDOG_ACTIVE: AtomicBool = AtomicBool::new(false);

/// Most recent relay disconnect, kept so the settings page can show *why*
/// the status dot is red instead of leaving the user to guess.
#[derive(Clone, Debug, serde::Serialize)]
pub struct RelayLastError {
    pub reason: String,
    pub at_unix: i64,
}

static RELAY_LAST_ERROR: Mutex<Option<RelayLastError>> = Mutex::new(None);

pub fn get_relay_last_error() -> Option<RelayLastError> {
    RELAY_LAST_ERROR.lock().ok().and_then(|g| g.clone())
}

fn set_relay_last_error(reason: &str) {
    if let Ok(mut guard) = RELAY_LAST_ERROR.lock() {
        *guard = Some(RelayLastError {
            reason: reason.to_string(),
            at_unix: chrono::Utc::now().timestamp(),
        });
    }
}

fn clear_relay_last_error() {
    if let Ok(mut guard) = RELAY_LAST_ERROR.lock() {
        *guard = None;
    }
}

struct RelaySender {
    tx: mpsc::Sender<String>,
    generation: u64,
}

fn relay_sender() -> &'static Mutex<Option<RelaySender>> {
    static SENDER: OnceLock<Mutex<Option<RelaySender>>> = OnceLock::new();
    SENDER.get_or_init(|| Mutex::new(None))
}

fn restart_signal() -> &'static tokio::sync::Notify {
    static SIGNAL: OnceLock<tokio::sync::Notify> = OnceLock::new();
    SIGNAL.get_or_init(tokio::sync::Notify::new)
}

fn clear_relay_sender() {
    if let Ok(mut sender) = relay_sender().lock() {
        *sender = None;
    }
}

fn reconnect_delay(attempt: u32) -> Duration {
    // Clamp before exponentiation so a long offline period cannot overflow.
    Duration::from_secs((5u64 << attempt.saturating_sub(1).min(4)).min(60))
}

/// Hash of the relay address + token (never logged). Only used to notice
/// that the settings changed; the token itself is never compared or stored.
fn relay_config_fingerprint(cfg: &RelayConfig) -> u64 {
    let mut hasher = DefaultHasher::new();
    cfg.url.hash(&mut hasher);
    cfg.token.hash(&mut hasher);
    hasher.finish()
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum RelayWatchdogAction {
    None,
    /// The client task is gone (it can only exit by panicking) while the
    /// relay is configured: spawn it again.
    Respawn,
    /// The client task is alive but disconnected, and the settings changed
    /// underneath it: wake it out of its backoff so it reconnects with the
    /// new address/token instead of waiting for a manual toggle.
    Restart,
}

/// Pure decision for the watchdog tick, kept separate so it can be tested
/// without an app handle.
fn relay_watchdog_action(
    config_present: bool,
    connected: bool,
    task_active: bool,
    current_fp: u64,
    known_fp: u64,
) -> RelayWatchdogAction {
    if !config_present {
        return RelayWatchdogAction::None;
    }
    if !task_active {
        return RelayWatchdogAction::Respawn;
    }
    if !connected && current_fp != known_fp {
        return RelayWatchdogAction::Restart;
    }
    RelayWatchdogAction::None
}

async fn wait_or_restart(delay: Duration, generation: u64) {
    if RELAY_GENERATION.load(Ordering::Relaxed) != generation {
        return;
    }
    tokio::select! {
        _ = restart_signal().notified() => {},
        _ = sleep(delay) => {},
    }
}

/// Best-effort WebDAV change hint to the user's other devices, via the
/// relay. Called by cloud_sync after a committed upload; a failure here
/// must never turn a successful upload into an error (peers also poll).
pub fn publish_webdav_changed(scope: &str, device_id: &str) {
    let Ok(payload) = sync_notifications::encode_notice(scope, device_id) else {
        return;
    };
    let Ok(payload) = String::from_utf8(payload) else {
        return;
    };
    let frame = serde_json::json!({
        "type": "msg",
        "kind": "notice",
        "data": payload,
    })
    .to_string();
    let Ok(sender) = relay_sender().lock() else {
        return;
    };
    if let Some(sender) = sender.as_ref() {
        if RELAY_CONNECTED.load(Ordering::Relaxed)
            && sender.generation == RELAY_GENERATION.load(Ordering::Relaxed)
            && sender.tx.try_send(frame).is_err()
        {
            info!(">>> [SYNC] Relay update hint not queued; WebDAV polling will retry");
        }
    }
}

pub fn recover_relay_connection(app: AppHandle) {
    if get_relay_config(&app).is_some() {
        restart_relay_client(app);
    }
}

struct RelayTaskGuard;

impl Drop for RelayTaskGuard {
    fn drop(&mut self) {
        clear_relay_sender();
        RELAY_CONNECTED.store(false, Ordering::Relaxed);
        RELAY_TASK_ACTIVE.store(false, Ordering::Relaxed);
    }
}

pub fn get_relay_status() -> bool {
    RELAY_CONNECTED.load(Ordering::Relaxed)
}

pub fn get_relay_running() -> bool {
    RELAY_RUNNING.load(Ordering::Relaxed)
}

// Force restart relay client by setting running flag to false
pub fn restart_relay_client(app: AppHandle) {
    info!(">>> [RELAY] Restart requested.");
    RELAY_RUNNING.store(false, Ordering::Relaxed);
    RELAY_CONNECTED.store(false, Ordering::Relaxed);
    RELAY_RECONNECT_ATTEMPTS.store(0, Ordering::Relaxed);
    RELAY_GENERATION.fetch_add(1, Ordering::Relaxed);
    clear_relay_sender();
    restart_signal().notify_one();

    // 如果之前达到最大重连次数导致任务退出，重新启动任务
    if !RELAY_TASK_ACTIVE.load(Ordering::Relaxed) {
        start_relay_client(app);
    }
}

// Function to read config from DB
fn get_relay_config(app: &AppHandle) -> Option<RelayConfig> {
    let db_state = match app.try_state::<DbState>() {
        Some(s) => s,
        None => return None,
    };

    let enabled_str = db_state
        .settings_repo
        .get("relay_enabled")
        .ok()
        .flatten()
        .unwrap_or("false".to_string());
    if enabled_str != "true" {
        return None;
    }

    let url = db_state
        .settings_repo
        .get("relay_url")
        .ok()
        .flatten()
        .filter(|s| !s.trim().is_empty())?;
    let token = db_state
        .settings_repo
        .get("relay_token")
        .ok()
        .flatten()
        .filter(|s| !s.is_empty())?;

    Some(RelayConfig {
        url: url.trim().to_string(),
        token,
    })
}

/// The id this device announces to the relay. Peers see it in WebDAV change
/// hints, so prefer the cloud-sync device id; fall back to the anonymous id
/// (relay-only setups without WebDAV still need a stable identity).
fn relay_device_id(app: &AppHandle) -> String {
    if let Some((_, device_id)) = crate::services::cloud_sync::notification_identity(app) {
        return device_id;
    }
    let Some(db_state) = app.try_state::<DbState>() else {
        return crate::app::system::build_anon_id(&crate::app::system::get_machine_id());
    };
    let stored_anon_id = db_state.settings_repo.get("app.anon_id").ok().flatten();
    let anon_id = stored_anon_id
        .as_deref()
        .and_then(crate::app::system::normalize_anon_id)
        .unwrap_or_else(
            || crate::app::system::build_anon_id(&crate::app::system::get_machine_id()),
        );
    if stored_anon_id
        .as_deref()
        .map(|value| value.trim() != anon_id)
        .unwrap_or(true)
    {
        let _ = db_state.settings_repo.set("app.anon_id", &anon_id);
    }
    anon_id
}

pub fn start_relay_client(app: AppHandle) {
    if RELAY_TASK_ACTIVE.swap(true, Ordering::Relaxed) {
        return;
    }

    // Watchdog: the retry loop inside the client task cannot recover a task
    // that is no longer running, or a config change that lands while it
    // sleeps in backoff without a restart signal (2026-12-06: the desktop
    // status dot stayed red until the user toggled the switch by hand).
    // One watchdog per process; it outlives the client task, so a panic in
    // the client is repaired by a respawn instead of a stuck red dot.
    if !RELAY_WATCHDOG_ACTIVE.swap(true, Ordering::Relaxed) {
        let watchdog_app = app.clone();
        tauri::async_runtime::spawn(async move {
            loop {
                sleep(Duration::from_secs(15)).await;
                let config = get_relay_config(&watchdog_app);
                let action = relay_watchdog_action(
                    config.is_some(),
                    RELAY_CONNECTED.load(Ordering::Relaxed),
                    RELAY_TASK_ACTIVE.load(Ordering::Relaxed),
                    config.as_ref().map(relay_config_fingerprint).unwrap_or(0),
                    RELAY_KNOWN_CONFIG_FP.load(Ordering::Relaxed),
                );
                match action {
                    RelayWatchdogAction::Respawn => {
                        info!(">>> [RELAY] Watchdog: relay task is gone; restarting it.");
                        start_relay_client(watchdog_app.clone());
                    }
                    RelayWatchdogAction::Restart => {
                        info!(">>> [RELAY] Watchdog: relay settings changed while disconnected; reconnecting.");
                        restart_relay_client(watchdog_app.clone());
                    }
                    RelayWatchdogAction::None => {}
                }
            }
        });
    }

    tauri::async_runtime::spawn(async move {
        let _guard = RelayTaskGuard;
        let mut notice_receiver = NoticeReceiver::default();
        // Loop forever if enabled, using exponential backoff inside.

        loop {
            clear_relay_sender();
            RELAY_CONNECTED.store(false, Ordering::Relaxed);
            let generation = RELAY_GENERATION.load(Ordering::Relaxed);
            let config = get_relay_config(&app);
            RELAY_KNOWN_CONFIG_FP.store(
                config.as_ref().map(relay_config_fingerprint).unwrap_or(0),
                Ordering::Relaxed,
            );

            if let Some(cfg) = config {
                if !RELAY_RUNNING.load(Ordering::Relaxed) {
                    info!(">>> [RELAY] Enabling relay client");
                    RELAY_RUNNING.store(true, Ordering::Relaxed);
                    let _ = app.emit("relay-status", "connecting");
                }

                let device_id = relay_device_id(&app);
                info!(">>> [RELAY] Connecting to '{}' (Device: {})", cfg.url, device_id);

                // No timeout around this call: connect_and_run owns the
                // whole connection lifetime, and only its connect phase
                // carries a deadline. A timeout here once killed every
                // healthy connection after 30s ("connection timed out").
                let (connected_for, failure) =
                    connect_and_run(&app, &cfg, &device_id, generation, &mut notice_receiver).await;

                RELAY_RUNNING.store(false, Ordering::Relaxed);
                RELAY_CONNECTED.store(false, Ordering::Relaxed);
                clear_relay_sender();
                let _ = app.emit("relay-status", "disconnected");

                if RELAY_GENERATION.load(Ordering::Relaxed) != generation {
                    continue; // Explicit restart: reconnect promptly.
                }
                if get_relay_config(&app).is_none() {
                    continue; // Disabled meanwhile; the outer loop will idle.
                }

                if let Some(reason) = failure {
                    set_relay_last_error(&reason);
                    error!(">>> [RELAY] Connection ended: {}", reason);
                }
                // Back off before reconnecting. A connection that keeps
                // dropping right after connecting must not turn into a
                // tight loop.
                let attempts = if connected_for >= STABLE_CONNECTION {
                    RELAY_RECONNECT_ATTEMPTS.store(1, Ordering::Relaxed);
                    1
                } else {
                    RELAY_RECONNECT_ATTEMPTS.fetch_add(1, Ordering::Relaxed) + 1
                };
                let delay = reconnect_delay(attempts);
                info!(">>> [RELAY] Reconnecting in {}s (Attempt {})...", delay.as_secs(), attempts);
                wait_or_restart(delay, generation).await;
                continue;
            } else if RELAY_RUNNING.load(Ordering::Relaxed) {
                info!(">>> [RELAY] Configuration invalid or disabled.");
                RELAY_RUNNING.store(false, Ordering::Relaxed);
                let _ = app.emit("relay-status", "disconnected");
            }

            // Reconnect promptly after an explicit stop/restart signal.
            if !RELAY_RUNNING.load(Ordering::Relaxed) && get_relay_config(&app).is_some() {
                continue;
            }

            wait_or_restart(Duration::from_secs(5), generation).await;
        }
    });
}

/// One connection's lifetime: handshake, hello/welcome, then the frame loop.
/// Returns how long the connection was up and, if it ended abnormally, why.
async fn connect_and_run(
    app: &AppHandle,
    cfg: &RelayConfig,
    device_id: &str,
    generation: u64,
    notice_receiver: &mut NoticeReceiver,
) -> (Duration, Option<String>) {
    let started = Instant::now();
    // The 30s deadline covers ONLY this connect phase (TCP + handshake +
    // hello/welcome). It must never wrap the frame loop below: a healthy
    // connection lives far longer than 30s.
    let connect_phase = async {
        let mut request = cfg
            .url
            .as_str()
            .into_client_request()
            .map_err(|e| format!("invalid relay url: {}", e))?;
        let token_header = http::HeaderValue::from_str(&format!("Bearer {}", cfg.token))
            .map_err(|_| "relay token is not a valid header value".to_string())?;
        request
            .headers_mut()
            .insert(http::header::AUTHORIZATION, token_header);

        let (stream, _response) = tokio_tungstenite::connect_async(request)
            .await
            .map_err(|e| format!("connect failed: {}", e))?;
        let (mut write, mut read) = stream.split();

        let hello = serde_json::json!({ "type": "hello", "device_id": device_id }).to_string();
        write
            .send(Message::Text(hello.into()))
            .await
            .map_err(|e| format!("hello failed: {}", e))?;

        // The relay answers hello with a welcome frame; anything else (or
        // a close) means this connection is not usable.
        let welcomed = tokio::time::timeout(Duration::from_secs(10), async {
            while let Some(message) = read.next().await {
                match message {
                    Ok(Message::Text(text)) => {
                        let value: serde_json::Value = match serde_json::from_str(&text) {
                            Ok(value) => value,
                            Err(_) => continue,
                        };
                        if value.get("type").and_then(|t| t.as_str()) == Some("welcome") {
                            return Ok(());
                        }
                    }
                    Ok(Message::Close(_)) => return Err("closed by relay".to_string()),
                    Ok(_) => continue,
                    Err(e) => return Err(format!("read failed: {}", e)),
                }
            }
            Err("relay closed the connection".to_string())
        })
        .await;
        match welcomed {
            Ok(Ok(())) => {}
            Ok(Err(reason)) => return Err(reason),
            Err(_) => return Err("welcome timed out".to_string()),
        }

        Ok((write, read))
    };
    let (mut write, mut read) =
        match tokio::time::timeout(Duration::from_secs(30), connect_phase).await {
            Ok(Ok(pair)) => pair,
            Ok(Err(reason)) => return (Duration::ZERO, Some(reason)),
            Err(_) => return (Duration::ZERO, Some("connection timed out".to_string())),
        };

    let (tx, mut rx) = mpsc::channel::<String>(32);
    if let Ok(mut sender) = relay_sender().lock() {
        *sender = Some(RelaySender { tx, generation });
    }
    RELAY_CONNECTED.store(true, Ordering::Relaxed);
    let _ = app.emit("relay-status", "connected");
    clear_relay_last_error();
    info!(">>> [RELAY] Connection Established.");
    // Catch changes published while this computer was disconnected.
    crate::services::cloud_sync::request_cloud_sync(app.clone());
    let connected_at = Instant::now();

    let mut ping_ticker = tokio::time::interval(Duration::from_secs(30));
    ping_ticker.tick().await; // consume the immediate first tick

    let failure = loop {
        // Restart/stop requested: drop this connection and let the outer
        // loop reconnect.
        if !RELAY_RUNNING.load(Ordering::Relaxed)
            || RELAY_GENERATION.load(Ordering::Relaxed) != generation
        {
            info!(">>> [RELAY] Stop/restart requested. Leaving frame loop.");
            break None;
        }

        tokio::select! {
            biased;
            _ = restart_signal().notified() => break None,
            outgoing = rx.recv() => {
                match outgoing {
                    Some(frame) => {
                        if let Err(e) = write.send(Message::Text(frame.into())).await {
                            break Some(format!("send failed: {}", e));
                        }
                    }
                    None => break None,
                }
            }
            _ = ping_ticker.tick() => {
                if let Err(e) = write.send(Message::Ping(Vec::new().into())).await {
                    break Some(format!("ping failed: {}", e));
                }
            }
            message = read.next() => {
                match message {
                    Some(Ok(Message::Text(text))) => {
                        handle_frame(app, &text, notice_receiver);
                    }
                    Some(Ok(Message::Close(_))) => {
                        break Some("closed by relay".to_string());
                    }
                    Some(Ok(_)) => {} // Pongs and binary frames need no action.
                    Some(Err(e)) => {
                        break Some(format!("read failed: {}", e));
                    }
                    None => {
                        break Some("relay closed the connection".to_string());
                    }
                }
            }
            _ = sleep(Duration::from_secs(5)) => {
                // Idle tick: re-check the stop flags above, and whether the
                // user disabled the relay meanwhile.
                if get_relay_config(app).is_none() {
                    info!(">>> [RELAY] Disabled. Stopping task.");
                    RELAY_RUNNING.store(false, Ordering::Relaxed);
                    return (connected_at.elapsed(), None);
                }
            }
        }
    };

    (connected_at.elapsed(), failure)
}

/// One incoming data frame. Routing is by the envelope `kind`; the `data`
/// payload itself is exactly what the MQTT path used to carry.
fn handle_frame(app: &AppHandle, text: &str, notice_receiver: &mut NoticeReceiver) {
    let Ok(value) = serde_json::from_str::<serde_json::Value>(text) else {
        return;
    };
    if value.get("type").and_then(|t| t.as_str()) != Some("msg") {
        return;
    }
    let Some(data) = value.get("data").and_then(|d| d.as_str()) else {
        return;
    };
    match value.get("kind").and_then(|k| k.as_str()) {
        Some("notice") => {
            if let Some((scope, device_id)) =
                crate::services::cloud_sync::notification_identity(app)
            {
                if notice_receiver.accept(data.as_bytes(), false, &scope, &device_id) {
                    crate::services::cloud_sync::request_cloud_sync(app.clone());
                }
            }
        }
        Some("clipboard") => {
            let opened;
            let payload_str = match open_e2e_payload(app, data) {
                Some(E2eOpened::Plain) => data,
                Some(E2eOpened::Decrypted(text)) => {
                    opened = text;
                    opened.as_str()
                }
                None => return,
            };
            let payload_trimmed = payload_str.trim();
            let final_content = if let Ok(json_val) =
                serde_json::from_str::<serde_json::Value>(payload_trimmed)
            {
                let content_fields = ["msg", "content", "body", "text", "message"];
                let mut found_content = None;
                for field in content_fields {
                    if let Some(val) = json_val.get(field) {
                        if let Some(s) = val.as_str() {
                            found_content = Some(s.to_string());
                            break;
                        } else if val.is_number() || val.is_boolean() {
                            found_content = Some(val.to_string());
                            break;
                        }
                    }
                }
                found_content.unwrap_or_else(|| payload_trimmed.to_string())
            } else {
                payload_trimmed.to_string()
            };

            apply_incoming_text(app, final_content.clone());
            notify_incoming_message(app, &final_content);
        }
        _ => {} // Unknown kinds are ignored, never treated as clipboard text.
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn relay_watchdog_action_covers_stuck_states() {
        use RelayWatchdogAction as Action;
        // No config: leave it alone.
        assert_eq!(relay_watchdog_action(false, false, false, 0, 0), Action::None);
        // Connected: leave it alone even if the fingerprint looks stale.
        assert_eq!(relay_watchdog_action(true, true, true, 7, 3), Action::None);
        // Task gone while configured: respawn it (covers a panic/exit).
        assert_eq!(relay_watchdog_action(true, false, false, 7, 7), Action::Respawn);
        // Task alive but the settings changed under it while disconnected:
        // restart it so the new address/token is picked up at once.
        assert_eq!(relay_watchdog_action(true, false, true, 7, 3), Action::Restart);
        // Task alive, same settings, still backing off: let its own retry
        // loop work; no extra restart.
        assert_eq!(relay_watchdog_action(true, false, true, 7, 7), Action::None);
    }

    #[test]
    fn reconnect_backoff_is_bounded_even_after_a_long_outage() {
        assert_eq!(reconnect_delay(1), Duration::from_secs(5));
        assert_eq!(reconnect_delay(2), Duration::from_secs(10));
        assert_eq!(reconnect_delay(4), Duration::from_secs(40));
        assert_eq!(reconnect_delay(5), Duration::from_secs(60));
        assert_eq!(reconnect_delay(u32::MAX), Duration::from_secs(60));
    }

    #[tokio::test]
    async fn restart_interrupts_the_backoff_and_stale_connections_do_not_wait() {
        let generation = RELAY_GENERATION.load(Ordering::Relaxed);
        let restart = async {
            tokio::task::yield_now().await;
            restart_signal().notify_one();
        };
        tokio::time::timeout(Duration::from_secs(1), async {
            tokio::join!(
                wait_or_restart(Duration::from_secs(60), generation),
                restart
            );
        })
        .await
        .unwrap();
        tokio::time::timeout(
            Duration::from_secs(1),
            wait_or_restart(Duration::from_secs(60), generation.wrapping_sub(1)),
        )
        .await
        .unwrap();
    }
}

/// System notification for an incoming message. Sent from here rather than by
/// the WebView so it still arrives while light mode has destroyed the UI.
fn notify_incoming_message(app: &AppHandle, content: &str) {
    let Some(db) = app.try_state::<DbState>() else {
        return;
    };
    let enabled = db
        .settings_repo
        .get("relay_notification_enabled")
        .ok()
        .flatten()
        .map(|value| value != "false")
        .unwrap_or(true);
    if !enabled {
        return;
    }

    let message = content.split_whitespace().collect::<Vec<_>>().join(" ");
    if message.is_empty() {
        return;
    }

    // The same text often arrives twice in a row (resends).
    static LAST_NOTIFIED: OnceLock<Mutex<Option<(String, Instant)>>> = OnceLock::new();
    {
        let mut last = LAST_NOTIFIED
            .get_or_init(|| Mutex::new(None))
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Some((previous, at)) = last.as_ref() {
            if *previous == message && at.elapsed() < Duration::from_secs(10) {
                return;
            }
        }
        *last = Some((message.clone(), Instant::now()));
    }

    // Same wording as relay_notification_title in src/locales.ts.
    let title = match db.settings_repo.get("app.language").ok().flatten().as_deref() {
        Some("en") => "New Message",
        Some("tw") => "收到新訊息",
        _ => "收到新消息",
    };
    let body = if message.chars().count() <= 64 {
        message
    } else {
        format!("{}...", message.chars().take(61).collect::<String>())
    };
    if let Err(err) = app.notification().builder().title(title).body(body).show() {
        error!(">>> [RELAY] Notification failed: {}", err);
    }
}

/// Incoming texts go through one worker so they reach the clipboard in the
/// order they arrived (a blocking task each could finish out of order).
fn apply_incoming_text(app: &AppHandle, text: String) {
    static WORKER: OnceLock<Mutex<std::sync::mpsc::Sender<(AppHandle, String)>>> = OnceLock::new();
    let sender = WORKER.get_or_init(|| {
        let (tx, rx) = std::sync::mpsc::channel::<(AppHandle, String)>();
        std::thread::spawn(move || {
            for (app, text) in rx {
                write_incoming_text(&app, text);
            }
        });
        Mutex::new(tx)
    });
    let _ = sender
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .send((app.clone(), text));
}

fn write_incoming_text(app: &AppHandle, text: String) {
    let normalized = text.trim().replace("\r\n", "\n");
    let mut hasher = DefaultHasher::new();
    normalized.hash(&mut hasher);
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs();
    LAST_APP_SET_HASH.store(hasher.finish(), Ordering::SeqCst);
    LAST_APP_SET_TIMESTAMP.store(now, Ordering::SeqCst);
    if let Ok(mut clipboard) = arboard::Clipboard::new() {
        for _ in 0..3 {
            if clipboard.set_text(text.clone()).is_ok() {
                break;
            }
            std::thread::sleep(Duration::from_millis(100));
        }
    }
    crate::services::clipboard::process_new_entry(
        app,
        crate::services::clipboard::ClipboardData::Text(text),
        Some("relay".to_string()),
    );
}

enum E2eOpened {
    Plain,
    Decrypted(String),
}

/// With an end-to-end key set, only fresh messages sealed with it get
/// through (strangers on the relay can neither read nor inject). Without
/// one, sealed messages are dropped: there is nothing to open them with.
/// The sealed format itself lives in services::e2e and is unchanged.
fn open_e2e_payload(app: &AppHandle, payload: &str) -> Option<E2eOpened> {
    use crate::services::e2e;
    match e2e::load_keys(app) {
        Some(keys) => {
            let now = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default()
                .as_millis() as i64;
            match keys.open_mqtt_text(payload, now) {
                Ok(text) => Some(E2eOpened::Decrypted(text)),
                Err(reason) => {
                    info!(">>> [RELAY] Dropped a message: end-to-end check failed ({:?})", reason);
                    None
                }
            }
        }
        None if e2e::is_sealed_mqtt_text(payload) => {
            info!(">>> [RELAY] Dropped an encrypted message: no end-to-end key set");
            None
        }
        None => Some(E2eOpened::Plain),
    }
}
