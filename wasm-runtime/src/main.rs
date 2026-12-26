mod bridge;
mod capture;
mod runtime;

use std::collections::BTreeMap;
use std::fs;
use std::os::unix::fs::FileTypeExt;
use std::path::PathBuf;
use std::process::ExitCode;

use anyhow::{Context, bail};
use tokio::net::UnixListener;
use wasmtime_wasi_http::io::TokioIo;

use crate::runtime::{Mode, Sidecar, SidecarConfig};

#[derive(Debug)]
struct Args {
    config: SidecarConfig,
    socket: PathBuf,
}

fn usage() -> &'static str {
    "hobwork-wasm-runtime --socket PATH --component PATH --bridge PATH --bridge-token TOKEN\n\
     \x20 [--token TOKEN] [--mode handler|app] [--memory-mb N] [--cpu-ms N] [--fuel N]\n\
     \x20 [--epoch-ms N] [--max-concurrency N] [--invoke-timeout-ms N]\n\
     \x20 [--max-response-bytes N] [--env-json JSON | --env-file PATH]"
}

fn parse_args() -> anyhow::Result<Args> {
    parse_args_from(std::env::args().skip(1))
}

fn parse_args_from(args: impl IntoIterator<Item = String>) -> anyhow::Result<Args> {
    let mut iter = args.into_iter();
    let mut socket: Option<PathBuf> = None;
    let mut component: Option<PathBuf> = None;
    let mut bridge: Option<PathBuf> = None;
    let mut bridge_token: Option<String> = None;
    let mut token: Option<String> = None;
    let mut mode = Mode::Handler;
    let mut memory_mb: usize = 256;
    let mut epoch_ms: u64 = 10;
    let mut cpu_ms: u64 = 30_000;
    let mut fuel: Option<u64> = None;
    let mut max_concurrency: usize = 8;
    let mut invoke_timeout_ms: u64 = 300_000;
    let mut max_response_bytes: usize = 64 * 1024 * 1024;
    let mut env_json: Option<String> = None;
    let mut env_file: Option<PathBuf> = None;

    while let Some(arg) = iter.next() {
        let mut value = |name: &str| -> anyhow::Result<String> {
            iter.next()
                .ok_or_else(|| anyhow::anyhow!("{name} needs a value"))
        };
        match arg.as_str() {
            "--help" | "-h" => {
                println!("{}", usage());
                std::process::exit(0);
            }
            "--socket" => socket = Some(PathBuf::from(value("--socket")?)),
            "--component" => component = Some(PathBuf::from(value("--component")?)),
            "--bridge" => bridge = Some(PathBuf::from(value("--bridge")?)),
            "--bridge-token" => bridge_token = Some(value("--bridge-token")?),
            "--token" => token = Some(value("--token")?),
            "--mode" => {
                let raw = value("--mode")?;
                mode = match raw.as_str() {
                    "handler" => Mode::Handler,
                    "app" => Mode::App,
                    _ => bail!("--mode must be \"handler\" or \"app\""),
                };
            }
            "--memory-mb" => {
                memory_mb = value("--memory-mb")?
                    .parse()
                    .context("--memory-mb must be an integer")?
            }
            "--epoch-ms" => {
                epoch_ms = value("--epoch-ms")?
                    .parse()
                    .context("--epoch-ms must be an integer")?
            }
            "--cpu-ms" => {
                cpu_ms = value("--cpu-ms")?
                    .parse()
                    .context("--cpu-ms must be an integer")?
            }
            "--fuel" => {
                fuel = Some(
                    value("--fuel")?
                        .parse()
                        .context("--fuel must be an integer")?,
                )
            }
            "--max-concurrency" => {
                max_concurrency = value("--max-concurrency")?
                    .parse()
                    .context("--max-concurrency must be an integer")?
            }
            "--invoke-timeout-ms" => {
                invoke_timeout_ms = value("--invoke-timeout-ms")?
                    .parse()
                    .context("--invoke-timeout-ms must be an integer")?
            }
            "--max-response-bytes" => {
                max_response_bytes = value("--max-response-bytes")?
                    .parse()
                    .context("--max-response-bytes must be an integer")?
            }
            "--env-json" => env_json = Some(value("--env-json")?),
            "--env-file" => env_file = Some(PathBuf::from(value("--env-file")?)),
            other => bail!("unknown argument \"{other}\"\n{}", usage()),
        }
    }

    let env: BTreeMap<String, String> = match (env_json, env_file) {
        (Some(raw), None) => {
            serde_json::from_str(&raw).context("--env-json must be a JSON object of strings")?
        }
        (None, Some(path)) => {
            let raw = fs::read_to_string(&path)
                .with_context(|| format!("reading env file {}", path.display()))?;
            serde_json::from_str(&raw)
                .context("--env-file must contain a JSON object of strings")?
        }
        (Some(_), Some(_)) => bail!("pass only one of --env-json or --env-file"),
        (None, None) => BTreeMap::new(),
    };

    Ok(Args {
        socket: socket.ok_or_else(|| anyhow::anyhow!("--socket is required"))?,
        config: SidecarConfig {
            component: component.ok_or_else(|| anyhow::anyhow!("--component is required"))?,
            bridge: bridge.ok_or_else(|| anyhow::anyhow!("--bridge is required"))?,
            bridge_token: bridge_token
                .ok_or_else(|| anyhow::anyhow!("--bridge-token is required"))?,
            token,
            mode,
            memory_mb,
            epoch_ms,
            cpu_ms,
            fuel,
            max_concurrency,
            env,
            invoke_timeout_ms,
            max_response_bytes,
        },
    })
}

async fn wait_for_shutdown() {
    use tokio::signal::unix::{SignalKind, signal};
    let mut terminate = match signal(SignalKind::terminate()) {
        Ok(signal) => signal,
        Err(_) => return,
    };
    let mut interrupt = match signal(SignalKind::interrupt()) {
        Ok(signal) => signal,
        Err(_) => return,
    };
    tokio::select! {
        _ = terminate.recv() => {}
        _ = interrupt.recv() => {}
    }
}

async fn serve(args: Args) -> anyhow::Result<()> {
    let sidecar = std::sync::Arc::new(Sidecar::new(args.config).await?);
    if let Some(parent) = args.socket.parent() {
        fs::create_dir_all(parent)
            .with_context(|| format!("creating socket directory {}", parent.display()))?;
    }
    match fs::symlink_metadata(&args.socket) {
        Ok(meta) if meta.file_type().is_socket() => {
            let _ = fs::remove_file(&args.socket);
        }
        Ok(_) => bail!(
            "socket path {} already exists and is not a socket",
            args.socket.display()
        ),
        Err(_) => {}
    }
    let listener = UnixListener::bind(&args.socket)
        .with_context(|| format!("binding sidecar socket {}", args.socket.display()))?;
    let shutdown = wait_for_shutdown();
    tokio::pin!(shutdown);
    loop {
        tokio::select! {
            _ = &mut shutdown => break,
            accepted = listener.accept() => {
                let (stream, _) = match accepted {
                    Ok(value) => value,
                    Err(err) => {
                        eprintln!("hobwork-wasm-runtime: accept failed: {err}");
                        continue;
                    }
                };
                let sidecar = sidecar.clone();
                tokio::spawn(async move {
                    let service = hyper::service::service_fn(move |req| {
                        let sidecar = sidecar.clone();
                        async move { Ok::<_, std::convert::Infallible>(sidecar.handle(req).await) }
                    });
                    let _ = hyper::server::conn::http1::Builder::new()
                        .keep_alive(true)
                        .serve_connection(TokioIo::new(stream), service)
                        .await;
                });
            }
        }
    }
    let _ = fs::remove_file(&args.socket);
    Ok(())
}

#[tokio::main]
async fn main() -> ExitCode {
    let args = match parse_args() {
        Ok(args) => args,
        Err(err) => {
            eprintln!("hobwork-wasm-runtime: {err:#}");
            return ExitCode::from(2);
        }
    };
    match serve(args).await {
        Ok(()) => ExitCode::SUCCESS,
        Err(err) => {
            eprintln!("hobwork-wasm-runtime: {err:#}");
            ExitCode::from(1)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn args(values: &[&str]) -> anyhow::Result<Args> {
        parse_args_from(values.iter().map(|value| (*value).to_owned()))
    }

    #[test]
    fn parses_handler_server_flags_and_env_json() {
        let parsed = args(&[
            "--socket",
            "/tmp/sidecar.sock",
            "--component",
            "/app/handler.wasm",
            "--bridge",
            "/tmp/bridge.sock",
            "--bridge-token",
            "bridge",
            "--token",
            "runner",
            "--mode",
            "handler",
            "--memory-mb",
            "128",
            "--epoch-ms",
            "5",
            "--cpu-ms",
            "250",
            "--fuel",
            "1000000",
            "--max-concurrency",
            "4",
            "--invoke-timeout-ms",
            "2000",
            "--max-response-bytes",
            "65536",
            "--env-json",
            r#"{"API_KEY":"GONDOLIN_SECRET_test"}"#,
        ])
        .unwrap();
        assert_eq!(parsed.socket, PathBuf::from("/tmp/sidecar.sock"));
        assert_eq!(parsed.config.component, PathBuf::from("/app/handler.wasm"));
        assert_eq!(parsed.config.bridge, PathBuf::from("/tmp/bridge.sock"));
        assert_eq!(parsed.config.bridge_token, "bridge");
        assert_eq!(parsed.config.token.as_deref(), Some("runner"));
        assert!(matches!(parsed.config.mode, Mode::Handler));
        assert_eq!(parsed.config.memory_mb, 128);
        assert_eq!(parsed.config.epoch_ms, 5);
        assert_eq!(parsed.config.cpu_ms, 250);
        assert_eq!(parsed.config.fuel, Some(1_000_000));
        assert_eq!(parsed.config.max_concurrency, 4);
        assert_eq!(parsed.config.invoke_timeout_ms, 2000);
        assert_eq!(parsed.config.max_response_bytes, 65536);
        assert_eq!(
            parsed.config.env.get("API_KEY").map(String::as_str),
            Some("GONDOLIN_SECRET_test")
        );
    }

    #[test]
    fn rejects_missing_required_flags_and_bad_values() {
        let missing_socket = args(&[]).unwrap_err().to_string();
        assert!(
            missing_socket.contains("--socket is required"),
            "{missing_socket}"
        );
        let missing_token = args(&[
            "--socket",
            "s",
            "--component",
            "c",
            "--bridge",
            "b",
            "--bridge-token",
            "t",
            "--token",
        ])
        .unwrap_err()
        .to_string();
        assert!(
            missing_token.contains("--token needs a value"),
            "{missing_token}"
        );
        let bad_mode = args(&[
            "--socket",
            "s",
            "--component",
            "c",
            "--bridge",
            "b",
            "--bridge-token",
            "t",
            "--mode",
            "worker",
        ])
        .unwrap_err()
        .to_string();
        assert!(bad_mode.contains("--mode must be"), "{bad_mode}");
        let bad_number = args(&[
            "--socket",
            "s",
            "--component",
            "c",
            "--bridge",
            "b",
            "--bridge-token",
            "t",
            "--cpu-ms",
            "fast",
        ])
        .unwrap_err()
        .to_string();
        assert!(
            bad_number.contains("--cpu-ms must be an integer"),
            "{bad_number}"
        );
        let both_env = args(&[
            "--socket",
            "s",
            "--component",
            "c",
            "--bridge",
            "b",
            "--bridge-token",
            "t",
            "--env-json",
            "{}",
            "--env-file",
            "/tmp/env.json",
        ])
        .unwrap_err()
        .to_string();
        assert!(
            both_env.contains("pass only one of --env-json or --env-file"),
            "{both_env}"
        );
        let unknown = args(&["--nope"]).unwrap_err().to_string();
        assert!(unknown.contains("unknown argument \"--nope\""), "{unknown}");
    }

    #[test]
    fn reads_env_from_a_file_and_defaults_to_handler_mode() {
        let path =
            std::env::temp_dir().join(format!("hobwork-wasm-env-{}.json", std::process::id()));
        fs::write(&path, r#"{"HOBWORK_HANDLERS":"[\"src/a.ts\"]"}"#).unwrap();
        let parsed = args(&[
            "--socket",
            "s",
            "--component",
            "c",
            "--bridge",
            "b",
            "--bridge-token",
            "t",
            "--env-file",
            path.to_str().unwrap(),
        ])
        .unwrap();
        let _ = fs::remove_file(&path);
        assert!(matches!(parsed.config.mode, Mode::Handler));
        assert_eq!(
            parsed
                .config
                .env
                .get("HOBWORK_HANDLERS")
                .map(String::as_str),
            Some(r#"["src/a.ts"]"#)
        );
        assert_eq!(parsed.config.memory_mb, 256);
        assert_eq!(parsed.config.max_concurrency, 8);
    }
}
