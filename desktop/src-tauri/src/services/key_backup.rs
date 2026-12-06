//! Passphrase-wrapped backup of the end-to-end master key, stored as
//! `key-backup.json` at the root of the WebDAV sync directory
//! (notes/key-backup-spec.md, format "TZK1").
//!
//! The master key itself and the TZE1 formats in e2e.rs / encryption.rs are
//! untouched: this module only wraps the key *text* in a second envelope —
//! PBKDF2-HMAC-SHA256 (600k rounds) derives a KEK from the user's passphrase,
//! AES-256-GCM seals the key text under it. The phone implements the same
//! envelope, so a backup written on one side restores on the other.

use base64::{engine::general_purpose::STANDARD as BASE64, Engine};
use ring::aead::{Aad, LessSafeKey, Nonce, UnboundKey, AES_256_GCM};
use ring::pbkdf2::{derive, PBKDF2_HMAC_SHA256};
use ring::rand::{SecureRandom, SystemRandom};
use serde::{Deserialize, Serialize};
use std::num::NonZeroU32;
use std::time::Duration;
use tauri::{AppHandle, Manager};

use crate::database::DbState;
use crate::error::{AppError, AppResult};
use crate::infrastructure::repository::settings_repo::SettingsRepository;
use crate::services::e2e::{E2eKeys, E2E_KEY_SETTING};

const BACKUP_FILENAME: &str = "key-backup.json";
const BACKUP_AAD: &[u8] = b"tiezi-key-backup-v1";
const KDF_ITERATIONS: u32 = 600_000;
const SALT_LEN: usize = 16;
const NONCE_LEN: usize = 12;
const KEK_LEN: usize = 32;
const DEFAULT_WEBDAV_BASE_PATH: &str = "tiezi-sync";
const REQUEST_TIMEOUT_SECS: u64 = 45;

/// The one message for every open failure: a wrong passphrase and a damaged
/// file must stay indistinguishable.
const OPEN_FAILED_MESSAGE: &str = "口令不对，或备份已损坏";

#[derive(Debug, Clone, Serialize, Deserialize)]
struct KdfParams {
    name: String,
    iter: u32,
    salt: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct CipherParams {
    name: String,
    nonce: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct KeyBackupEnvelope {
    v: u32,
    #[serde(rename = "type")]
    kind: String,
    kdf: KdfParams,
    cipher: CipherParams,
    fingerprint: String,
    #[serde(rename = "createdAt")]
    created_at: i64,
    data: String,
}

/// What the settings panel shows about the cloud backup; no key material.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct KeyBackupInfo {
    pub fingerprint: String,
    pub created_at: i64,
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64
}

fn derive_kek(passphrase: &str, salt: &[u8], iterations: u32) -> [u8; KEK_LEN] {
    let rounds = NonZeroU32::new(iterations.max(1)).expect("non-zero iteration count");
    let mut kek = [0u8; KEK_LEN];
    derive(
        PBKDF2_HMAC_SHA256,
        rounds,
        salt,
        passphrase.as_bytes(),
        &mut kek,
    );
    kek
}

/// Wrap the master key text into the TZK1 JSON envelope.
pub fn wrap_key_backup(master_text: &str, passphrase: &str) -> AppResult<String> {
    let keys = E2eKeys::parse(master_text)
        .ok_or_else(|| AppError::Validation("当前加密密钥无效，无法备份".to_string()))?;
    if passphrase.is_empty() {
        return Err(AppError::Validation("备份口令不能为空".to_string()));
    }

    let rng = SystemRandom::new();
    let mut salt = [0u8; SALT_LEN];
    rng.fill(&mut salt)
        .map_err(|_| AppError::Internal("system random source unavailable".to_string()))?;
    let mut nonce = [0u8; NONCE_LEN];
    rng.fill(&mut nonce)
        .map_err(|_| AppError::Internal("system random source unavailable".to_string()))?;

    let kek = derive_kek(passphrase, &salt, KDF_ITERATIONS);
    let key = LessSafeKey::new(
        UnboundKey::new(&AES_256_GCM, &kek)
            .map_err(|_| AppError::Internal("failed to build backup key".to_string()))?,
    );
    let mut data = master_text.as_bytes().to_vec();
    key.seal_in_place_append_tag(
        Nonce::assume_unique_for_key(nonce),
        Aad::from(BACKUP_AAD),
        &mut data,
    )
    .map_err(|_| AppError::Internal("failed to seal key backup".to_string()))?;

    let envelope = KeyBackupEnvelope {
        v: 1,
        kind: "tiezi-key-backup".to_string(),
        kdf: KdfParams {
            name: "PBKDF2-HMAC-SHA256".to_string(),
            iter: KDF_ITERATIONS,
            salt: BASE64.encode(salt),
        },
        cipher: CipherParams {
            name: "AES-256-GCM".to_string(),
            nonce: BASE64.encode(nonce),
        },
        fingerprint: keys.fingerprint().to_string(),
        created_at: now_ms(),
        data: BASE64.encode(&data),
    };
    serde_json::to_string(&envelope)
        .map_err(|e| AppError::Internal(format!("failed to encode key backup: {}", e)))
}

/// Open a TZK1 envelope; on success returns the master key text.
pub fn unwrap_key_backup(json: &str, passphrase: &str) -> AppResult<String> {
    let open_failed = || AppError::Validation(OPEN_FAILED_MESSAGE.to_string());
    let envelope: KeyBackupEnvelope = serde_json::from_str(json).map_err(|_| open_failed())?;
    if envelope.v != 1
        || envelope.kind != "tiezi-key-backup"
        || envelope.kdf.name != "PBKDF2-HMAC-SHA256"
        || envelope.cipher.name != "AES-256-GCM"
        // Sanity bound: backups this app writes always use KDF_ITERATIONS; a
        // hostile file must not be able to make unwrap spin for hours.
        || envelope.kdf.iter == 0
        || envelope.kdf.iter > 10_000_000
    {
        return Err(open_failed());
    }
    let salt = BASE64
        .decode(envelope.kdf.salt.trim())
        .map_err(|_| open_failed())?;
    let nonce_bytes = BASE64
        .decode(envelope.cipher.nonce.trim())
        .map_err(|_| open_failed())?;
    let nonce: [u8; NONCE_LEN] = nonce_bytes.try_into().map_err(|_| open_failed())?;
    let mut data = BASE64
        .decode(envelope.data.trim())
        .map_err(|_| open_failed())?;

    let kek = derive_kek(passphrase, &salt, envelope.kdf.iter);
    let key = LessSafeKey::new(UnboundKey::new(&AES_256_GCM, &kek).map_err(|_| open_failed())?);
    let plaintext = key
        .open_in_place(
            Nonce::assume_unique_for_key(nonce),
            Aad::from(BACKUP_AAD),
            &mut data,
        )
        .map_err(|_| open_failed())?;
    String::from_utf8(plaintext.to_vec()).map_err(|_| open_failed())
}

// ---------------------------------------------------------------------------
// WebDAV access (minimal mirror of cloud_sync.rs' helpers; the sync config
// there is private to that module, so the four settings are read directly).
// ---------------------------------------------------------------------------

struct DavSettings {
    url: String,
    username: String,
    password: String,
    base_path: String,
}

fn normalize_base_path(raw: &str) -> String {
    let trimmed = raw.trim().trim_matches('/');
    if trimmed.is_empty() {
        DEFAULT_WEBDAV_BASE_PATH.to_string()
    } else {
        trimmed.to_string()
    }
}

fn dav_settings(app: &AppHandle) -> AppResult<DavSettings> {
    let db = app
        .try_state::<DbState>()
        .ok_or_else(|| AppError::Internal("DB state unavailable".to_string()))?;
    let get = |key: &str| -> String {
        db.settings_repo
            .get(key)
            .ok()
            .flatten()
            .unwrap_or_default()
            .trim()
            .to_string()
    };
    let mut url = get("cloud_sync_webdav_url");
    if url.is_empty() {
        // Same fallback as cloud sync: the HTTP sync server doubles as the
        // WebDAV root when no dedicated WebDAV URL is configured.
        url = get("cloud_sync_server");
    }
    if url.is_empty() {
        return Err(AppError::Validation(
            "尚未配置 WebDAV 地址，无法使用云端密钥备份".to_string(),
        ));
    }
    Ok(DavSettings {
        url,
        username: get("cloud_sync_webdav_username"),
        password: get("cloud_sync_webdav_password"),
        base_path: normalize_base_path(&get("cloud_sync_webdav_base_path")),
    })
}

fn backup_url(dav: &DavSettings) -> String {
    let mut segments: Vec<String> = dav
        .base_path
        .split('/')
        .filter(|s| !s.trim().is_empty())
        .map(|s| urlencoding::encode(s.trim()).into_owned())
        .collect();
    segments.push(BACKUP_FILENAME.to_string());
    format!("{}/{}", dav.url.trim_end_matches('/'), segments.join("/"))
}

fn build_client() -> AppResult<reqwest::Client> {
    reqwest::Client::builder()
        .timeout(Duration::from_secs(REQUEST_TIMEOUT_SECS))
        .build()
        .map_err(|e| AppError::Network(e.to_string()))
}

fn with_auth(req: reqwest::RequestBuilder, dav: &DavSettings) -> reqwest::RequestBuilder {
    if dav.username.is_empty() {
        req
    } else {
        req.basic_auth(&dav.username, Some(&dav.password))
    }
}

/// GET the backup file; Ok(None) when it does not exist yet.
async fn fetch_backup(app: &AppHandle) -> AppResult<Option<KeyBackupEnvelope>> {
    let dav = dav_settings(app)?;
    let client = build_client()?;
    let url = backup_url(&dav);
    let resp = with_auth(client.get(&url), &dav)
        .send()
        .await
        .map_err(|e| AppError::Network(format!("读取云端密钥备份失败: {}", e)))?;
    if resp.status() == reqwest::StatusCode::NOT_FOUND {
        return Ok(None);
    }
    if !resp.status().is_success() {
        return Err(AppError::Network(format!(
            "读取云端密钥备份失败: HTTP {}",
            resp.status()
        )));
    }
    let text = resp
        .text()
        .await
        .map_err(|e| AppError::Network(format!("读取云端密钥备份失败: {}", e)))?;
    let envelope: KeyBackupEnvelope = serde_json::from_str(&text)
        .map_err(|_| AppError::Validation("云端密钥备份已损坏".to_string()))?;
    if envelope.v != 1 || envelope.kind != "tiezi-key-backup" {
        return Err(AppError::Validation("云端密钥备份已损坏".to_string()));
    }
    Ok(Some(envelope))
}

// ---------------------------------------------------------------------------
// Tauri commands
// ---------------------------------------------------------------------------

#[tauri::command]
pub async fn create_key_backup(app: AppHandle, passphrase: String) -> AppResult<String> {
    let db = app
        .try_state::<DbState>()
        .ok_or_else(|| AppError::Internal("DB state unavailable".to_string()))?;
    let master_text = db
        .settings_repo
        .get(E2E_KEY_SETTING)
        .map_err(AppError::from)?
        .filter(|text| !text.trim().is_empty())
        .ok_or_else(|| AppError::Validation("本机尚未设置加密密钥，无法创建备份".to_string()))?;
    let keys = E2eKeys::parse(&master_text)
        .ok_or_else(|| AppError::Validation("当前加密密钥无效，无法备份".to_string()))?;
    let fingerprint = keys.fingerprint().to_string();

    let json = wrap_key_backup(&master_text, &passphrase)?;
    let dav = dav_settings(&app)?;
    let client = build_client()?;
    let url = backup_url(&dav);
    let resp = with_auth(client.put(&url), &dav)
        .header("Content-Type", "application/json; charset=utf-8")
        .body(json)
        .send()
        .await
        .map_err(|e| AppError::Network(format!("上传密钥备份失败: {}", e)))?;
    if !resp.status().is_success() {
        return Err(AppError::Network(format!(
            "上传密钥备份失败: HTTP {}",
            resp.status()
        )));
    }
    Ok(fingerprint)
}

#[tauri::command]
pub async fn key_backup_info(app: AppHandle) -> AppResult<Option<KeyBackupInfo>> {
    Ok(fetch_backup(&app).await?.map(|envelope| KeyBackupInfo {
        fingerprint: envelope.fingerprint,
        created_at: envelope.created_at,
    }))
}

#[tauri::command]
pub async fn restore_key_backup(app: AppHandle, passphrase: String) -> AppResult<String> {
    let dav = dav_settings(&app)?;
    let client = build_client()?;
    let url = backup_url(&dav);
    let resp = with_auth(client.get(&url), &dav)
        .send()
        .await
        .map_err(|e| AppError::Network(format!("读取云端密钥备份失败: {}", e)))?;
    if resp.status() == reqwest::StatusCode::NOT_FOUND {
        return Err(AppError::Validation("云端还没有密钥备份".to_string()));
    }
    if !resp.status().is_success() {
        return Err(AppError::Network(format!(
            "读取云端密钥备份失败: HTTP {}",
            resp.status()
        )));
    }
    let text = resp
        .text()
        .await
        .map_err(|e| AppError::Network(format!("读取云端密钥备份失败: {}", e)))?;

    let master_text = unwrap_key_backup(&text, &passphrase)?;
    let keys = E2eKeys::parse(&master_text)
        .ok_or_else(|| AppError::Validation(OPEN_FAILED_MESSAGE.to_string()))?;
    let fingerprint = keys.fingerprint().to_string();

    let db = app
        .try_state::<DbState>()
        .ok_or_else(|| AppError::Internal("DB state unavailable".to_string()))?;
    db.settings_repo
        .set(E2E_KEY_SETTING, master_text.trim())
        .map_err(AppError::from)?;
    Ok(fingerprint)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn wrap_unwrap_roundtrip() {
        let master = crate::services::e2e::generate_key();
        let json = wrap_key_backup(&master, "correct horse battery").unwrap();
        let restored = unwrap_key_backup(&json, "correct horse battery").unwrap();
        assert_eq!(restored, master);
    }

    #[test]
    fn wrong_passphrase_fails() {
        let master = crate::services::e2e::generate_key();
        let json = wrap_key_backup(&master, "right passphrase").unwrap();
        let result = unwrap_key_backup(&json, "wrong passphrase");
        assert!(result.is_err());
    }

    #[test]
    fn tampered_data_fails() {
        let master = crate::services::e2e::generate_key();
        let json = wrap_key_backup(&master, "passphrase").unwrap();
        let mut envelope: KeyBackupEnvelope = serde_json::from_str(&json).unwrap();
        let mut bytes = BASE64.decode(&envelope.data).unwrap();
        bytes[0] ^= 0xFF;
        envelope.data = BASE64.encode(&bytes);
        let tampered = serde_json::to_string(&envelope).unwrap();
        assert!(unwrap_key_backup(&tampered, "passphrase").is_err());
    }
}
