mod bridge;
mod capture;
mod limit;
mod manager;
mod runtime;
mod socket;

use std::collections::BTreeMap;
use std::fs;
use std::path::PathBuf;
use std::process::ExitCode;

use anyhow::{Context, bail};
use wasmtime_wasi_http::io::TokioIo;

use crate::runtime::{Mode, Sidecar, SidecarConfig};

#[derive(Debug)]
struct SharedArgs {
    control_socket: PathBuf,
    control_token: String,
    epoch_ms: u64,
}

#[derive(Debug)]
enum RunMode {
    Single {
        socket: PathBuf,
        config: SidecarConfig,
    },
    Shared(SharedArgs),
}

#[derive(Debug)]
struct Args {
    mode: RunMode,
}

fn usage() -> &'static str {
    "shared sidecar:\n\
     \x20 hobwork-wasm-runtime --control-socket PATH --control-token TOKEN [--epoch-ms N]\n\
     single instance:\n\
     \x20 hobwork-wasm-runtime --socket PATH --component PATH --bridge PATH --bridge-token TOKEN\n\
     \x20   [--token TOKEN] [--mode handler|app] [--memory-mb N] [--cpu-ms N] [--fuel N]\n\
     \x20   [--epoch-ms N] [--invoke-timeout-ms N]\n\
     \x20   [--max-response-bytes N] [--env-json JSON | --env-file PATH]"
}

fn parse_args() -> anyhow::Result<Args> {
    parse_args_from(std::env::args().skip(1))
}

fn parse_args_from(args: impl IntoIterator<Item = String>) -> anyhow::Result<Args> {
    let mut iter = args.into_iter();
    let mut socket: Option<PathBuf> = None;
    let mut control_socket: Option<PathBuf> = None;
    let mut control_token: Option<String> = None;
    let mut component: Option<PathBuf> = None;
    let mut bridge: Option<PathBuf> = None;
    let mut bridge_token: Option<String> = None;
    let mut token: Option<String> = None;
    let mut mode = Mode::Handler;
    let mut memory_mb: usize = 256;
    let mut epoch_ms: u64 = 10;
    let mut cpu_ms: u64 = 30_000;
    let mut fuel: Option<u64> = None;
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
            "--control-socket" => control_socket = Some(PathBuf::from(value("--control-socket")?)),
            "--control-token" => control_token = Some(value("--control-token")?),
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

    if control_socket.is_some() || control_token.is_some() {
        let mixed = socket.is_some()
            || component.is_some()
            || bridge.is_some()
            || bridge_token.is_some()
            || token.is_some()
            || env_json.is_some()
            || env_file.is_some();
        if mixed {
            bail!("--control-socket cannot be combined with single-instance flags");
        }
        let control_socket =
            control_socket.ok_or_else(|| anyhow::anyhow!("--control-socket is required"))?;
        let control_token =
            control_token.ok_or_else(|| anyhow::anyhow!("--control-token is required"))?;
        if control_token.is_empty() {
            bail!("--control-token must not be empty");
        }
        return Ok(Args {
            mode: RunMode::Shared(SharedArgs {
                control_socket,
                control_token,
                epoch_ms,
            }),
        });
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
        mode: RunMode::Single {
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
                env,
                invoke_timeout_ms,
                max_response_bytes,
            },
        },
    })
}

pub(crate) async fn wait_for_shutdown() {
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

async fn serve_single(socket: PathBuf, config: SidecarConfig) -> anyhow::Result<()> {
    let sidecar = std::sync::Arc::new(Sidecar::new(config).await?);
    let listener = socket::bind_listener(&socket)?;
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
    let _ = fs::remove_file(&socket);
    Ok(())
}

async fn serve(args: Args) -> anyhow::Result<()> {
    match args.mode {
        RunMode::Single { socket, config } => serve_single(socket, config).await,
        RunMode::Shared(shared) => {
            manager::serve(shared.control_socket, shared.control_token, shared.epoch_ms).await
        }
    }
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

    fn single(parsed: Args) -> (PathBuf, SidecarConfig) {
        match parsed.mode {
            RunMode::Single { socket, config } => (socket, config),
            RunMode::Shared(_) => panic!("expected single-instance mode"),
        }
    }

    #[test]
    fn parses_handler_server_flags_and_env_json() {
        let (socket, config) = single(
            args(&[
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
                "--invoke-timeout-ms",
                "2000",
                "--max-response-bytes",
                "65536",
                "--env-json",
                r#"{"API_KEY":"GONDOLIN_SECRET_test"}"#,
            ])
            .unwrap(),
        );
        assert_eq!(socket, PathBuf::from("/tmp/sidecar.sock"));
        assert_eq!(config.component, PathBuf::from("/app/handler.wasm"));
        assert_eq!(config.bridge, PathBuf::from("/tmp/bridge.sock"));
        assert_eq!(config.bridge_token, "bridge");
        assert_eq!(config.token.as_deref(), Some("runner"));
        assert!(matches!(config.mode, Mode::Handler));
        assert_eq!(config.memory_mb, 128);
        assert_eq!(config.epoch_ms, 5);
        assert_eq!(config.cpu_ms, 250);
        assert_eq!(config.fuel, Some(1_000_000));
        assert_eq!(config.invoke_timeout_ms, 2000);
        assert_eq!(config.max_response_bytes, 65536);
        assert_eq!(
            config.env.get("API_KEY").map(String::as_str),
            Some("GONDOLIN_SECRET_test")
        );
    }

    #[test]
    fn parses_shared_control_mode() {
        let parsed = args(&[
            "--control-socket",
            "/tmp/control.sock",
            "--control-token",
            "secret",
            "--epoch-ms",
            "20",
        ])
        .unwrap();
        match parsed.mode {
            RunMode::Shared(shared) => {
                assert_eq!(shared.control_socket, PathBuf::from("/tmp/control.sock"));
                assert_eq!(shared.control_token, "secret");
                assert_eq!(shared.epoch_ms, 20);
            }
            RunMode::Single { .. } => panic!("expected shared mode"),
        }
        let mixed = args(&[
            "--control-socket",
            "c",
            "--control-token",
            "t",
            "--component",
            "x",
        ])
        .unwrap_err()
        .to_string();
        assert!(mixed.contains("cannot be combined"), "{mixed}");
        let missing = args(&["--control-socket", "c"]).unwrap_err().to_string();
        assert!(missing.contains("--control-token is required"), "{missing}");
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
        let (_, config) = single(
            args(&[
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
            .unwrap(),
        );
        let _ = fs::remove_file(&path);
        assert!(matches!(config.mode, Mode::Handler));
        assert_eq!(
            config.env.get("HOBWORK_HANDLERS").map(String::as_str),
            Some(r#"["src/a.ts"]"#)
        );
        assert_eq!(config.memory_mb, 256);
    }
}
