//! A minimal HTTP/1.0 GET against the Daemon on loopback, enough to read `/api/status`.

use std::io::{Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::time::Duration;

use serde_json::Value;

const MAX_RESPONSE: u64 = 1 << 20;

/// `GET /api/status` on `127.0.0.1:<port>`, parsed as JSON.
pub fn status(port: u16, timeout: Duration) -> Result<Value, String> {
    let (code, body) = get(port, "/api/status", timeout)?;
    if code != 200 {
        return Err(format!("/api/status answered HTTP {code}"));
    }
    serde_json::from_slice(&body).map_err(|e| format!("/api/status is not JSON: {e}"))
}

/// Whether a status body has the Daemon's shape.
pub fn looks_like_daemon(v: &Value) -> bool {
    matches!(
        v.get("wallet").and_then(Value::as_str),
        Some("sealed" | "locked" | "unlocked")
    ) && v.get("pendingApprovals").is_some_and(Value::is_number)
        && v.get("needsSetup").is_some_and(Value::is_boolean)
}

fn get(port: u16, path: &str, timeout: Duration) -> Result<(u16, Vec<u8>), String> {
    let addr = SocketAddr::from(([127, 0, 0, 1], port));
    let mut stream = TcpStream::connect_timeout(&addr, timeout).map_err(|e| e.to_string())?;
    stream
        .set_read_timeout(Some(timeout))
        .map_err(|e| e.to_string())?;
    stream
        .set_write_timeout(Some(timeout))
        .map_err(|e| e.to_string())?;
    // The Daemon accepts only an exact loopback Host header.
    let request = format!(
        "GET {path} HTTP/1.0\r\nHost: 127.0.0.1:{port}\r\nAccept: application/json\r\nConnection: close\r\n\r\n"
    );
    stream
        .write_all(request.as_bytes())
        .map_err(|e| e.to_string())?;
    let mut raw = Vec::new();
    stream
        .take(MAX_RESPONSE)
        .read_to_end(&mut raw)
        .map_err(|e| e.to_string())?;
    parse_response(&raw)
}

/// Split a response into its status code and body, undoing chunked encoding if it was used.
pub fn parse_response(raw: &[u8]) -> Result<(u16, Vec<u8>), String> {
    let split = raw
        .windows(4)
        .position(|w| w == b"\r\n\r\n")
        .ok_or("the response has no end of headers")?;
    let head = String::from_utf8_lossy(&raw[..split]);
    let body = &raw[split + 4..];
    let code = head
        .lines()
        .next()
        .and_then(|l| l.split_whitespace().nth(1))
        .and_then(|c| c.parse().ok())
        .ok_or("the response has no status code")?;
    let chunked = head.lines().skip(1).any(|l| {
        let l = l.to_ascii_lowercase();
        l.starts_with("transfer-encoding:") && l.contains("chunked")
    });
    Ok((
        code,
        if chunked {
            dechunk(body)?
        } else {
            body.to_vec()
        },
    ))
}

fn dechunk(mut rest: &[u8]) -> Result<Vec<u8>, String> {
    let mut out = Vec::new();
    loop {
        let eol = rest
            .windows(2)
            .position(|w| w == b"\r\n")
            .ok_or("a chunk has no size line")?;
        let size_text = String::from_utf8_lossy(&rest[..eol]);
        let size_text = size_text.split(';').next().unwrap_or("").trim();
        let size = usize::from_str_radix(size_text, 16).map_err(|_| "a chunk size is not hex")?;
        rest = &rest[eol + 2..];
        if size == 0 {
            return Ok(out);
        }
        if rest.len() < size + 2 {
            return Err("a chunk is cut short".into());
        }
        out.extend_from_slice(&rest[..size]);
        rest = &rest[size + 2..];
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn reads_plain_and_chunked_bodies() {
        let plain =
            b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 2\r\n\r\n{}";
        assert_eq!(parse_response(plain).unwrap(), (200, b"{}".to_vec()));
        let chunked =
            b"HTTP/1.1 404 Not Found\r\nTransfer-Encoding: chunked\r\n\r\n4\r\n{\"a\"\r\n3;x=y\r\n:1}\r\n0\r\n\r\n";
        assert_eq!(
            parse_response(chunked).unwrap(),
            (404, b"{\"a\":1}".to_vec())
        );
        assert!(parse_response(b"HTTP/1.1 200 OK\r\n").is_err());
        assert!(
            parse_response(b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\nzz\r\n").is_err()
        );
    }

    #[test]
    fn recognizes_the_daemon_status() {
        let status = json!({
            "wallet": "sealed", "approvalMode": null, "paused": false, "activeProfile": null,
            "account": null, "pendingApprovals": 0, "needsSetup": true
        });
        assert!(looks_like_daemon(&status));
        assert!(!looks_like_daemon(
            &json!({ "wallet": "open", "pendingApprovals": 0, "needsSetup": true })
        ));
        assert!(!looks_like_daemon(&json!({ "status": "ok" })));
        assert!(!looks_like_daemon(&json!([])));
    }

    #[test]
    fn talks_to_a_local_server() {
        use std::net::TcpListener;
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = std::thread::spawn(move || {
            let (mut s, _) = listener.accept().unwrap();
            // Read the whole request head, however it was split into packets.
            let mut req = Vec::new();
            let mut buf = [0u8; 256];
            while !req.windows(4).any(|w| w == b"\r\n\r\n") {
                let n = s.read(&mut buf).unwrap();
                assert!(n > 0, "the client closed before finishing its request");
                req.extend_from_slice(&buf[..n]);
            }
            let req = String::from_utf8_lossy(&req).to_string();
            let body = r#"{"wallet":"locked","pendingApprovals":2,"needsSetup":false}"#;
            write!(
                s,
                "HTTP/1.1 200 OK\r\nContent-Length: {}\r\n\r\n{body}",
                body.len()
            )
            .unwrap();
            req
        });
        let v = status(port, Duration::from_secs(2)).unwrap();
        assert!(looks_like_daemon(&v));
        let req = server.join().unwrap();
        assert!(req.starts_with("GET /api/status HTTP/1.0\r\n"));
        assert!(req.contains(&format!("\r\nHost: 127.0.0.1:{port}\r\n")));
    }
}
