use std::{env, path::Path, time::Duration};

use crate::{error::RariError, server::config::Mode};

pub const DEFAULT_PORT: u16 = 3000;
pub const DEFAULT_SHUTDOWN_TIMEOUT: Duration = Duration::from_secs(30);

const LOOPBACK_HOST: &str = "127.0.0.1";
const ALL_INTERFACES_HOST: &str = "0.0.0.0";

const PLATFORMS: [(&str, [&str; 3]); 3] = [
    ("Railway", ["RAILWAY_ENVIRONMENT", "RAILWAY_PROJECT_ID", "RAILWAY_SERVICE_ID"]),
    ("Render", ["RENDER", "RENDER_SERVICE_ID", "RENDER_SERVICE_NAME"]),
    ("Fly.io", ["FLY_APP_NAME", "FLY_MACHINE_ID", "FLY_ALLOC_ID"]),
];

#[derive(Debug, Clone, Copy, Default)]
#[non_exhaustive]
pub struct LaunchArgs<'a> {
    pub mode: Option<&'a str>,
    pub host: Option<&'a str>,
    pub port: Option<u16>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
#[non_exhaustive]
pub struct LaunchConfig {
    pub mode: Mode,
    pub host: String,
    pub port: u16,
    pub platform: Option<&'static str>,
}

impl<'a> LaunchArgs<'a> {
    pub const fn new(mode: Option<&'a str>, host: Option<&'a str>, port: Option<u16>) -> Self {
        Self { mode, host, port }
    }
}

impl LaunchConfig {
    pub fn resolve<F>(args: LaunchArgs<'_>, env: F, project_dir: &Path) -> Result<Self, RariError>
    where
        F: Fn(&str) -> Option<String>,
    {
        let lookup = |name: &str| env(name).filter(|value| !value.is_empty());
        let platform = detect_platform(&lookup);

        let mode = match args.mode {
            Some(flag) => parse_mode(flag)
                .ok_or_else(|| RariError::configuration(format!("Invalid mode: {flag}")))?,
            None => lookup("NODE_ENV")
                .as_deref()
                .and_then(parse_mode)
                .unwrap_or_else(|| default_mode(project_dir)),
        };

        let port = match args.port {
            Some(port) => port,
            None => match lookup("PORT") {
                Some(value) => value.trim().parse().map_err(|_| {
                    RariError::configuration(format!("Invalid PORT value: {value}"))
                })?,
                None => DEFAULT_PORT,
            },
        };

        let host =
            args.host.map(str::to_string).or_else(|| lookup("RARI_HOST")).unwrap_or_else(|| {
                if platform.is_some() { ALL_INTERFACES_HOST } else { LOOPBACK_HOST }.to_string()
            });

        Ok(Self { mode, host, port, platform })
    }

    pub fn from_process_env(args: LaunchArgs<'_>, project_dir: &Path) -> Result<Self, RariError> {
        Self::resolve(args, |name| env::var(name).ok(), project_dir)
    }
}

pub fn parse_mode(value: &str) -> Option<Mode> {
    match value.trim().to_ascii_lowercase().as_str() {
        "development" | "dev" => Some(Mode::Development),
        "production" | "prod" => Some(Mode::Production),
        _ => None,
    }
}

fn default_mode(project_dir: &Path) -> Mode {
    if project_dir.join("dist").is_dir() { Mode::Production } else { Mode::Development }
}

fn detect_platform(lookup: &impl Fn(&str) -> Option<String>) -> Option<&'static str> {
    PLATFORMS
        .iter()
        .find(|(_, vars)| vars.iter().any(|name| lookup(name).is_some()))
        .map(|(name, _)| *name)
}

pub fn default_log_directive(mode: Mode, verbose: bool, quiet: bool) -> &'static str {
    if verbose {
        "rari=debug"
    } else if quiet {
        "rari=warn"
    } else if mode == Mode::Production {
        "error"
    } else {
        "rari=info"
    }
}

pub fn shutdown_timeout<F>(env: F) -> Result<Duration, RariError>
where
    F: Fn(&str) -> Option<String>,
{
    match env("RARI_SHUTDOWN_TIMEOUT").filter(|value| !value.is_empty()) {
        Some(value) => value.trim().parse::<u64>().map(Duration::from_secs).map_err(|_| {
            RariError::configuration(format!(
                "Invalid RARI_SHUTDOWN_TIMEOUT value: {value} (expected whole seconds)"
            ))
        }),
        None => Ok(DEFAULT_SHUTDOWN_TIMEOUT),
    }
}

pub fn load_dotenv(project_dir: &Path) -> Result<bool, dotenvy::Error> {
    let path = project_dir.join(".env");
    if !path.is_file() {
        return Ok(false);
    }
    dotenvy::from_path(&path).map(|()| true)
}

#[cfg(test)]
#[expect(clippy::expect_used)]
mod tests {
    use std::{fs, path::PathBuf};

    use rustc_hash::FxHashMap;
    use uuid::Uuid;

    use super::*;

    struct TestDir(PathBuf);

    impl TestDir {
        fn path(&self) -> &Path {
            &self.0
        }
    }

    impl Drop for TestDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn env_of(pairs: &[(&str, &str)]) -> impl Fn(&str) -> Option<String> {
        let map: FxHashMap<String, String> =
            pairs.iter().map(|(k, v)| ((*k).to_string(), (*v).to_string())).collect();
        move |name| map.get(name).cloned()
    }

    fn empty_dir() -> TestDir {
        let dir = env::temp_dir().join(format!("rari-launch-{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).expect("create temp dir");
        TestDir(dir)
    }

    fn built_dir() -> TestDir {
        let dir = empty_dir();
        fs::create_dir(dir.path().join("dist")).expect("create dist");
        dir
    }

    fn resolve(args: LaunchArgs<'_>, env: &[(&str, &str)], dir: &Path) -> LaunchConfig {
        LaunchConfig::resolve(args, env_of(env), dir).expect("resolve")
    }

    #[test]
    fn defaults_without_build_output() {
        let dir = empty_dir();
        let config = resolve(LaunchArgs::default(), &[], dir.path());
        assert_eq!(
            config,
            LaunchConfig {
                mode: Mode::Development,
                host: "127.0.0.1".to_string(),
                port: 3000,
                platform: None,
            }
        );
    }

    #[test]
    fn built_project_defaults_to_production() {
        let dir = built_dir();
        assert_eq!(resolve(LaunchArgs::default(), &[], dir.path()).mode, Mode::Production);
    }

    #[test]
    fn mode_flag_beats_node_env_and_dist() {
        let dir = built_dir();
        let args = LaunchArgs { mode: Some("dev"), ..LaunchArgs::default() };
        let config = resolve(args, &[("NODE_ENV", "production")], dir.path());
        assert_eq!(config.mode, Mode::Development);
    }

    #[test]
    fn node_env_beats_dist() {
        let dir = built_dir();
        let config = resolve(LaunchArgs::default(), &[("NODE_ENV", "development")], dir.path());
        assert_eq!(config.mode, Mode::Development);
    }

    #[test]
    fn unknown_node_env_falls_back_to_dist_check() {
        let dir = built_dir();
        let config = resolve(LaunchArgs::default(), &[("NODE_ENV", "test")], dir.path());
        assert_eq!(config.mode, Mode::Production);
    }

    #[test]
    fn invalid_mode_flag_is_an_error() {
        let dir = empty_dir();
        let args = LaunchArgs { mode: Some("staging"), ..LaunchArgs::default() };
        assert!(LaunchConfig::resolve(args, env_of(&[]), dir.path()).is_err());
    }

    #[test]
    fn port_precedence() {
        let dir = empty_dir();
        let env = [("PORT", "4000")];

        let flag = LaunchArgs { port: Some(7000), ..LaunchArgs::default() };
        assert_eq!(resolve(flag, &env, dir.path()).port, 7000);
        assert_eq!(resolve(LaunchArgs::default(), &env, dir.path()).port, 4000);
    }

    #[test]
    fn empty_env_values_are_ignored() {
        let dir = empty_dir();
        let env = [("PORT", ""), ("RARI_HOST", "")];
        let config = resolve(LaunchArgs::default(), &env, dir.path());
        assert_eq!(config.port, 3000);
        assert_eq!(config.host, "127.0.0.1");
    }

    #[test]
    fn invalid_port_env_is_an_error() {
        let dir = empty_dir();
        let err =
            LaunchConfig::resolve(LaunchArgs::default(), env_of(&[("PORT", "abc")]), dir.path())
                .expect_err("invalid port");
        assert!(err.to_string().contains("PORT"));
    }

    #[test]
    fn host_precedence() {
        let dir = empty_dir();
        let env = [("RARI_HOST", "10.0.0.1"), ("FLY_APP_NAME", "app")];

        let flag = LaunchArgs { host: Some("10.0.0.9"), ..LaunchArgs::default() };
        assert_eq!(resolve(flag, &env, dir.path()).host, "10.0.0.9");
        assert_eq!(resolve(LaunchArgs::default(), &env, dir.path()).host, "10.0.0.1");
        assert_eq!(resolve(LaunchArgs::default(), &env[1..], dir.path()).host, "0.0.0.0");
    }

    #[test]
    fn ignores_generic_host_variable() {
        let dir = empty_dir();
        let config = resolve(LaunchArgs::default(), &[("HOST", "my-laptop.local")], dir.path());
        assert_eq!(config.host, "127.0.0.1");
    }

    #[test]
    fn detects_platforms() {
        let dir = empty_dir();
        for (var, name) in
            [("RAILWAY_ENVIRONMENT", "Railway"), ("RENDER", "Render"), ("FLY_MACHINE_ID", "Fly.io")]
        {
            let config = resolve(LaunchArgs::default(), &[(var, "1")], dir.path());
            assert_eq!(config.platform, Some(name));
            assert_eq!(config.host, "0.0.0.0");
        }
    }

    #[test]
    fn log_directive_defaults() {
        assert_eq!(default_log_directive(Mode::Production, false, false), "error");
        assert_eq!(default_log_directive(Mode::Development, false, false), "rari=info");
        assert_eq!(default_log_directive(Mode::Production, true, false), "rari=debug");
        assert_eq!(default_log_directive(Mode::Production, false, true), "rari=warn");
    }

    #[test]
    fn shutdown_timeout_parsing() {
        assert_eq!(shutdown_timeout(env_of(&[])).expect("default"), DEFAULT_SHUTDOWN_TIMEOUT);
        assert_eq!(
            shutdown_timeout(env_of(&[("RARI_SHUTDOWN_TIMEOUT", "5")])).expect("parsed"),
            Duration::from_secs(5)
        );
        assert!(shutdown_timeout(env_of(&[("RARI_SHUTDOWN_TIMEOUT", "soon")])).is_err());
    }

    #[test]
    fn dotenv_never_overrides_existing_values() {
        let dir = empty_dir();
        let key = "RARI_LAUNCH_TEST_DOTENV_KEY";
        let fresh = "RARI_LAUNCH_TEST_DOTENV_FRESH";
        fs::write(dir.path().join(".env"), format!("{key}=from-file\n{fresh}=loaded\n"))
            .expect("write .env");

        unsafe { env::set_var(key, "from-process") };
        assert!(load_dotenv(dir.path()).expect("load"));
        assert_eq!(env::var(key).as_deref(), Ok("from-process"));
        assert_eq!(env::var(fresh).as_deref(), Ok("loaded"));

        assert!(!load_dotenv(empty_dir().path()).expect("missing file"));
    }
}
