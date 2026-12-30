use std::io::{Read, Write};
use std::net::{IpAddr, Ipv4Addr, SocketAddr, TcpStream};
use std::time::Duration;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LoopbackResponse {
    pub status: u16,
    pub body: String,
}

#[derive(Debug)]
pub enum LoopbackError {
    Connect(std::io::Error),
    Io(std::io::Error),
    InvalidResponse(String),
}

impl std::fmt::Display for LoopbackError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Connect(err) => write!(f, "connect failed: {err}"),
            Self::Io(err) => write!(f, "io failed: {err}"),
            Self::InvalidResponse(msg) => write!(f, "invalid HTTP response: {msg}"),
        }
    }
}

pub fn loopback_request(
    port: u16,
    method: &str,
    path: &str,
    json_body: Option<&str>,
    timeout: Duration,
) -> Result<LoopbackResponse, LoopbackError> {
    let addr = SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), port);
    let mut stream = TcpStream::connect_timeout(&addr, timeout).map_err(LoopbackError::Connect)?;
    stream
        .set_read_timeout(Some(timeout))
        .map_err(LoopbackError::Io)?;
    stream
        .set_write_timeout(Some(timeout))
        .map_err(LoopbackError::Io)?;

    let request = match json_body {
        Some(body) => format!(
            "{method} {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
            body.len()
        ),
        None => format!(
            "{method} {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n"
        ),
    };
    stream
        .write_all(request.as_bytes())
        .map_err(LoopbackError::Io)?;
    stream.flush().map_err(LoopbackError::Io)?;

    let mut raw = Vec::new();
    stream.read_to_end(&mut raw).map_err(LoopbackError::Io)?;
    parse_http_response(&raw)
}

fn parse_http_response(raw: &[u8]) -> Result<LoopbackResponse, LoopbackError> {
    let split = raw
        .windows(4)
        .position(|w| w == b"\r\n\r\n")
        .ok_or_else(|| LoopbackError::InvalidResponse("missing header separator".to_string()))?;
    let head = std::str::from_utf8(&raw[..split])
        .map_err(|_| LoopbackError::InvalidResponse("non-utf8 headers".to_string()))?;
    let body_bytes = &raw[split + 4..];

    let mut lines = head.split("\r\n");
    let status_line = lines
        .next()
        .ok_or_else(|| LoopbackError::InvalidResponse("missing status line".to_string()))?;
    let status = status_line
        .split_whitespace()
        .nth(1)
        .and_then(|code| code.parse::<u16>().ok())
        .ok_or_else(|| LoopbackError::InvalidResponse(format!("bad status line: {status_line}")))?;

    let is_chunked = lines.any(|line| {
        if let Some((name, value)) = line.split_once(':') {
            name.eq_ignore_ascii_case("transfer-encoding")
                && value.to_ascii_lowercase().contains("chunked")
        } else {
            false
        }
    });

    let decoded = if is_chunked {
        decode_chunked(body_bytes)?
    } else {
        body_bytes.to_vec()
    };
    let body = String::from_utf8(decoded)
        .map_err(|_| LoopbackError::InvalidResponse("non-utf8 body".to_string()))?;
    Ok(LoopbackResponse { status, body })
}

fn decode_chunked(mut input: &[u8]) -> Result<Vec<u8>, LoopbackError> {
    let mut out = Vec::new();
    loop {
        let crlf = input
            .windows(2)
            .position(|w| w == b"\r\n")
            .ok_or_else(|| LoopbackError::InvalidResponse("truncated chunk size".to_string()))?;
        let size_line = std::str::from_utf8(&input[..crlf])
            .map_err(|_| LoopbackError::InvalidResponse("invalid chunk size".to_string()))?;
        let size_hex = size_line.split(';').next().unwrap_or("").trim();
        let size = usize::from_str_radix(size_hex, 16)
            .map_err(|_| LoopbackError::InvalidResponse(format!("bad chunk size: {size_hex}")))?;
        input = &input[crlf + 2..];
        if size == 0 {
            break;
        }
        if input.len() < size + 2 {
            return Err(LoopbackError::InvalidResponse(
                "truncated chunk body".to_string(),
            ));
        }
        out.extend_from_slice(&input[..size]);
        input = &input[size + 2..];
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::TcpListener;
    use std::thread;

    #[test]
    fn decodes_plain_and_chunked_responses() {
        let plain = b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n\r\n{\"ok\":true}";
        assert_eq!(
            parse_http_response(plain).unwrap(),
            LoopbackResponse {
                status: 200,
                body: "{\"ok\":true}".to_string()
            }
        );

        let chunked = b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n5\r\n{\"ok\"\r\n6\r\n:true}\r\n0\r\n\r\n";
        assert_eq!(
            parse_http_response(chunked).unwrap(),
            LoopbackResponse {
                status: 200,
                body: "{\"ok\":true}".to_string()
            }
        );
    }

    #[test]
    fn sends_put_json_over_loopback() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut buf = [0u8; 1024];
            let n = stream.read(&mut buf).unwrap();
            let req = String::from_utf8_lossy(&buf[..n]).to_string();
            stream
                .write_all(b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n\r\n{\"paused\":true}")
                .unwrap();
            req
        });

        let response = loopback_request(
            port,
            "PUT",
            "/api/factories/pause",
            Some("{\"paused\":true}"),
            Duration::from_secs(2),
        )
        .unwrap();
        let received = server.join().unwrap();
        assert!(received.starts_with("PUT /api/factories/pause HTTP/1.1\r\n"));
        assert!(received.ends_with("{\"paused\":true}"));
        assert_eq!(response.status, 200);
        assert_eq!(response.body, "{\"paused\":true}");
    }
}
