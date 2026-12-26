// WASI stdout/stderr capture for a single component store.
//
// The sidecar's own stdout/stderr is the runtime's output pipe (the host reads
// it as runtime logs). Guest writes are line-buffered per store and flushed
// under a process-wide lock so two concurrent invocations never interleave
// bytes in the middle of a line.
use std::io::Write;
use std::pin::Pin;
use std::sync::{Arc, Mutex, OnceLock};
use std::task::{Context, Poll};

use base64::Engine as _;
use tokio::io::{self, AsyncWrite};
use wasmtime_wasi::cli::{IsTerminal, StdoutStream};

static OUTPUT_LOCK: OnceLock<Mutex<()>> = OnceLock::new();

fn output_lock() -> &'static Mutex<()> {
    OUTPUT_LOCK.get_or_init(|| Mutex::new(()))
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum StreamKind {
    Stdout,
    Stderr,
}

struct LineCapture {
    kind: StreamKind,
    // Shared sidecar output is framed with the instance it belongs to, so the
    // host can route each line to the right runtime log.
    instance: Option<Arc<str>>,
    buffer: Mutex<Vec<u8>>,
}

impl LineCapture {
    fn new(kind: StreamKind, instance: Option<Arc<str>>) -> Arc<Self> {
        Arc::new(Self {
            kind,
            instance,
            buffer: Mutex::new(Vec::new()),
        })
    }

    fn write(&self, bytes: &[u8]) {
        if bytes.is_empty() {
            return;
        }
        let mut buffer = self.buffer.lock().unwrap();
        buffer.extend_from_slice(bytes);
        while let Some(index) = buffer.iter().position(|byte| *byte == b'\n') {
            let line: Vec<u8> = buffer.drain(..=index).collect();
            self.emit(&line);
        }
    }

    fn flush_remainder(&self) {
        let mut buffer = self.buffer.lock().unwrap();
        if buffer.is_empty() {
            return;
        }
        let line: Vec<u8> = buffer.drain(..).collect();
        drop(buffer);
        self.emit(&line);
    }

    fn emit(&self, bytes: &[u8]) {
        let _guard = output_lock().lock().unwrap();
        if let Some(instance) = &self.instance {
            let stream = match self.kind {
                StreamKind::Stdout => "stdout",
                StreamKind::Stderr => "stderr",
            };
            let encoded = base64::engine::general_purpose::STANDARD.encode(bytes);
            let line = serde_json::json!({
                "type": "output",
                "instance": instance.as_ref(),
                "stream": stream,
                "data": encoded,
            });
            let mut out = std::io::stdout().lock();
            let _ = writeln!(out, "{line}");
            let _ = out.flush();
            return;
        }
        match self.kind {
            StreamKind::Stdout => {
                let mut out = std::io::stdout().lock();
                let _ = out.write_all(bytes);
                let _ = out.flush();
            }
            StreamKind::Stderr => {
                let mut out = std::io::stderr().lock();
                let _ = out.write_all(bytes);
                let _ = out.flush();
            }
        }
    }
}

#[derive(Clone)]
pub struct CaptureStream {
    capture: Arc<LineCapture>,
}

impl CaptureStream {
    pub fn new(kind: StreamKind, instance: Option<Arc<str>>) -> Self {
        Self {
            capture: LineCapture::new(kind, instance),
        }
    }

    pub fn flush(&self) {
        self.capture.flush_remainder();
    }
}

impl IsTerminal for CaptureStream {
    fn is_terminal(&self) -> bool {
        false
    }
}

struct CaptureWriter {
    capture: Arc<LineCapture>,
}

impl AsyncWrite for CaptureWriter {
    fn poll_write(
        self: Pin<&mut Self>,
        _cx: &mut Context<'_>,
        buf: &[u8],
    ) -> Poll<io::Result<usize>> {
        self.capture.write(buf);
        Poll::Ready(Ok(buf.len()))
    }

    fn poll_flush(self: Pin<&mut Self>, _cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Poll::Ready(Ok(()))
    }

    fn poll_shutdown(self: Pin<&mut Self>, _cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        self.capture.flush_remainder();
        Poll::Ready(Ok(()))
    }
}

impl StdoutStream for CaptureStream {
    fn async_stream(&self) -> Box<dyn AsyncWrite + Send + Sync> {
        Box::new(CaptureWriter {
            capture: Arc::clone(&self.capture),
        })
    }
}
