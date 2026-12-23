//! Interruptible HTTP. A stopped request drops its connection, so the model
//! server can end the generation and free its slot right away.
use crate::{
    Result,
    provider::{check_transport, internal},
};
use reqwest::{
    Client, Request, StatusCode, Url,
    dns::{Addrs, Name, Resolve, Resolving},
    header::HeaderMap,
};
use std::{
    fmt,
    future::Future,
    io::{self, Read},
    net::{SocketAddr, ToSocketAddrs},
    pin::pin,
    sync::{Arc, LazyLock},
    time::Duration,
};

const POLL: Duration = Duration::from_millis(100);

static RUNTIME: LazyLock<tokio::runtime::Runtime> = LazyLock::new(|| {
    tokio::runtime::Builder::new_multi_thread()
        .worker_threads(1)
        .enable_all()
        .build()
        .expect("network runtime")
});

// Timers start with the future, so create it inside the runtime.
fn wait<F: Future>(
    start: impl FnOnce() -> F,
    check: &mut dyn FnMut() -> Result<()>,
) -> Result<F::Output> {
    RUNTIME.block_on(async {
        let mut future = pin!(start());
        loop {
            if let Ok(value) = tokio::time::timeout(POLL, future.as_mut()).await {
                return Ok(value);
            }
            check()?;
        }
    })
}

pub(crate) type Check<'a> = dyn Fn() -> Result<()> + Sync + 'a;

pub(crate) struct Response<'a> {
    inner: reqwest::Response,
    chunk: Vec<u8>,
    read: usize,
    current: &'a dyn Fn() -> Result<()>,
}

// The outer error is a cancellation, the inner one a transport failure.
pub(crate) fn execute<'a>(
    client: &Client,
    request: Request,
    current: &'a dyn Fn() -> Result<()>,
    check: &mut dyn FnMut() -> Result<()>,
) -> Result<reqwest::Result<Response<'a>>> {
    Ok(
        wait(|| client.execute(request), check)?.map(|inner| Response {
            inner,
            chunk: Vec::new(),
            read: 0,
            current,
        }),
    )
}

impl Response<'_> {
    pub fn status(&self) -> StatusCode {
        self.inner.status()
    }
    pub fn headers(&self) -> &HeaderMap {
        self.inner.headers()
    }
    // Wait for the first part of the body, which may take as long as the model
    // needs to read the prompt.
    pub fn prepare(&mut self, check: &mut dyn FnMut() -> Result<()>) -> io::Result<()> {
        if self.read < self.chunk.len() {
            return Ok(());
        }
        let next = wait(|| self.inner.chunk(), check)
            .map_err(io::Error::other)?
            .map_err(|e| {
                io::Error::new(
                    if e.is_timeout() {
                        io::ErrorKind::TimedOut
                    } else {
                        io::ErrorKind::ConnectionAborted
                    },
                    "response body",
                )
            })?;
        self.chunk = next.map_or_else(Vec::new, |bytes| bytes.to_vec());
        self.read = 0;
        Ok(())
    }
}

impl Read for Response<'_> {
    fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
        if buffer.is_empty() {
            return Ok(0);
        }
        let current = self.current;
        self.prepare(&mut || current())?;
        let size = (&self.chunk[self.read..]).read(buffer)?;
        self.read += size;
        Ok(size)
    }
}

pub(crate) type Lookup = dyn Fn(&str) -> io::Result<Vec<SocketAddr>> + Send + Sync;

pub(crate) fn system_lookup(name: &str) -> io::Result<Vec<SocketAddr>> {
    Ok((name, 0).to_socket_addrs()?.collect())
}

pub(crate) fn check_addresses(url: &Url, addresses: &[SocketAddr], key: bool) -> Result<()> {
    if addresses.is_empty() || !addresses.iter().all(|addr| internal(addr.ip())) {
        return Err("로컬 모드에서는 루프백과 사설 IP만 허용됩니다.".into());
    }
    check_transport(url, addresses, key)
}

// Look the name up for every new connection, so a server that moved is found
// again. Only addresses that pass the same checks ever reach the connector.
pub(crate) struct Intranet {
    pub url: Url,
    pub authenticated: bool,
    pub lookup: Arc<Lookup>,
}

#[derive(Debug)]
pub(crate) struct Refused(pub String);
impl fmt::Display for Refused {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}
impl std::error::Error for Refused {}

impl Resolve for Intranet {
    fn resolve(&self, name: Name) -> Resolving {
        let (url, key, lookup) = (self.url.clone(), self.authenticated, self.lookup.clone());
        Box::pin(async move {
            let name = name.as_str().to_owned();
            let found = tokio::task::spawn_blocking(move || lookup(&name)).await??;
            check_addresses(&url, &found, key).map_err(Refused)?;
            Ok(Box::new(found.into_iter()) as Addrs)
        })
    }
}
