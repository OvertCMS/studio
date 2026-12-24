//! Lightweight bidirectional NDJSON JSON-RPC 2.0 transport over stdio for persistent local AI CLIs
//! (`agy acp`, `codex app-server`). Pure Rust over `tokio::process` with process-group cleanup.

use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::sync::{mpsc, oneshot};

#[derive(Debug)]
pub enum InboundRpc {
    Notification { method: String, params: Value },
    Request { id: Value, method: String, params: Value },
    Closed { stderr: String },
}

/// Whether messages carry the `"jsonrpc": "2.0"` member. ACP requires it; Codex's app-server leaves it out.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Envelope {
    Versioned,
    Bare,
}

/// An error the agent answered a request with, or a transport failure (no code).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RpcError {
    pub code: Option<i64>,
    pub message: String,
}

impl RpcError {
    fn transport(message: impl Into<String>) -> Self {
        Self { code: None, message: message.into() }
    }
}

type Waiters = Arc<Mutex<HashMap<String, oneshot::Sender<Result<Value, RpcError>>>>>;

pub struct JsonRpcStdio {
    envelope: Envelope,
    terminated: AtomicBool,
    next_id: AtomicU64,
    pending: Waiters,
    writer: mpsc::UnboundedSender<String>,
    pid: Option<u32>,
    config_dir: PathBuf,
    _child_task: tokio::task::JoinHandle<()>,
}

impl JsonRpcStdio {
    pub fn spawn(
        mut cmd: tokio::process::Command,
        config_dir: &Path,
        kind: &str,
        envelope: Envelope,
    ) -> Result<(Arc<Self>, mpsc::UnboundedReceiver<InboundRpc>), String> {
        cmd.stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        #[cfg(unix)]
        cmd.process_group(0);

        let mut child = cmd.spawn().map_err(|e| format!("Could not start {kind}: {e}"))?;
        let pid = child.id();
        if let Some(p) = pid {
            crate::process_guard::register_child(config_dir, p, kind);
        }

        let stdin = child.stdin.take().ok_or_else(|| format!("{kind} stdin unavailable"))?;
        let stdout = child.stdout.take().ok_or_else(|| format!("{kind} stdout unavailable"))?;
        let stderr = child.stderr.take();

        let (write_tx, mut write_rx) = mpsc::unbounded_channel::<String>();
        let (in_tx, in_rx) = mpsc::unbounded_channel::<InboundRpc>();
        let pending: Waiters = Arc::new(Mutex::new(HashMap::new()));

        tokio::spawn(async move {
            let mut stdin = stdin;
            while let Some(line) = write_rx.recv().await {
                if stdin.write_all(line.as_bytes()).await.is_err() {
                    break;
                }
                if stdin.write_all(b"\n").await.is_err() {
                    break;
                }
                if stdin.flush().await.is_err() {
                    break;
                }
            }
        });

        let stderr_buf = Arc::new(Mutex::new(String::new()));
        if let Some(err) = stderr {
            let sb = stderr_buf.clone();
            tokio::spawn(async move {
                let mut reader = BufReader::new(err);
                let mut buf = Vec::new();
                while let Ok(n) = reader.read_until(b'\n', &mut buf).await {
                    if n == 0 {
                        break;
                    }
                    let line = String::from_utf8_lossy(&buf);
                    if let Ok(mut s) = sb.lock() {
                        if s.len() < 16_384 {
                            s.push_str(&line);
                        }
                    }
                    buf.clear();
                }
            });
        }

        let pending_reader = pending.clone();
        let in_tx_reader = in_tx.clone();
        let sb_reader = stderr_buf.clone();
        let cfg_dir = config_dir.to_path_buf();
        let child_task = tokio::spawn(async move {
            let mut reader = BufReader::new(stdout);
            let mut buf = Vec::new();
            while let Ok(n) = reader.read_until(b'\n', &mut buf).await {
                if n == 0 {
                    break;
                }
                let raw = String::from_utf8_lossy(&buf);
                let trimmed = raw.trim();
                if !trimmed.is_empty() {
                    if let Ok(v) = serde_json::from_str::<Value>(trimmed) {
                        let has_method = v.get("method").and_then(Value::as_str);
                        let id = v.get("id").cloned();
                        match (has_method, id) {
                            (Some(method), Some(id_val)) if !id_val.is_null() => {
                                let params = v.get("params").cloned().unwrap_or(Value::Null);
                                let _ = in_tx_reader.send(InboundRpc::Request {
                                    id: id_val,
                                    method: method.to_string(),
                                    params,
                                });
                            }
                            (Some(method), _) => {
                                let params = v.get("params").cloned().unwrap_or(Value::Null);
                                let _ = in_tx_reader.send(InboundRpc::Notification {
                                    method: method.to_string(),
                                    params,
                                });
                            }
                            (None, Some(id_val)) => {
                                let key = rpc_id_key(&id_val);
                                let waiter = pending_reader.lock().ok().and_then(|mut m| m.remove(&key));
                                if let Some(tx) = waiter {
                                    if let Some(err) = v.get("error").filter(|e| !e.is_null()) {
                                        let msg = err
                                            .get("message")
                                            .and_then(Value::as_str)
                                            .map(str::to_string)
                                            .unwrap_or_else(|| err.to_string());
                                        let _ = tx.send(Err(RpcError { code: err.get("code").and_then(Value::as_i64), message: msg }));
                                    } else {
                                        let _ = tx.send(Ok(v.get("result").cloned().unwrap_or(Value::Null)));
                                    }
                                }
                            }
                            _ => {}
                        }
                    }
                }
                buf.clear();
            }
            let _ = child.wait().await;
            if let Some(p) = pid {
                crate::process_guard::unregister_child(&cfg_dir, p);
            }
            let stderr_text = sb_reader.lock().map(|s| s.clone()).unwrap_or_default();
            if let Ok(mut map) = pending_reader.lock() {
                for (_, tx) in map.drain() {
                    let _ = tx.send(Err(RpcError::transport("Agent process closed before answering.")));
                }
            }
            let _ = in_tx_reader.send(InboundRpc::Closed { stderr: stderr_text });
        });

        Ok((
            Arc::new(Self {
                envelope,
                terminated: AtomicBool::new(false),
                next_id: AtomicU64::new(1),
                pending,
                writer: write_tx,
                pid,
                config_dir: config_dir.to_path_buf(),
                _child_task: child_task,
            }),
            in_rx,
        ))
    }

    pub fn pid(&self) -> Option<u32> {
        self.pid
    }

    pub async fn request(&self, method: &str, params: Value, timeout: Duration) -> Result<Value, RpcError> {
        let id = self.next_id.fetch_add(1, Ordering::SeqCst);
        let key = id.to_string();
        let (tx, rx) = oneshot::channel();
        if let Ok(mut map) = self.pending.lock() {
            map.insert(key.clone(), tx);
        }
        if self.send(json!({ "id": id, "method": method, "params": params })).is_err() {
            if let Ok(mut map) = self.pending.lock() {
                map.remove(&key);
            }
            return Err(RpcError::transport("Agent process stdin is closed."));
        }
        match tokio::time::timeout(timeout, rx).await {
            Ok(Ok(res)) => res,
            Ok(Err(_)) => Err(RpcError::transport("Agent process closed before responding.")),
            Err(_) => {
                if let Ok(mut map) = self.pending.lock() {
                    map.remove(&key);
                }
                Err(RpcError::transport(format!("Timed out waiting for {method}.")))
            }
        }
    }

    fn send(&self, mut payload: Value) -> Result<(), String> {
        if self.envelope == Envelope::Versioned {
            payload["jsonrpc"] = json!("2.0");
        }
        self.writer
            .send(payload.to_string())
            .map_err(|_| "Agent process stdin is closed.".to_string())
    }

    pub fn notify(&self, method: &str, params: Value) -> Result<(), String> {
        self.send(json!({ "method": method, "params": params }))
    }

    pub fn respond(&self, id: Value, result: Value) {
        let _ = self.send(json!({ "id": id, "result": result }));
    }

    pub fn respond_error(&self, id: Value, code: i32, message: &str) {
        let _ = self.send(json!({ "id": id, "error": { "code": code, "message": message } }));
    }

    /// Stops the whole process group and waits for it, so nothing edits the site afterwards.
    pub async fn shutdown(&self) {
        let Some(pid) = self.claim_termination() else { return };
        let config_dir = self.config_dir.clone();
        let _ = tokio::task::spawn_blocking(move || stop_group(&config_dir, pid)).await;
    }

    /// The same, from a place that cannot wait (a dropped request).
    pub fn shutdown_detached(&self) {
        let Some(pid) = self.claim_termination() else { return };
        let config_dir = self.config_dir.clone();
        std::thread::spawn(move || stop_group(&config_dir, pid));
    }

    fn claim_termination(&self) -> Option<u32> {
        (!self.terminated.swap(true, Ordering::SeqCst)).then_some(self.pid).flatten()
    }
}

fn stop_group(config_dir: &Path, pid: u32) {
    crate::process_guard::terminate_process_group(pid, 1000);
    crate::process_guard::unregister_child(config_dir, pid);
}

fn rpc_id_key(v: &Value) -> String {
    match v {
        Value::Number(n) => n.to_string(),
        Value::String(s) => s.clone(),
        other => other.to_string(),
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    async fn echoed(envelope: Envelope) -> Value {
        let dir = std::env::temp_dir().join(format!("studio-rpc-{:?}-{}", envelope, std::process::id()));
        let _ = std::fs::create_dir_all(&dir);
        // `cat` hands every line straight back, so what comes in is exactly what was written.
        let (rpc, mut inbound) = JsonRpcStdio::spawn(tokio::process::Command::new("cat"), &dir, "test", envelope).unwrap();
        let mut raw = tokio::process::Command::new("sh");
        raw.args(["-c", "IFS= read -r line; printf '%s\\n' \"{\\\"method\\\":\\\"seen\\\",\\\"params\\\":$line}\"; sleep 5"]);
        let (wrapped, mut seen) = JsonRpcStdio::spawn(raw, &dir, "test", envelope).unwrap();
        wrapped.notify("initialized", json!({})).unwrap();
        let got = match tokio::time::timeout(Duration::from_secs(5), seen.recv()).await.unwrap().unwrap() {
            InboundRpc::Notification { params, .. } => params,
            other => panic!("unexpected {other:?}"),
        };
        rpc.notify("ping", json!({ "a": 1 })).unwrap();
        assert!(matches!(
            tokio::time::timeout(Duration::from_secs(5), inbound.recv()).await.unwrap(),
            Some(InboundRpc::Notification { method, .. }) if method == "ping"
        ));
        rpc.shutdown().await;
        wrapped.shutdown().await;
        let _ = std::fs::remove_dir_all(&dir);
        got
    }

    #[tokio::test]
    async fn the_version_member_follows_the_protocol() {
        assert_eq!(echoed(Envelope::Versioned).await["jsonrpc"], "2.0");
        assert!(echoed(Envelope::Bare).await.get("jsonrpc").is_none());
    }
}
