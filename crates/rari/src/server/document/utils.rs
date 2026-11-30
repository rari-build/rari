use std::{path::PathBuf, sync::LazyLock};

use dashmap::DashMap;
use tokio::fs;

use crate::{
    rendering::html_shell::{
        RscHtmlRenderer, inject_head_tags_into, starts_with_ignore_ascii_case,
    },
    server::config::Config,
};

static CLIENT_HEADS: LazyLock<DashMap<PathBuf, String>> = LazyLock::new(DashMap::new);

async fn load_client_head(config: &Config) -> Option<String> {
    if config.is_development() {
        return Some(RscHtmlRenderer::generate_dev_client_head(
            &config.vite.host,
            config.vite.port,
        ));
    }

    let path = config.public_dir().join("rari-client-head.html");
    if config.is_production()
        && let Some(cached) = CLIENT_HEADS.get(&path)
    {
        return Some(cached.value().clone());
    }

    match fs::read_to_string(&path).await {
        Ok(content) => {
            if config.is_production() {
                CLIENT_HEADS.insert(path, content.clone());
            }
            Some(content)
        }
        Err(_) => {
            tracing::warn!(path = %path.display(), "Client head file not found");
            None
        }
    }
}

pub async fn inject_assets_into_html(html: String, config: &Config) -> String {
    if is_complete_html_document(&html) {
        inject_assets_into_complete_document(html, config).await
    } else {
        inject_content_into_template(&html, config).await
    }
}

fn is_complete_html_document(html: &str) -> bool {
    let has_doctype_or_html = starts_with_ignore_ascii_case(html, "<!doctype")
        || starts_with_ignore_ascii_case(html, "<html");

    has_doctype_or_html && html.contains("<body")
}

async fn inject_assets_into_complete_document(html: String, config: &Config) -> String {
    let mut final_html = match load_client_head(config).await {
        Some(client_head) => inject_head_tags_into(html, &client_head),
        None => html,
    };

    if !starts_with_ignore_ascii_case(&final_html, "<!doctype") {
        final_html.insert_str(0, "<!DOCTYPE html>\n");
    }

    final_html
}

async fn inject_content_into_template(content: &str, config: &Config) -> String {
    let client_head = load_client_head(config).await.unwrap_or_default();

    format!(
        r#"<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
{client_head}
</head>
<body>
{content}
</body>
</html>"#
    )
}

#[cfg(test)]
#[expect(clippy::expect_used)]
mod tests {
    use std::{
        env, fs, process,
        time::{SystemTime, UNIX_EPOCH},
    };

    use super::*;
    use crate::server::config::{Config, Mode};

    #[tokio::test]
    async fn test_inject_assets_dedupes_existing_client_head_tags() {
        let public_dir = env::temp_dir().join(format!(
            "rari-client-head-dedupe-{}-{}",
            process::id(),
            SystemTime::now().duration_since(UNIX_EPOCH).expect("time").as_nanos()
        ));
        fs::create_dir_all(&public_dir).expect("temp public dir");

        let client_head = r#"<link rel="stylesheet" href="/assets/app.css" />
<script type="module" src="/assets/entry.js"></script>
"#;
        fs::write(public_dir.join("rari-client-head.html"), client_head).expect("write head");

        let mut config = Config::new(Mode::Production);
        config.static_files.prod_public_dir = public_dir.clone();

        let html = r#"<!DOCTYPE html>
<html>
<head>
<link rel="stylesheet" href="/assets/app.css" />
<script type="module" src="/assets/entry.js"></script>
</HEAD>
<body></body>
</html>"#;

        let result = inject_assets_into_html(html.to_string(), &config).await;
        assert_eq!(
            result.matches(r#"href="/assets/app.css""#).count(),
            1,
            "stylesheet must appear once"
        );
        assert_eq!(
            result.matches(r#"src="/assets/entry.js""#).count(),
            1,
            "script must appear once"
        );
        assert!(result.contains("</HEAD>"), "must preserve original head close casing");

        let _ = fs::remove_dir_all(public_dir);
    }
}
