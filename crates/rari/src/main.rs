use std::{
    env, error, future,
    io::{self, Read, Write},
    path::{Path, PathBuf},
    thread,
    time::Duration,
};

use clap::{Arg, ArgAction, Command};
use rari::{
    error::RariError,
    server::{
        Server,
        config::{Config, Mode},
        image::{ImageConfig, ImageOptimizer, scan_for_image_usage},
        launch::{self, LaunchArgs, LaunchConfig},
    },
    telemetry,
};
use rustls::crypto::{CryptoProvider, aws_lc_rs};
use tokio::{fs, runtime, sync::oneshot, time};
use tracing_subscriber::{EnvFilter, fmt, layer::SubscriberExt, util::SubscriberInitExt};

const EXIT_WITH_PARENT_ENV: &str = "RARI_EXIT_WITH_PARENT";

fn main() -> Result<(), Box<dyn error::Error + Send + Sync>> {
    let matches = cli().get_matches();

    let project_dir = env::current_dir()?;
    let dotenv_result = launch::load_dotenv(&project_dir);

    let runtime = runtime::Builder::new_multi_thread().enable_all().build()?;
    let result = runtime.block_on(run(matches, &project_dir, dotenv_result));
    runtime.shutdown_timeout(Duration::from_secs(1));
    result
}

async fn run(
    matches: clap::ArgMatches,
    project_dir: &Path,
    dotenv_result: Result<bool, dotenvy::Error>,
) -> Result<(), Box<dyn error::Error + Send + Sync>> {
    if let Some(("optimize-images", sub_matches)) = matches.subcommand() {
        init_logging_for_subcommand(sub_matches)?;
        log_dotenv_result(dotenv_result);
        CryptoProvider::install_default(aws_lc_rs::default_provider())
            .map_err(|_| "Failed to install rustls crypto provider")?;
        let dry_run = sub_matches.get_flag("dry-run");
        let config = sub_matches.get_one::<String>("config").map(PathBuf::from);
        return run_optimize_images(dry_run, config).await;
    }

    if let Some(("scan-images", sub_matches)) = matches.subcommand() {
        return run_scan_images(sub_matches);
    }

    let launch = LaunchConfig::from_process_env(
        LaunchArgs::new(
            matches.get_one::<String>("mode").map(String::as_str),
            matches.get_one::<String>("host").map(String::as_str),
            matches.get_one::<u16>("port").copied(),
        ),
        project_dir,
    )?;
    let shutdown_timeout = launch::shutdown_timeout(|name| env::var(name).ok())?;

    init_logging(&matches, launch.mode)?;
    log_dotenv_result(dotenv_result);
    if let Some(platform) = launch.platform {
        tracing::info!("{platform} environment detected");
    }

    CryptoProvider::install_default(aws_lc_rs::default_provider())
        .map_err(|_| "Failed to install rustls crypto provider")?;

    let config = load_configuration(&launch)?;

    apply_v8_flags_from_env();

    telemetry::init();

    let server = Server::new(config).await.map_err(|e| {
        tracing::error!("Failed to create server: {}", e);
        e
    })?;

    let result = serve_until_drained(server, shutdown_timeout).await;
    telemetry::shutdown();
    result.map_err(|e| {
        tracing::error!("Server error: {}", e);
        e
    })?;

    Ok(())
}

async fn serve_until_drained(server: Server, drain_timeout: Duration) -> Result<(), RariError> {
    let (signalled_tx, signalled_rx) = oneshot::channel::<()>();
    let shutdown = async move {
        setup_shutdown_signal().await;
        tracing::info!(
            "Shutdown signal received, draining in-flight requests (timeout {}s)",
            drain_timeout.as_secs()
        );
        let _ = signalled_tx.send(());
    };

    let serve = server.start_with_shutdown(shutdown);
    tokio::pin!(serve);

    let drain_deadline = async {
        match signalled_rx.await {
            Ok(()) => time::sleep(drain_timeout).await,
            Err(_) => future::pending().await,
        }
    };

    tokio::select! {
        result = &mut serve => {
            if result.is_ok() {
                tracing::info!("Server drained and stopped");
            }
            result
        }
        () = drain_deadline => {
            tracing::warn!(
                "Shutdown timeout of {}s elapsed with requests still in flight; exiting",
                drain_timeout.as_secs()
            );
            Ok(())
        }
    }
}

fn log_dotenv_result(result: Result<bool, dotenvy::Error>) {
    match result {
        Ok(true) => tracing::debug!("Loaded environment from .env"),
        Ok(false) => {}
        Err(error) => tracing::warn!("Failed to load .env: {error}"),
    }
}

fn cli() -> Command {
    Command::new("rari")
        .version(env!("CARGO_PKG_VERSION"))
        .about("rari HTTP Server")
        .subcommand_required(false)
        .arg_required_else_help(false)
        .subcommand(
            Command::new("optimize-images")
                .about("Pre-optimize local images for production")
                .arg(
                    Arg::new("verbose")
                        .short('v')
                        .long("verbose")
                        .help("Enable verbose logging")
                        .action(ArgAction::SetTrue),
                )
                .arg(
                    Arg::new("dry-run")
                        .long("dry-run")
                        .help("Preview images that would be optimized without performing writes")
                        .action(ArgAction::SetTrue),
                )
                .arg(
                    Arg::new("config")
                        .long("config")
                        .value_name("FILE")
                        .help("Path to image.json (defaults to dist/server/image.json)"),
                ),
        )
        .subcommand(
            Command::new("scan-images")
                .about("Scan source files for rari Image component usage")
                .arg(
                    Arg::new("src")
                        .long("src")
                        .value_name("DIR")
                        .help("Source directory to scan")
                        .required(true),
                )
                .arg(
                    Arg::new("extra")
                        .long("extra")
                        .value_name("DIR")
                        .help("Additional directory to scan")
                        .action(ArgAction::Append),
                ),
        )
        .arg(
            Arg::new("mode")
                .short('m')
                .long("mode")
                .value_name("MODE")
                .help("Server mode: development or production [default: NODE_ENV, then production when dist/ exists, otherwise development]")
                .value_parser(["development", "dev", "production", "prod"]),
        )
        .arg(
            Arg::new("host")
                .short('H')
                .long("host")
                .value_name("HOST")
                .help("Server host address [default: RARI_HOST, 0.0.0.0 on Railway/Render/Fly, otherwise 127.0.0.1]"),
        )
        .arg(
            Arg::new("port")
                .short('p')
                .long("port")
                .value_name("PORT")
                .help("Server port [default: PORT, otherwise 3000]")
                .value_parser(clap::value_parser!(u16)),
        )
        .arg(
            Arg::new("verbose")
                .short('v')
                .long("verbose")
                .help("Enable verbose logging")
                .action(ArgAction::SetTrue),
        )
        .arg(
            Arg::new("quiet")
                .short('q')
                .long("quiet")
                .help("Reduce log output")
                .action(ArgAction::SetTrue),
        )
}

async fn run_optimize_images(
    dry_run: bool,
    config_path: Option<PathBuf>,
) -> Result<(), Box<dyn error::Error + Send + Sync>> {
    let project_path = env::current_dir()?;

    let image_config_path = match config_path {
        Some(path) if path.is_absolute() => path,
        Some(path) => project_path.join(path),
        None => project_path.join("dist").join("server").join("image.json"),
    };

    let image_config: ImageConfig = if fs::try_exists(&image_config_path).await? {
        let config_content = fs::read_to_string(&image_config_path).await?;
        serde_json::from_str(&config_content)?
    } else {
        return Ok(());
    };

    let has_work =
        !image_config.preoptimize_manifest.is_empty() || !image_config.local_patterns.is_empty();

    if !has_work {
        return Ok(());
    }

    let optimizer = ImageOptimizer::for_production(image_config, &project_path);

    if dry_run {
        tracing::info!("Running in dry-run mode (preview only, no writes)...");
        match optimizer.preoptimize_local_images_preview().await {
            Ok(count) => {
                tracing::info!("[DRY RUN] Would pre-optimize {} image variants", count);
                Ok(())
            }
            Err(e) => {
                tracing::error!("Failed to preview images: {}", e);
                Err(e.into())
            }
        }
    } else {
        match optimizer.preoptimize_local_images().await {
            Ok(count) => {
                if count > 0 {
                    tracing::info!("Successfully pre-optimized {} image variants", count);
                }
                Ok(())
            }
            Err(e) => {
                tracing::error!("Failed to pre-optimize images: {}", e);
                Err(e.into())
            }
        }
    }
}

fn run_scan_images(
    sub_matches: &clap::ArgMatches,
) -> Result<(), Box<dyn error::Error + Send + Sync>> {
    let src_dir = sub_matches
        .get_one::<String>("src")
        .ok_or_else(|| RariError::configuration("Source directory is required".to_string()))?;
    let extra_dirs = sub_matches
        .get_many::<String>("extra")
        .map(|values| values.map(PathBuf::from).collect::<Vec<_>>())
        .unwrap_or_default();

    let manifest = scan_for_image_usage(src_dir, &extra_dirs).map_err(|error| {
        RariError::configuration(format!("Failed to scan for image usage: {error}"))
    })?;

    let mut stdout = io::stdout().lock();
    stdout.write_all(serde_json::to_string(&manifest)?.as_bytes())?;
    stdout.write_all(b"\n")?;
    Ok(())
}

fn init_logging_for_subcommand(matches: &clap::ArgMatches) -> Result<(), RariError> {
    let verbose = matches.get_flag("verbose");

    let default_level = if verbose { "debug" } else { "info" };

    let env_filter = EnvFilter::try_from_default_env()
        .or_else(|_| EnvFilter::try_new(format!("rari={default_level}")))
        .map_err(|e| RariError::configuration(format!("Failed to create log filter: {e}")))?;

    tracing_subscriber::registry()
        .with(env_filter)
        .with(
            fmt::layer()
                .with_target(false)
                .with_thread_ids(false)
                .with_thread_names(false)
                .with_file(false)
                .with_line_number(false)
                .compact(),
        )
        .init();

    Ok(())
}

fn init_logging(matches: &clap::ArgMatches, mode: Mode) -> Result<(), RariError> {
    let verbose = matches.get_flag("verbose");
    let quiet = matches.get_flag("quiet");

    let default_directive = launch::default_log_directive(mode, verbose, quiet);

    let env_filter = EnvFilter::try_from_default_env()
        .or_else(|_| EnvFilter::try_new(default_directive))
        .map_err(|e| RariError::configuration(format!("Failed to create log filter: {e}")))?;

    tracing_subscriber::registry()
        .with(env_filter)
        .with(
            fmt::layer()
                .with_target(true)
                .with_thread_ids(false)
                .with_thread_names(false)
                .with_file(verbose)
                .with_line_number(verbose)
                .compact(),
        )
        .init();

    Ok(())
}

fn load_configuration(launch: &LaunchConfig) -> Result<Config, RariError> {
    let mut config = Config::load_from_env_for_mode(launch.mode)
        .map_err(|e| RariError::configuration(format!("Failed to load configuration: {e}")))?;

    config.server.host.clone_from(&launch.host);
    config.server.port = launch.port;

    validate_configuration(&config)?;

    Ok(config)
}

fn validate_configuration(config: &Config) -> Result<(), RariError> {
    if config.server.port == 0 && config.is_production() {
        return Err(RariError::configuration("Server port cannot be 0".to_string()));
    }

    if config.vite.port == 0 {
        return Err(RariError::configuration("Vite port cannot be 0".to_string()));
    }

    if config.server.port == config.vite.port {
        return Err(RariError::configuration(
            "Server and Vite ports cannot be the same".to_string(),
        ));
    }

    if config.server.host.is_empty() {
        return Err(RariError::configuration("Server host cannot be empty".to_string()));
    }

    Ok(())
}

async fn setup_shutdown_signal() {
    tokio::select! {
        () = stop_requested() => {}
        () = parent_exited() => {}
    }
}

async fn parent_exited() {
    if env::var_os(EXIT_WITH_PARENT_ENV).is_none() {
        return future::pending().await;
    }
    pipe_closed(io::stdin()).await;
}

async fn pipe_closed(mut pipe: impl Read + Send + 'static) {
    let (closed_tx, closed_rx) = oneshot::channel::<()>();
    thread::spawn(move || {
        let _ = io::copy(&mut pipe, &mut io::sink());
        let _ = closed_tx.send(());
    });
    let _ = closed_rx.await;
}

async fn stop_requested() {
    #[cfg(unix)]
    {
        setup_shutdown_signal_unix().await;
    }

    #[cfg(windows)]
    {
        let _ = tokio::signal::ctrl_c().await;
    }
}

#[cfg(unix)]
async fn setup_shutdown_signal_unix() {
    use tokio::signal::unix::{SignalKind, signal};

    let mut sigterm = match signal(SignalKind::terminate()) {
        Ok(sigterm) => sigterm,
        Err(error) => {
            tracing::error!("Failed to create SIGTERM handler: {error}");
            future::pending::<()>().await;
            return;
        }
    };

    let mut sigint = match signal(SignalKind::interrupt()) {
        Ok(sigint) => sigint,
        Err(error) => {
            tracing::error!("Failed to create SIGINT handler: {error}");
            sigterm.recv().await;
            return;
        }
    };

    tokio::select! {
        _ = sigterm.recv() => {}
        _ = sigint.recv() => {}
    }
}

fn apply_v8_flags_from_env() {
    let Ok(flags) = env::var("RARI_V8_FLAGS") else {
        return;
    };
    let mut args = vec![String::new()];
    args.extend(flags.split_whitespace().map(str::to_string));
    let unrecognized = deno_core::v8_set_flags(args);
    if unrecognized.len() > 1 {
        tracing::warn!("Unrecognized V8 flags in RARI_V8_FLAGS: {:?}", &unrecognized[1..]);
    }
}

#[cfg(test)]
#[expect(clippy::expect_used)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn the_parent_counts_as_gone_only_once_its_pipe_closes() {
        let (reader, writer) = io::pipe().expect("pipe");
        let closed = pipe_closed(reader);
        tokio::pin!(closed);

        assert!(time::timeout(Duration::from_millis(100), &mut closed).await.is_err());

        drop(writer);
        time::timeout(Duration::from_secs(5), closed).await.expect("closed pipe is noticed");
    }
}
