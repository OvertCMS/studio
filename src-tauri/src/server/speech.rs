//! Native on-device macOS voice dictation (`POST /desktop-api/v1/speech/transcribe`) and
//! deterministic spoken-transcript cleanup.
//!
//! Uses macOS's built-in Speech framework (`SFSpeechRecognizer` with on-device recognition when
//! supported) via the small helper bundled beside Core (`native/studio-speech.swift`, built and signed
//! by `scripts/desktop-speech.mjs`). Nothing is ever compiled on the person's Mac.
//! Answers with a clear message on platforms, or in builds, without it.

use super::{error, json_response};
use axum::body::Body;
use axum::http::{Method, Request, StatusCode};
use axum::response::Response;
use base64::Engine;
use serde_json::{json, Value};
use std::fs;
use std::path::PathBuf;
use std::time::Duration;

const MAX_AUDIO_BYTES: usize = 16 * 1024 * 1024;

/// The helper waits up to 45 seconds for the person to allow it, and as long again for the words.
const HELPER_TIMEOUT: Duration = Duration::from_secs(100);

/// The recording on disk, removed however the request ends.
struct Recording(PathBuf);

impl Drop for Recording {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.0);
    }
}

fn helper() -> Option<PathBuf> {
    if cfg!(target_os = "macos") {
        super::localcore::bundled_binary(&["studio-speech"])
    } else {
        None
    }
}

/// Strips common hesitation filler words while keeping punctuation and technical terms intact.
pub fn clean_transcript(raw: &str) -> String {
    let mut text = raw.trim().to_string();
    if text.is_empty() {
        return text;
    }
    if let Ok(re) = regex::Regex::new(r"(?i)\b(um+|uh+|uhm+|erm+|hmm+)\b[,\s]*") {
        text = re.replace_all(&text, "").into_owned();
    }
    if let Ok(re) = regex::Regex::new(r"\s{2,}") {
        text = re.replace_all(&text, " ").into_owned();
    }
    if let Ok(re) = regex::Regex::new(r"\s+([,.;!?])") {
        text = re.replace_all(&text, "$1").into_owned();
    }
    text = text.trim_start_matches([',', ' ']).trim().to_string();
    if let Some(first) = text.chars().next() {
        if first.is_lowercase() {
            let mut chars = text.chars();
            let head = chars.next().unwrap().to_uppercase().to_string();
            text = format!("{head}{}", chars.as_str());
        }
    }
    text
}

pub async fn handle(method: Method, segs: &[&str], req: Request<Body>) -> Response {
    match (method, segs) {
        (Method::GET, ["status"]) => {
            json_response(StatusCode::OK, json!({ "available": helper().is_some(), "platform": std::env::consts::OS }))
        }
        (Method::POST, ["transcribe"]) => {
            let bytes = match axum::body::to_bytes(req.into_body(), MAX_AUDIO_BYTES + 2 * 1024 * 1024).await {
                Ok(b) => b,
                Err(_) => return error(StatusCode::PAYLOAD_TOO_LARGE, "audio_too_large", "Audio clip is too large."),
            };
            let body: Value = match serde_json::from_slice(&bytes) {
                Ok(v) => v,
                Err(e) => return error(StatusCode::BAD_REQUEST, "invalid_json", &e.to_string()),
            };
            let b64 = body.get("audioBase64").and_then(Value::as_str).unwrap_or("");
            let locale = body.get("locale").and_then(Value::as_str).unwrap_or("").trim().to_string();
            let wav = match base64::engine::general_purpose::STANDARD.decode(b64.trim()) {
                Ok(b) if b.len() >= 44 && b.len() <= MAX_AUDIO_BYTES => b,
                _ => return error(StatusCode::BAD_REQUEST, "invalid_audio", "Provide valid WAV audio data."),
            };
            let Some(helper) = helper() else {
                return error(StatusCode::SERVICE_UNAVAILABLE, "speech_unavailable", "Dictation is not available in this copy of Studio.");
            };
            let recording = Recording(std::env::temp_dir().join(format!(
                "studio-dictation-{}-{}.wav",
                std::process::id(),
                std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .map(|d| d.as_nanos())
                    .unwrap_or(0)
            )));
            if let Err(e) = fs::write(&recording.0, &wav) {
                return error(StatusCode::INTERNAL_SERVER_ERROR, "speech_io_error", &e.to_string());
            }
            let mut cmd = tokio::process::Command::new(&helper);
            cmd.arg("transcribe").arg(&recording.0).stdin(std::process::Stdio::null()).kill_on_drop(true);
            if !locale.is_empty() {
                cmd.arg(&locale);
            }
            let out = tokio::time::timeout(HELPER_TIMEOUT, cmd.output()).await;
            drop(recording);
            match out {
                Ok(Ok(res)) if res.status.success() => {
                    let stdout = String::from_utf8_lossy(&res.stdout);
                    let raw_text = serde_json::from_str::<Value>(stdout.trim())
                        .ok()
                        .and_then(|v| v.get("text").and_then(Value::as_str).map(str::to_string))
                        .unwrap_or_default();
                    let cleaned = clean_transcript(&raw_text);
                    json_response(StatusCode::OK, json!({ "text": cleaned, "rawText": raw_text }))
                }
                Ok(Ok(res)) => {
                    let msg = String::from_utf8_lossy(&res.stderr).trim().to_string();
                    error(
                        StatusCode::UNPROCESSABLE_ENTITY,
                        "speech_failed",
                        if msg.is_empty() { "Could not transcribe audio." } else { &msg },
                    )
                }
                Ok(Err(e)) => error(StatusCode::INTERNAL_SERVER_ERROR, "speech_failed", &e.to_string()),
                Err(_) => error(StatusCode::GATEWAY_TIMEOUT, "speech_timeout", "Voice transcription timed out."),
            }
        }
        _ => error(StatusCode::NOT_FOUND, "not_found", "Unknown speech route."),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn strips_filler_words_and_preserves_meaning() {
        assert_eq!(
            clean_transcript("um, move the uh pricing section above testimonials"),
            "Move the pricing section above testimonials"
        );
        assert_eq!(clean_transcript("uhm..."), "...");
        assert_eq!(clean_transcript("   "), "");
    }

    #[test]
    fn the_app_and_the_helper_say_why_they_listen() {
        let read = |name: &str| fs::read_to_string(std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join(name)).unwrap();
        let app = read("Info.plist");
        assert!(app.contains("NSMicrophoneUsageDescription") && app.contains("NSSpeechRecognitionUsageDescription"));
        assert!(read("native/studio-speech.plist").contains("NSSpeechRecognitionUsageDescription"));
        assert!(read("Entitlements.plist").contains("com.apple.security.device.audio-input"));
        let conf: Value = serde_json::from_str(&read("tauri.conf.json")).unwrap();
        assert_eq!(conf["bundle"]["macOS"]["entitlements"], "./Entitlements.plist");
        assert!(conf["build"]["beforeBuildCommand"].as_str().unwrap().contains("desktop-speech.mjs"));
        // The main thread waits for the words, so they must arrive on a queue of their own.
        assert!(read("native/studio-speech.swift").contains("recognizer.queue = results"));
    }
}
