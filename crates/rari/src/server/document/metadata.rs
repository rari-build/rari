use cow_utils::CowUtils;
use serde_json::{Map, Value};

use crate::rendering::layout::types::{LayoutRenderContext, PageMetadata};

pub fn apply_page_metadata(context: &mut LayoutRenderContext, metadata: Option<PageMetadata>) {
    context.metadata = metadata;
}

pub fn merge_metadata(parent: &Value, child: &Value) -> Value {
    let parent_obj = parent.as_object();
    let Some(child_obj) = child.as_object() else {
        return parent.clone();
    };

    let mut merged = parent_obj.cloned().unwrap_or_default();

    if let Some(child_title) = child_obj.get("title") {
        if let Some(child_title_str) = child_title.as_str() {
            if let Some(parent_title) = parent_obj.and_then(|p| p.get("title")) {
                if let Some(parent_title_obj) = parent_title.as_object() {
                    if let Some(template) =
                        parent_title_obj.get("template").and_then(|t| t.as_str())
                    {
                        let replaced = template.cow_replace("%s", child_title_str).into_owned();
                        merged.insert("title".to_string(), Value::String(replaced));
                    } else {
                        merged.insert("title".to_string(), child_title.clone());
                    }
                } else {
                    merged.insert("title".to_string(), child_title.clone());
                }
            } else {
                merged.insert("title".to_string(), child_title.clone());
            }
        } else {
            merged.insert("title".to_string(), child_title.clone());
        }
    }

    merge_simple_field(&mut merged, child_obj, "description");
    merge_simple_field(&mut merged, child_obj, "keywords");
    merge_simple_field(&mut merged, child_obj, "manifest");
    merge_simple_field(&mut merged, child_obj, "themeColor");
    merge_simple_field(&mut merged, child_obj, "viewport");
    merge_simple_field(&mut merged, child_obj, "canonical");

    merge_object_field(&mut merged, parent_obj, child_obj, "openGraph");
    merge_object_field(&mut merged, parent_obj, child_obj, "twitter");
    merge_object_field(&mut merged, parent_obj, child_obj, "robots");
    merge_object_field(&mut merged, parent_obj, child_obj, "icons");
    merge_object_field(&mut merged, parent_obj, child_obj, "appleWebApp");
    merge_object_field(&mut merged, parent_obj, child_obj, "alternates");

    Value::Object(merged)
}

fn merge_simple_field(merged: &mut Map<String, Value>, child: &Map<String, Value>, field: &str) {
    if let Some(value) = child.get(field) {
        merged.insert(field.to_string(), value.clone());
    }
}

fn merge_object_field(
    merged: &mut Map<String, Value>,
    parent: Option<&Map<String, Value>>,
    child: &Map<String, Value>,
    field: &str,
) {
    let Some(child_value) = child.get(field) else {
        return;
    };
    let Some(child_obj) = child_value.as_object() else {
        merged.insert(field.to_string(), child_value.clone());
        return;
    };

    let mut result = Map::new();
    if let Some(parent_obj) = parent.and_then(|p| p.get(field)).and_then(Value::as_object) {
        for (k, v) in parent_obj {
            result.insert(k.clone(), v.clone());
        }
    }
    for (k, v) in child_obj {
        result.insert(k.clone(), v.clone());
    }
    merged.insert(field.to_string(), Value::Object(result));
}

pub fn parse_page_metadata(metadata: Value) -> PageMetadata {
    parse_page_metadata_reporting_dropped(metadata).0
}

fn parse_page_metadata_reporting_dropped(mut metadata: Value) -> (PageMetadata, Vec<String>) {
    normalize_metadata(&mut metadata);
    if let Ok(parsed) = serde_json::from_value::<PageMetadata>(metadata.clone()) {
        return (parsed, Vec::new());
    }

    let Value::Object(fields) = metadata else {
        tracing::warn!("Ignoring page metadata that is not an object");
        return (PageMetadata::default(), Vec::new());
    };
    let mut valid = Map::new();
    let mut dropped = Vec::new();
    for (name, value) in fields {
        let single = Value::Object(Map::from_iter([(name.clone(), value.clone())]));
        match serde_json::from_value::<PageMetadata>(single) {
            Ok(_) => {
                valid.insert(name, value);
            }
            Err(error) => {
                tracing::warn!("Ignoring invalid metadata field `{name}`: {error}");
                dropped.push(name);
            }
        }
    }
    (serde_json::from_value(Value::Object(valid)).unwrap_or_default(), dropped)
}

fn normalize_metadata(metadata: &mut Value) {
    let Some(obj) = metadata.as_object_mut() else {
        return;
    };

    if let Some(Value::String(keywords)) = obj.get("keywords") {
        let list = keywords
            .split(',')
            .map(str::trim)
            .filter(|keyword| !keyword.is_empty())
            .map(|keyword| Value::String(keyword.to_string()))
            .collect();
        obj.insert("keywords".to_string(), Value::Array(list));
    }

    if let Some(Value::Object(viewport)) = obj.get("viewport") {
        let content = viewport_content(viewport);
        obj.insert("viewport".to_string(), Value::String(content));
    }

    if let Some(Value::Object(icons)) = obj.get_mut("icons") {
        for key in ["icon", "shortcut", "apple", "other"] {
            if let Some(single @ Value::Object(_)) = icons.get_mut(key) {
                *single = Value::Array(vec![single.take()]);
            }
        }
    }

    if let Some(Value::Object(twitter)) = obj.get_mut("twitter")
        && let Some(Value::Array(images)) = twitter.get_mut("images")
    {
        for image in images {
            if let Some(url) = image.get("url").and_then(Value::as_str).map(str::to_string) {
                *image = Value::String(url);
            }
        }
    }
}

fn viewport_content(viewport: &Map<String, Value>) -> String {
    let mut parts = Vec::new();
    for (key, name) in [
        ("width", "width"),
        ("height", "height"),
        ("initialScale", "initial-scale"),
        ("minimumScale", "minimum-scale"),
        ("maximumScale", "maximum-scale"),
        ("userScalable", "user-scalable"),
    ] {
        let value = match viewport.get(key) {
            Some(Value::String(value)) => value.clone(),
            Some(Value::Number(value)) => value.to_string(),
            Some(Value::Bool(value)) => (if *value { "yes" } else { "no" }).to_string(),
            _ => continue,
        };
        parts.push(format!("{name}={value}"));
    }
    parts.join(", ")
}

pub fn finalize_metadata(metadata: &mut Value) {
    if let Some(obj) = metadata.as_object_mut()
        && let Some(title) = obj.get("title")
        && let Some(title_obj) = title.as_object()
    {
        if let Some(absolute) = title_obj.get("absolute") {
            obj.insert("title".to_string(), absolute.clone());
        } else if let Some(default) = title_obj.get("default") {
            obj.insert("title".to_string(), default.clone());
        } else if let Some(template) = title_obj.get("template") {
            obj.insert("title".to_string(), template.clone());
        } else {
            obj.insert("title".to_string(), Value::String(String::new()));
        }
    }
}

#[cfg(test)]
#[expect(clippy::unwrap_used)]
mod tests {
    use std::slice;

    use serde_json::json;

    use super::*;
    use crate::{
        rendering::layout::types::{IconValue, RobotsValue},
        runtime::merge_metadata_list,
    };

    fn parse_form(form: &Value) -> (PageMetadata, Vec<String>) {
        parse_page_metadata_reporting_dropped(merge_metadata_list(slice::from_ref(form)))
    }

    #[test]
    fn every_form_the_public_type_allows_parses_without_dropping_fields() {
        let forms: Map<String, Value> =
            serde_json::from_str(include_str!("metadata_forms.json")).unwrap();
        assert!(!forms.is_empty());

        for (name, form) in &forms {
            let (parsed, dropped) = parse_form(form);
            assert!(dropped.is_empty(), "form `{name}` dropped {dropped:?}");

            let reparsed = serde_json::to_value(&parsed).unwrap();
            for field in form.as_object().unwrap().keys() {
                assert!(reparsed.get(field).is_some(), "form `{name}` lost `{field}`");
            }
        }
    }

    #[test]
    fn shorthand_forms_are_normalized() {
        let (parsed, _) = parse_form(&json!({ "keywords": "alpha, beta ,, gamma" }));
        assert_eq!(parsed.keywords.unwrap(), ["alpha", "beta", "gamma"]);

        let (parsed, _) = parse_form(&json!({
            "viewport": { "width": "device-width", "initialScale": 1, "userScalable": false }
        }));
        assert_eq!(
            parsed.viewport.unwrap(),
            "width=device-width, initial-scale=1, user-scalable=no"
        );

        let (parsed, _) = parse_form(&json!({ "robots": "noindex, nofollow" }));
        assert!(
            matches!(parsed.robots, Some(RobotsValue::Directives(d)) if d == "noindex, nofollow")
        );

        let (parsed, _) = parse_form(&json!({ "icons": { "icon": { "url": "/icon.png" } } }));
        assert!(matches!(
            parsed.icons.unwrap().icon,
            Some(IconValue::Detailed(icons)) if icons.len() == 1 && icons[0].url == "/icon.png"
        ));

        let (parsed, _) = parse_form(&json!({
            "twitter": { "images": [{ "url": "https://example.com/tw.png", "alt": "Tw" }] }
        }));
        assert_eq!(parsed.twitter.unwrap().images.unwrap(), ["https://example.com/tw.png"]);
    }

    #[test]
    fn an_invalid_field_drops_only_itself() {
        let (parsed, dropped) = parse_form(&json!({
            "title": "Kept",
            "description": "Also kept",
            "manifest": 42
        }));

        assert_eq!(dropped, ["manifest"]);
        assert_eq!(parsed.title.as_deref(), Some("Kept"));
        assert_eq!(parsed.description.as_deref(), Some("Also kept"));
    }

    #[test]
    fn a_robots_string_replaces_a_parent_robots_object() {
        let merged = merge_metadata(
            &json!({ "robots": { "index": true } }),
            &json!({ "robots": "noindex" }),
        );
        assert_eq!(merged["robots"], "noindex");
    }

    #[test]
    fn test_merge_simple_fields() {
        let parent = json!({
            "title": "Parent Title",
            "description": "Parent Description"
        });
        let child = json!({
            "description": "Child Description",
            "keywords": ["test"]
        });

        let result = merge_metadata(&parent, &child);

        assert_eq!(result["title"], "Parent Title");
        assert_eq!(result["description"], "Child Description");
        assert_eq!(result["keywords"], json!(["test"]));
    }

    #[test]
    fn test_merge_title_with_template() {
        let parent = json!({
            "title": {
                "template": "%s | My Site"
            }
        });
        let child = json!({
            "title": "Page Title"
        });

        let result = merge_metadata(&parent, &child);

        assert_eq!(result["title"], "Page Title | My Site");
    }

    #[test]
    fn test_merge_object_fields() {
        let parent = json!({
            "openGraph": {
                "siteName": "My Site",
                "type": "website"
            }
        });
        let child = json!({
            "openGraph": {
                "title": "Page Title",
                "type": "article"
            }
        });

        let result = merge_metadata(&parent, &child);

        let og = result["openGraph"].as_object().unwrap();
        assert_eq!(og["siteName"], "My Site");
        assert_eq!(og["title"], "Page Title");
        assert_eq!(og["type"], "article");
    }

    #[test]
    fn test_finalize_metadata_absolute() {
        let mut metadata = json!({
            "title": {
                "absolute": "Absolute Title",
                "default": "Default Title"
            }
        });

        finalize_metadata(&mut metadata);

        assert_eq!(metadata["title"], "Absolute Title");
    }

    #[test]
    fn test_finalize_metadata_default() {
        let mut metadata = json!({
            "title": {
                "default": "Default Title"
            }
        });

        finalize_metadata(&mut metadata);

        assert_eq!(metadata["title"], "Default Title");
    }

    #[test]
    fn test_finalize_metadata_string() {
        let mut metadata = json!({
            "title": "String Title"
        });

        finalize_metadata(&mut metadata);

        assert_eq!(metadata["title"], "String Title");
    }

    #[test]
    fn test_finalize_metadata_template_only() {
        let mut metadata = json!({
            "title": {
                "template": "%s | My Site"
            }
        });

        finalize_metadata(&mut metadata);

        assert_eq!(metadata["title"], "%s | My Site");
    }

    #[test]
    fn test_finalize_metadata_empty_object() {
        let mut metadata = json!({
            "title": {}
        });

        finalize_metadata(&mut metadata);

        assert_eq!(metadata["title"], "");
    }

    #[test]
    fn test_merge_metadata_child_not_object() {
        let parent = json!({
            "title": "Parent Title",
            "description": "Parent Description"
        });
        let child = json!("not an object");

        let result = merge_metadata(&parent, &child);

        assert_eq!(result["title"], "Parent Title");
        assert_eq!(result["description"], "Parent Description");
    }

    #[test]
    fn test_merge_metadata_parent_not_object() {
        let parent = json!("not an object");
        let child = json!({
            "title": "Child Title",
            "description": "Child Description"
        });

        let result = merge_metadata(&parent, &child);

        assert_eq!(result["title"], "Child Title");
        assert_eq!(result["description"], "Child Description");
    }
}
