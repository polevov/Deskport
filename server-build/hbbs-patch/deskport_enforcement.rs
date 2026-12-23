//! Deskport Phase 2 (Decision D1) fail-closed RBAC enforcement hook for OSS hbbs.
//!
//! Intercepts both `PunchHoleRequest` (TCP/UDP/WS) and `RequestRelay` (TCP/WS)
//! before signaling reaches the target peer, forwarding the caller's RustDesk
//! `access_token` and target peer ID to Deskport's internal endpoint
//! `POST /api/internal/authorize-session`.

use hbb_common::log;
use once_cell::sync::Lazy;
use serde_derive::{Deserialize, Serialize};
use std::net::SocketAddr;
use std::time::Duration;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum EnforcementMode {
    Enforce,
    Audit,
    Off,
}

impl EnforcementMode {
    fn as_str(self) -> &'static str {
        match self {
            EnforcementMode::Enforce => "enforce",
            EnforcementMode::Audit => "audit",
            EnforcementMode::Off => "off",
        }
    }
}

struct EnforcementConfig {
    mode: EnforcementMode,
    url: String,
    secret: String,
    timeout_ms: u64,
    client: reqwest::Client,
}

static CONFIG: Lazy<EnforcementConfig> = Lazy::new(|| {
    let url = std::env::var("DESKPORT_ENFORCEMENT_URL")
        .unwrap_or_default()
        .trim()
        .to_owned();
    let secret = std::env::var("HBBS_ENFORCEMENT_SECRET")
        .unwrap_or_default()
        .trim()
        .to_owned();

    let raw_mode = std::env::var("DESKPORT_ENFORCEMENT_MODE")
        .unwrap_or_default()
        .trim()
        .to_ascii_lowercase();

    let required = matches!(
        std::env::var("DESKPORT_ENFORCEMENT_REQUIRED")
            .unwrap_or_default()
            .trim()
            .to_ascii_lowercase()
            .as_str(),
        "true" | "1" | "yes"
    );

    let mode = match raw_mode.as_str() {
        "off" | "disabled" | "false" | "0" => EnforcementMode::Off,
        "audit" | "dry-run" | "dryrun" => EnforcementMode::Audit,
        "enforce" | "strict" | "true" | "1" => EnforcementMode::Enforce,
        _ => {
            if required || (!url.is_empty() && !secret.is_empty()) {
                EnforcementMode::Enforce
            } else {
                EnforcementMode::Off
            }
        }
    };

    let timeout_ms = std::env::var("DESKPORT_ENFORCEMENT_TIMEOUT_MS")
        .ok()
        .and_then(|v| v.trim().parse::<u64>().ok())
        .unwrap_or(3000)
        .clamp(500, 15000);

    let client = reqwest::Client::builder()
        .timeout(Duration::from_millis(timeout_ms))
        .no_proxy()
        .build()
        .unwrap_or_else(|_| reqwest::Client::new());

    EnforcementConfig {
        mode,
        url,
        secret,
        timeout_ms,
        client,
    }
});

#[derive(Serialize)]
struct AuthorizeRequest<'a> {
    access_token: &'a str,
    #[serde(rename = "targetPeerId")]
    target_peer_id: &'a str,
    #[serde(rename = "sourceAddr")]
    source_addr: String,
    channel: &'a str,
}

#[derive(Deserialize)]
struct AuthorizeResponse {
    allowed: Option<bool>,
    reason: Option<String>,
    error: Option<String>,
}

fn truncate_str(value: &str, max_bytes: usize) -> &str {
    let trimmed = value.trim();
    if trimmed.len() <= max_bytes {
        return trimmed;
    }
    let mut end = max_bytes;
    while end > 0 && !trimmed.is_char_boundary(end) {
        end -= 1;
    }
    &trimmed[..end]
}

pub fn log_startup_banner() {
    let cfg = &*CONFIG;
    match cfg.mode {
        EnforcementMode::Off => {
            log::warn!(
                "Deskport enforcement: OFF (set DESKPORT_ENFORCEMENT_URL and HBBS_ENFORCEMENT_SECRET to enable fail-closed RBAC)"
            );
        }
        EnforcementMode::Audit | EnforcementMode::Enforce => {
            let configured = !cfg.url.is_empty() && !cfg.secret.is_empty();
            log::info!(
                "Deskport enforcement: mode={} url={} timeout={}ms secret_configured={}",
                cfg.mode.as_str(),
                if cfg.url.is_empty() { "<empty>" } else { &cfg.url },
                cfg.timeout_ms,
                configured
            );
            if !configured && cfg.mode == EnforcementMode::Enforce {
                log::error!(
                    "Deskport enforcement is in ENFORCE mode without URL or HBBS_ENFORCEMENT_SECRET — all sessions will be denied (fail-closed)"
                );
            }
        }
    }
}

/// Validates whether the connecting RustDesk client is authorized by Deskport's
/// Access Matrix to reach `target_peer_id`.
///
/// Returns `Ok(())` if allowed, or `Err(user_facing_reason)` if denied.
pub async fn authorize_session(
    token: &str,
    target_peer_id: &str,
    source_addr: SocketAddr,
    channel: &str,
) -> Result<(), String> {
    let cfg = &*CONFIG;
    if cfg.mode == EnforcementMode::Off {
        return Ok(());
    }

    let safe_target = truncate_str(target_peer_id, 64);
    let safe_token = truncate_str(token, 256);
    let source_ip = source_addr.ip().to_string();

    if cfg.url.is_empty() || cfg.secret.is_empty() {
        let msg = "Контроль доступа Дескпорт не настроен (fail-closed). Обратитесь к администратору."
            .to_owned();
        log::error!(
            "Deskport enforcement MISCONFIGURED channel={} source={} target={}",
            channel,
            source_ip,
            safe_target
        );
        return if cfg.mode == EnforcementMode::Audit {
            Ok(())
        } else {
            Err(msg)
        };
    }

    let payload = AuthorizeRequest {
        access_token: safe_token,
        target_peer_id: safe_target,
        source_addr: source_ip.clone(),
        channel,
    };

    let response = match cfg
        .client
        .post(&cfg.url)
        .bearer_auth(&cfg.secret)
        .json(&payload)
        .send()
        .await
    {
        Ok(resp) => resp,
        Err(err) => {
            log::warn!(
                "Deskport enforcement HTTP error channel={} source={} target={}: {}",
                channel,
                source_ip,
                safe_target,
                err
            );
            return if cfg.mode == EnforcementMode::Audit {
                Ok(())
            } else {
                Err(
                    "Сервер политики доступа Дескпорт временно недоступен (fail-closed)."
                        .to_owned(),
                )
            };
        }
    };

    let status = response.status();
    let body = response.json::<AuthorizeResponse>().await;

    match body {
        Ok(parsed) if status.is_success() => {
            if parsed.allowed == Some(true) {
                log::info!(
                    "Deskport enforcement ALLOW channel={} source={} target={}",
                    channel,
                    source_ip,
                    safe_target
                );
                Ok(())
            } else {
                let reason = parsed
                    .reason
                    .or(parsed.error)
                    .filter(|s| !s.trim().is_empty())
                    .unwrap_or_else(|| {
                        "Подключение запрещено политикой доступа Дескпорт.".to_owned()
                    });
                log::info!(
                    "Deskport enforcement DENY channel={} source={} target={} reason={}",
                    channel,
                    source_ip,
                    safe_target,
                    reason
                );
                if cfg.mode == EnforcementMode::Audit {
                    Ok(())
                } else {
                    Err(reason)
                }
            }
        }
        Ok(parsed) => {
            let reason = parsed
                .reason
                .or(parsed.error)
                .filter(|s| !s.trim().is_empty())
                .unwrap_or_else(|| {
                    format!(
                        "Сервер политики доступа Дескпорт отклонил запрос (HTTP {}).",
                        status.as_u16()
                    )
                });
            log::warn!(
                "Deskport enforcement HTTP {} channel={} source={} target={} reason={}",
                status.as_u16(),
                channel,
                source_ip,
                safe_target,
                reason
            );
            if cfg.mode == EnforcementMode::Audit {
                Ok(())
            } else {
                Err(reason)
            }
        }
        Err(err) => {
            log::warn!(
                "Deskport enforcement invalid JSON (HTTP {}) channel={} source={} target={}: {}",
                status.as_u16(),
                channel,
                source_ip,
                safe_target,
                err
            );
            if cfg.mode == EnforcementMode::Audit {
                Ok(())
            } else {
                Err(
                    "Ошибка разбора ответа сервера политики доступа Дескпорт (fail-closed)."
                        .to_owned(),
                )
            }
        }
    }
}
