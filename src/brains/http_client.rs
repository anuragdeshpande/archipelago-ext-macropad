use serde::de::DeserializeOwned;
use serde_json::Value;
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;

const MAX_RESPONSE_BYTES: usize = 2 * 1024 * 1024;

#[derive(Debug)]
pub struct LoopbackResponse {
    pub status: u16,
    pub body: Vec<u8>,
}

/// Zero-dependency HTTP/1.1 loopback JSON client (`127.0.0.1` only) with Bearer auth and hard size/timeout bounds.
pub async fn request_json<T: DeserializeOwned>(
    port: u16,
    method: &str,
    path: &str,
    token: &str,
    body: Option<&Value>,
    timeout: Duration,
) -> Result<(u16, T), String> {
    let resp = tokio::time::timeout(timeout, send_raw(port, method, path, token, body))
        .await
        .map_err(|_| format!("loopback {method} {path} timed out after {}ms", timeout.as_millis()))??;

    let parsed = serde_json::from_slice::<T>(&resp.body)
        .map_err(|e| format!("invalid JSON from {method} {path} (status {}): {e}", resp.status))?;
    Ok((resp.status, parsed))
}

async fn send_raw(
    port: u16,
    method: &str,
    path: &str,
    token: &str,
    body: Option<&Value>,
) -> Result<LoopbackResponse, String> {
    let addr = format!("127.0.0.1:{port}");
    let mut stream = TcpStream::connect(&addr)
        .await
        .map_err(|e| format!("connect {addr}: {e}"))?;

    let body_bytes = match body {
        Some(v) => serde_json::to_vec(v).map_err(|e| format!("serialize request body: {e}"))?,
        None => Vec::new(),
    };

    let mut req = format!(
        "{method} {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nAuthorization: Bearer {token}\r\nConnection: close\r\n"
    );
    if !body_bytes.is_empty() {
        req.push_str("Content-Type: application/json\r\n");
        req.push_str(&format!("Content-Length: {}\r\n", body_bytes.len()));
    }
    req.push_str("\r\n");

    stream
        .write_all(req.as_bytes())
        .await
        .map_err(|e| format!("write headers: {e}"))?;
    if !body_bytes.is_empty() {
        stream
            .write_all(&body_bytes)
            .await
            .map_err(|e| format!("write body: {e}"))?;
    }
    stream.flush().await.map_err(|e| format!("flush: {e}"))?;

    let mut raw = Vec::with_capacity(4096);
    let mut buf = [0u8; 8192];
    loop {
        let n = stream
            .read(&mut buf)
            .await
            .map_err(|e| format!("read response: {e}"))?;
        if n == 0 {
            break;
        }
        if raw.len() + n > MAX_RESPONSE_BYTES {
            return Err("loopback response exceeded 2 MiB limit".into());
        }
        raw.extend_from_slice(&buf[..n]);
    }

    parse_http_response(&raw)
}

fn parse_http_response(raw: &[u8]) -> Result<LoopbackResponse, String> {
    let split = raw
        .windows(4)
        .position(|w| w == b"\r\n\r\n")
        .ok_or_else(|| "malformed HTTP response (missing header terminator)".to_string())?;
    let head = std::str::from_utf8(&raw[..split])
        .map_err(|_| "non-UTF8 HTTP headers".to_string())?;
    let mut lines = head.split("\r\n");
    let status_line = lines.next().ok_or_else(|| "empty HTTP status line".to_string())?;
    let status: u16 = status_line
        .split_whitespace()
        .nth(1)
        .and_then(|s| s.parse().ok())
        .ok_or_else(|| format!("invalid HTTP status line: {status_line}"))?;

    let is_chunked = lines.any(|l| {
        let lower = l.to_ascii_lowercase();
        lower.starts_with("transfer-encoding:") && lower.contains("chunked")
    });

    let rest = &raw[split + 4..];
    let body = if is_chunked {
        decode_chunked(rest)?
    } else {
        rest.to_vec()
    };
    Ok(LoopbackResponse { status, body })
}

fn decode_chunked(mut data: &[u8]) -> Result<Vec<u8>, String> {
    let mut out = Vec::new();
    loop {
        let Some(crlf) = data.windows(2).position(|w| w == b"\r\n") else {
            break;
        };
        let size_str = std::str::from_utf8(&data[..crlf])
            .map_err(|_| "invalid chunk header".to_string())?
            .split(';')
            .next()
            .unwrap_or("")
            .trim();
        let len = usize::from_str_radix(size_str, 16)
            .map_err(|_| format!("invalid chunk size '{size_str}'"))?;
        data = &data[crlf + 2..];
        if len == 0 {
            break;
        }
        if data.len() < len {
            return Err("truncated chunked body".into());
        }
        out.extend_from_slice(&data[..len]);
        data = if data.len() >= len + 2 && &data[len..len + 2] == b"\r\n" {
            &data[len + 2..]
        } else {
            &data[len..]
        };
    }
    Ok(out)
}
