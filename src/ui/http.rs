use serde_json::{Value, json};
use std::{
    borrow::Cow,
    io::{self, Read, Write},
    net::TcpStream,
    time::{Duration, Instant},
};

const HEADER_LIMIT: usize = 16 * 1024;
const BODY_LIMIT: usize = 1024 * 1024;
const IO_TIMEOUT: Duration = Duration::from_secs(5);

const LOCKED: &str = "<!doctype html><html lang=\"ko\"><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width\"><title>Vibdle</title><body style=\"font:16px/1.6 system-ui;max-width:34em;margin:15vh auto;padding:0 1em\"><h1 style=\"font-size:1.3em\">이 주소로는 Vibdle을 열 수 없습니다</h1><p>실행 창에 표시된 최신 주소를 <code>?key=</code> 뒤까지 모두 복사해 여세요. 주소는 한 번만 쓸 수 있고, 연결된 브라우저에서는 새로고침해도 유지됩니다.</p><p lang=\"en\">Copy the latest full address from the Vibdle command window, including the part after <code>?key=</code>. Each address works once.</p></body></html>";

pub struct Error(pub u16, pub Cow<'static, str>);

impl Error {
    pub fn message(code: u16, message: &'static str) -> Self {
        Self(code, message.into())
    }
}

pub type Result<T> = std::result::Result<T, Error>;

#[derive(PartialEq)]
pub enum Method {
    Get,
    Post,
}

// The page carries the API token, so only the browser that opened the one-time
// launch address may read it. Cookies ignore ports, hence the port in the name.
pub struct Session {
    pub host: String,
    pub origin: String,
    pub token: String,
    pub cookie_name: String,
    pub cookie: String,
}

pub struct Request {
    pub method: Method,
    pub path: String,
    // The request carries this session's cookie.
    pub signed_in: bool,
    pub body: Vec<u8>,
}

fn header<'a>(headers: &[httparse::Header<'a>], name: &str) -> Result<Option<&'a [u8]>> {
    let mut values = headers
        .iter()
        .filter(|field| field.name.eq_ignore_ascii_case(name));
    let value = values.next().map(|field| field.value);
    if values.next().is_some() {
        return Err(Error::message(400, "중복 HTTP 헤더입니다."));
    }
    Ok(value)
}

pub fn matches_token(actual: &[u8], expected: &[u8]) -> bool {
    actual.len() == expected.len()
        && actual
            .iter()
            .zip(expected)
            .fold(0, |difference, (a, b)| difference | (a ^ b))
            == 0
}

fn remaining(deadline: Instant) -> io::Result<Duration> {
    deadline
        .checked_duration_since(Instant::now())
        .filter(|duration| !duration.is_zero())
        .ok_or(io::ErrorKind::TimedOut.into())
}

fn read(stream: &mut TcpStream, bytes: &mut [u8], deadline: Instant) -> Result<usize> {
    let size = remaining(deadline)
        .and_then(|timeout| stream.set_read_timeout(Some(timeout)))
        .and_then(|_| stream.read(bytes))
        .map_err(|error| match error.kind() {
            io::ErrorKind::WouldBlock | io::ErrorKind::TimedOut => {
                Error::message(408, "HTTP 요청 수신 시간이 초과되었습니다.")
            }
            _ => Error::message(400, "HTTP 요청을 읽을 수 없습니다."),
        })?;
    if size == 0 {
        return Err(Error::message(400, "HTTP 요청이 완전하지 않습니다."));
    }
    Ok(size)
}

impl Request {
    pub fn read(stream: &mut TcpStream, session: &Session) -> Result<Self> {
        let Session {
            host,
            origin,
            token,
            ..
        } = session;
        let deadline = Instant::now() + IO_TIMEOUT;
        let mut bytes = [0; HEADER_LIMIT];
        let mut length = 0usize;
        let header_end = loop {
            let start = length.saturating_sub(3);
            length += read(stream, &mut bytes[length..], deadline)?;
            if let Some(offset) = bytes[start..length]
                .windows(4)
                .position(|v| v == b"\r\n\r\n")
            {
                break start + offset + 4;
            }
            if length == HEADER_LIMIT {
                return Err(Error::message(431, "HTTP 헤더 크기 제한을 초과했습니다."));
            }
        };
        let mut fields = [httparse::EMPTY_HEADER; 64];
        let mut parsed = httparse::Request::new(&mut fields);
        if !matches!(parsed.parse(&bytes[..header_end]), Ok(httparse::Status::Complete(end)) if end == header_end)
            || parsed.version != Some(1)
        {
            return Err(Error::message(400, "잘못된 HTTP 요청입니다."));
        }
        let headers = parsed.headers;
        if header(headers, "host")? != Some(host.as_bytes()) {
            return Err(Error::message(403, "허용되지 않은 Host입니다."));
        }
        let supplied_origin = header(headers, "origin")?;
        if supplied_origin.is_some_and(|value| value != origin.as_bytes()) {
            return Err(Error::message(403, "허용되지 않은 Origin입니다."));
        }
        let path = parsed.path.unwrap_or_default();
        if !path.starts_with('/') || path.starts_with("//") {
            return Err(Error::message(400, "잘못된 요청 경로입니다."));
        }
        if (path == "/api" || path.starts_with("/api/"))
            && !header(headers, "x-vibdle-token")?
                .is_some_and(|value| matches_token(value, token.as_bytes()))
        {
            return Err(Error::message(403, "이 Vibdle 세션의 요청이 아닙니다."));
        }
        let method = match parsed.method {
            Some("GET") => Method::Get,
            Some("POST") => Method::Post,
            _ => return Err(Error::message(405, "지원하지 않는 HTTP 메서드입니다.")),
        };
        if header(headers, "transfer-encoding")?.is_some() || header(headers, "expect")?.is_some() {
            return Err(Error::message(400, "지원하지 않는 HTTP 요청입니다."));
        }
        let limit = if matches!(path, "/api/conversations" | "/api/personal/conversations") {
            super::conversations::REQUEST_LIMIT
        } else {
            BODY_LIMIT
        };
        let body_len = header(headers, "content-length")?
            .map(|value| {
                if value.is_empty() || !value.iter().all(u8::is_ascii_digit) {
                    return Err(Error::message(400, "잘못된 Content-Length입니다."));
                }
                std::str::from_utf8(value)
                    .ok()
                    .and_then(|value| value.parse::<usize>().ok())
                    .filter(|&value| value <= limit)
                    .ok_or_else(|| Error::message(413, "요청 본문 크기 제한을 초과했습니다."))
            })
            .transpose()?;
        let body_len = match method {
            Method::Get if body_len.unwrap_or_default() == 0 => 0,
            Method::Get => return Err(Error::message(400, "GET 요청에 본문을 보낼 수 없습니다.")),
            Method::Post => {
                if supplied_origin.is_none() {
                    return Err(Error::message(403, "Origin이 필요합니다."));
                }
                let json = header(headers, "content-type")?
                    .and_then(|value| std::str::from_utf8(value).ok())
                    .and_then(|value| value.split(';').next())
                    .is_some_and(|value| value.trim().eq_ignore_ascii_case("application/json"));
                if !json {
                    return Err(Error::message(415, "JSON 요청만 지원합니다."));
                }
                body_len.ok_or_else(|| Error::message(411, "Content-Length가 필요합니다."))?
            }
        };
        if length - header_end > body_len {
            return Err(Error::message(400, "요청 본문 길이가 일치하지 않습니다."));
        }
        let signed_in = header(headers, "cookie")?.is_some_and(|cookies| {
            cookies.split(|b| *b == b';').any(|pair| {
                pair.trim_ascii()
                    .strip_prefix(session.cookie_name.as_bytes())
                    .and_then(|rest| rest.strip_prefix(b"="))
                    .is_some_and(|value| matches_token(value, session.cookie.as_bytes()))
            })
        });
        let path = path.to_owned();
        let mut body = bytes[header_end..length].to_vec();
        let mut received = body.len();
        body.resize(body_len, 0);
        while received < body.len() {
            received += read(stream, &mut body[received..], deadline)?;
        }
        Ok(Self {
            method,
            path,
            signed_in,
            body,
        })
    }
}

pub struct Response {
    code: u16,
    content_type: &'static str,
    headers: String,
    body: Cow<'static, [u8]>,
}

impl Response {
    pub fn content(content_type: &'static str, body: impl Into<Cow<'static, [u8]>>) -> Self {
        Self {
            code: 200,
            content_type,
            headers: String::new(),
            body: body.into(),
        }
    }

    // Trade the launch secret for a cookie that scripts cannot read, and take
    // the secret out of the address bar and history.
    pub fn start_session(session: Option<&Session>) -> Self {
        let mut response = Self::content("text/plain; charset=utf-8", b"".as_slice());
        response.code = 303;
        response.headers = "Location: /\r\n".into();
        if let Some(Session {
            cookie_name,
            cookie,
            ..
        }) = session
        {
            response.headers.push_str(&format!(
                "Set-Cookie: {cookie_name}={cookie}; Path=/; HttpOnly; SameSite=Strict\r\n"
            ));
        }
        response
    }

    pub fn locked() -> Self {
        let mut response = Self::content("text/html; charset=utf-8", LOCKED.as_bytes());
        response.code = 403;
        response
    }

    pub fn json(value: Value) -> Self {
        Self::content(
            "application/json; charset=utf-8",
            value.to_string().into_bytes(),
        )
    }

    pub fn write(result: Result<Self>, stream: &mut TcpStream) -> io::Result<()> {
        let response = result.unwrap_or_else(|Error(code, message)| {
            let mut response = Self::json(
                json!({ "error": message, "errorKind": crate::failure::kind(&message) }),
            );
            response.code = code;
            response
        });
        let status = match response.code {
            200 => "200 OK",
            303 => "303 See Other",
            400 => "400 Bad Request",
            403 => "403 Forbidden",
            404 => "404 Not Found",
            405 => "405 Method Not Allowed",
            408 => "408 Request Timeout",
            409 => "409 Conflict",
            411 => "411 Length Required",
            413 => "413 Content Too Large",
            415 => "415 Unsupported Media Type",
            431 => "431 Request Header Fields Too Large",
            502 => "502 Bad Gateway",
            503 => "503 Service Unavailable",
            _ => "500 Internal Server Error",
        };
        let headers = format!(
            "HTTP/1.1 {status}\r\nContent-Type: {}\r\nContent-Length: {}\r\n\
            Connection: close\r\nCache-Control: no-store\r\nX-Content-Type-Options: nosniff\r\n\
            Referrer-Policy: no-referrer\r\nCross-Origin-Resource-Policy: same-origin\r\n\
            X-DNS-Prefetch-Control: off\r\n\
            Content-Security-Policy: default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; \
            worker-src 'self'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'\r\n{}\r\n",
            response.content_type,
            response.body.len(),
            response.headers,
        );
        let deadline = Instant::now() + IO_TIMEOUT;
        for mut bytes in [headers.as_bytes(), &response.body] {
            while !bytes.is_empty() {
                stream.set_write_timeout(Some(remaining(deadline)?))?;
                let size = stream.write(bytes)?;
                if size == 0 {
                    return Err(io::ErrorKind::WriteZero.into());
                }
                bytes = &bytes[size..];
            }
        }
        Ok(())
    }
}

// Close-delimited NDJSON. The last record is either a complete result or an
// explicit error; a disconnect must never be interpreted as successful completion.
pub fn stream(
    stream: &mut TcpStream,
    run: impl FnOnce(&mut dyn FnMut(Value) -> crate::Result<()>) -> Result<Value>,
) -> io::Result<()> {
    stream.set_write_timeout(Some(IO_TIMEOUT))?;
    stream.write_all(b"HTTP/1.1 200 OK\r\nContent-Type: application/x-ndjson; charset=utf-8\r\nCache-Control: no-store\r\nX-Content-Type-Options: nosniff\r\nCross-Origin-Resource-Policy: same-origin\r\nConnection: close\r\n\r\n")?;
    let mut emit =
        |value: Value| writeln!(stream, "{value}").map_err(|_| "브라우저 연결 종료".to_string());
    let last = match run(&mut emit) {
        Ok(data) => json!({"result":data}),
        Err(Error(_, message)) => {
            json!({"error":message,"errorKind":crate::failure::kind(&message)})
        }
    };
    writeln!(stream, "{last}")
}
