use std::{
    collections::HashMap,
    fs, io,
    path::{Path, PathBuf},
};

use rari_ast::oxc::{
    allocator::Allocator,
    ast::ast::{
        Argument, CallExpression, Expression, ImportDeclarationSpecifier, JSXAttributeItem,
        JSXAttributeName, JSXAttributeValue, JSXElementName, JSXOpeningElement, ObjectPropertyKind,
        Program, PropertyKey, Statement, UnaryOperator,
    },
    ast_visit::{Visit, walk},
    parser::Parser,
    span::SourceType,
};
use serde::Serialize;

use super::{DEFAULT_IMAGE_QUALITY, ImageVariant};

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct ImageUsageManifest {
    pub images: Vec<ImageVariant>,
}

#[derive(Debug, thiserror::Error)]
#[non_exhaustive]
pub enum ScanError {
    #[error("required source directory does not exist: {0}")]
    MissingSourceDir(PathBuf),

    #[error("failed to read {path}: {source}")]
    ReadFile {
        path: PathBuf,
        #[source]
        source: io::Error,
    },

    #[error("failed to scan {path}: {source}")]
    ScanPath {
        path: PathBuf,
        #[source]
        source: io::Error,
    },
}

fn is_source_file(path: &Path) -> bool {
    path.extension()
        .and_then(|ext| ext.to_str())
        .is_some_and(|ext| matches!(ext, "tsx" | "ts" | "jsx" | "js"))
}

fn image_aliases(program: &Program<'_>) -> Vec<String> {
    let mut aliases = Vec::new();

    for statement in &program.body {
        let Statement::ImportDeclaration(import) = statement else { continue };
        if import.source.value != "rari/image" {
            continue;
        }
        for specifier in import.specifiers.iter().flatten() {
            match specifier {
                ImportDeclarationSpecifier::ImportDefaultSpecifier(default) => {
                    aliases.push(default.local.name.to_string());
                }
                ImportDeclarationSpecifier::ImportSpecifier(named)
                    if named.imported.name() == "Image" =>
                {
                    aliases.push(named.local.name.to_string());
                }
                _ => {}
            }
        }
    }

    aliases.sort_unstable();
    aliases.dedup();
    aliases
}

fn is_valid_src(src: &str) -> bool {
    (src.starts_with('/') || src.starts_with("http://") || src.starts_with("https://"))
        && !src.contains('{')
}

fn dedup_key(usage: &ImageVariant) -> String {
    format!(
        "{}:{}:{}",
        usage.src,
        usage.width.map_or_else(|| "auto".to_string(), |width| width.to_string()),
        usage.quality.unwrap_or(DEFAULT_IMAGE_QUALITY)
    )
}

fn add_image_to_map(usage: ImageVariant, images: &mut HashMap<String, ImageVariant>) {
    let key = dedup_key(&usage);
    let replace = match images.get(&key) {
        Some(existing) => usage.preload == Some(true) && existing.preload != Some(true),
        None => true,
    };

    if replace {
        images.insert(key, usage);
    }
}

enum PropValue<'e, 'a> {
    Bare,
    String(&'e str),
    Expression(&'e Expression<'a>),
}

#[derive(Default)]
struct ImageProps {
    src: Option<String>,
    width: Option<u32>,
    quality: Option<u8>,
    preload: bool,
}

impl ImageProps {
    fn set(&mut self, name: &str, value: &PropValue<'_, '_>) {
        let expression = match value {
            PropValue::Expression(expression) => Some(*expression),
            _ => None,
        };
        match name {
            "src" => {
                self.src = match value {
                    PropValue::String(src) => Some((*src).to_string()),
                    PropValue::Expression(Expression::StringLiteral(literal)) => {
                        literal.value.as_str().map(str::to_string)
                    }
                    _ => None,
                };
            }
            "width" => self.width = expression.and_then(integer_value),
            "quality" => self.quality = expression.and_then(integer_value),
            "preload" => {
                self.preload = match value {
                    PropValue::Bare => true,
                    PropValue::Expression(expression) => is_true(expression),
                    PropValue::String(_) => false,
                };
            }
            _ => {}
        }
    }

    fn into_variant(self) -> Option<ImageVariant> {
        let src = self.src.filter(|src| is_valid_src(src))?;
        Some(ImageVariant {
            src,
            width: self.width,
            quality: self.quality,
            preload: Some(self.preload),
        })
    }
}

fn integer_value<T: TryFrom<u64>>(expression: &Expression<'_>) -> Option<T> {
    let Expression::NumericLiteral(literal) = expression else { return None };
    let value = literal.value;
    if value.fract() != 0.0 || !(0.0..=f64::from(u32::MAX)).contains(&value) {
        return None;
    }
    #[expect(
        clippy::cast_possible_truncation,
        clippy::cast_sign_loss,
        reason = "checked above to be a whole number in u32 range"
    )]
    let value = value as u64;
    T::try_from(value).ok()
}

fn is_true(expression: &Expression<'_>) -> bool {
    match expression {
        Expression::BooleanLiteral(literal) => literal.value,
        // `!0`, the minified form of `true`.
        Expression::UnaryExpression(unary) => {
            unary.operator == UnaryOperator::LogicalNot
                && matches!(&unary.argument, Expression::NumericLiteral(zero) if zero.value == 0.0)
        }
        _ => false,
    }
}

struct ImageVisitor<'s> {
    aliases: &'s [String],
    images: &'s mut HashMap<String, ImageVariant>,
}

impl ImageVisitor<'_> {
    fn is_alias(&self, name: &str) -> bool {
        self.aliases.iter().any(|alias| alias == name)
    }

    fn add(&mut self, props: ImageProps) {
        if let Some(usage) = props.into_variant() {
            add_image_to_map(usage, self.images);
        }
    }
}

fn is_react_create_element(callee: &Expression<'_>) -> bool {
    let Expression::StaticMemberExpression(member) = callee else { return false };
    member.property.name == "createElement"
        && matches!(&member.object, Expression::Identifier(object) if object.name == "React")
}

impl<'a> Visit<'a> for ImageVisitor<'_> {
    fn visit_jsx_opening_element(&mut self, element: &JSXOpeningElement<'a>) {
        if let JSXElementName::IdentifierReference(name) = &element.name
            && self.is_alias(&name.name)
        {
            let mut props = ImageProps::default();
            for item in &element.attributes {
                let JSXAttributeItem::Attribute(attribute) = item else { continue };
                let JSXAttributeName::Identifier(name) = &attribute.name else { continue };
                let value = match &attribute.value {
                    None => PropValue::Bare,
                    Some(JSXAttributeValue::StringLiteral(literal)) => {
                        let Some(value) = literal.value.as_str() else { continue };
                        PropValue::String(value)
                    }
                    Some(JSXAttributeValue::ExpressionContainer(container)) => {
                        let Some(expression) = container.expression.as_expression() else {
                            continue;
                        };
                        PropValue::Expression(expression)
                    }
                    Some(_) => continue,
                };
                props.set(&name.name, &value);
            }
            self.add(props);
        }
        walk::walk_jsx_opening_element(self, element);
    }

    fn visit_call_expression(&mut self, call: &CallExpression<'a>) {
        if is_react_create_element(&call.callee)
            && let Some(Argument::Identifier(component)) = call.arguments.first()
            && self.is_alias(&component.name)
            && let Some(Argument::ObjectExpression(object)) = call.arguments.get(1)
        {
            let mut props = ImageProps::default();
            for property in &object.properties {
                let ObjectPropertyKind::ObjectProperty(property) = property else { continue };
                let name = match &property.key {
                    PropertyKey::StaticIdentifier(name) => name.name.as_str(),
                    PropertyKey::StaticStringLiteral(name) => {
                        let Some(name) = name.value.as_str() else { continue };
                        name
                    }
                    _ => continue,
                };
                props.set(name, &PropValue::Expression(&property.value));
            }
            self.add(props);
        }
        walk::walk_call_expression(self, call);
    }
}

fn extract_image_usages(
    content: &str,
    file_path: &Path,
    images: &mut HashMap<String, ImageVariant>,
) {
    // Most files never mention `rari/image`, so skip parsing them.
    if !content.contains("rari/image") {
        return;
    }

    let source_type = match SourceType::from_path(file_path) {
        Ok(source_type) if source_type.is_typescript() => source_type,
        Ok(source_type) => source_type.with_jsx(true),
        Err(_) => return,
    };
    let allocator = Allocator::default();
    let parsed = Parser::new(&allocator, content, source_type).parse();
    if parsed.diagnostics.has_errors() {
        tracing::warn!(path = %file_path.display(), "image scanner: failed to parse file");
        return;
    }

    let aliases = image_aliases(&parsed.program);
    if aliases.is_empty() {
        return;
    }

    ImageVisitor { aliases: &aliases, images }.visit_program(&parsed.program);
}

fn process_file(path: &Path, images: &mut HashMap<String, ImageVariant>) {
    let content = match fs::read_to_string(path) {
        Ok(content) => content,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return,
        Err(error) => {
            tracing::warn!(path = %path.display(), error = %error, "image scanner: failed to process file");
            return;
        }
    };

    extract_image_usages(&content, path, images);
}

fn scan_directory(dir: &Path, images: &mut HashMap<String, ImageVariant>) {
    let entries = match fs::read_dir(dir) {
        Ok(entries) => entries,
        Err(error) => {
            tracing::warn!(path = %dir.display(), error = %error, "image scanner: failed to read directory");
            return;
        }
    };

    for entry in entries {
        let entry = match entry {
            Ok(entry) => entry,
            Err(error) => {
                tracing::warn!(path = %dir.display(), error = %error, "image scanner: failed to read directory entry");
                continue;
            }
        };
        let path = entry.path();
        let file_type = match entry.file_type() {
            Ok(file_type) => file_type,
            Err(error) => {
                tracing::warn!(path = %path.display(), error = %error, "image scanner: failed to read file type");
                continue;
            }
        };

        if file_type.is_dir() {
            if path.file_name().is_some_and(|name| name == "node_modules" || name == "dist") {
                continue;
            }
            scan_directory(&path, images);
        } else if is_source_file(&path) {
            process_file(&path, images);
        }
    }
}

fn scan_optional_directory(dir: &Path, images: &mut HashMap<String, ImageVariant>) {
    match fs::metadata(dir) {
        Ok(_) => scan_directory(dir, images),
        Err(error) if error.kind() == io::ErrorKind::NotFound => {}
        Err(error) => {
            tracing::warn!(path = %dir.display(), error = %error, "image scanner: failed to scan directory");
        }
    }
}

pub fn scan_for_image_usage(
    src_dir: impl AsRef<Path>,
    additional_dirs: &[PathBuf],
) -> Result<ImageUsageManifest, ScanError> {
    let src_dir = src_dir.as_ref();
    if fs::metadata(src_dir).is_err() {
        return Err(ScanError::MissingSourceDir(src_dir.to_path_buf()));
    }

    let mut images = HashMap::new();
    scan_directory(src_dir, &mut images);

    for dir in additional_dirs {
        scan_optional_directory(dir, &mut images);
    }

    Ok(ImageUsageManifest { images: images.into_values().collect() })
}

#[cfg(test)]
#[expect(clippy::expect_used, clippy::unwrap_used)]
mod tests {
    use std::{env, fs, process, slice};

    use super::*;

    fn test_dir(name: &str) -> PathBuf {
        env::temp_dir().join(format!("rari-image-scan-test-{name}-{}", process::id()))
    }

    fn write_source(dir: &Path, name: &str, content: &str) {
        fs::write(dir.join(name), content).expect("write source file");
    }

    fn cleanup(dir: &Path) {
        let _ = fs::remove_dir_all(dir);
    }

    fn scan_source(name: &str, file: &str, content: &str) -> Vec<ImageVariant> {
        let dir = test_dir(name);
        fs::create_dir_all(&dir).expect("create dir");
        write_source(&dir, file, content);
        let mut images = scan_for_image_usage(&dir, &[]).expect("scan").images;
        cleanup(&dir);
        images.sort_by(|a, b| a.src.cmp(&b.src));
        images
    }

    #[test]
    fn scans_create_element_calls_in_js_files() {
        let images = scan_source(
            "create-element",
            "Hero.js",
            r#"
import Image from 'rari/image'

export default function Hero({ id }) {
  return React.createElement(Image, { src: "/hero.jpg", alt: `photo-${`n${id}`}`, width: 800, quality: 90, preload: !0 })
}
"#,
        );
        assert_eq!(images.len(), 1);
        assert_eq!(images[0].src, "/hero.jpg");
        assert_eq!(images[0].width, Some(800));
        assert_eq!(images[0].quality, Some(90));
        assert_eq!(images[0].preload, Some(true));
    }

    #[test]
    fn ignores_similar_prop_names() {
        let images = scan_source(
            "similar-props",
            "Similar.tsx",
            r#"
import Image from 'rari/image'

export default () => (
  <>
    <Image data-src="/fake.jpg" maxWidth={800} preloadPriority />
    <Image src="/real.jpg" width={800} onLoad={() => setLoaded(true)} />
  </>
)
"#,
        );
        assert_eq!(images.len(), 1);
        assert_eq!(images[0].src, "/real.jpg");
        assert_eq!(images[0].width, Some(800));
        assert_eq!(images[0].preload, Some(false));
    }

    #[test]
    fn ignores_other_components_comments_and_strings() {
        let images = scan_source(
            "not-images",
            "Other.tsx",
            r#"
import Image from 'rari/image'
import Avatar from './avatar'

// <Image src="/commented.jpg" />
const html = '<Image src="/in-a-string.jpg" />'

export default () => <Avatar src="/avatar.jpg" />
"#,
        );
        assert!(images.is_empty());
    }

    #[test]
    fn skips_files_that_do_not_parse() {
        let images = scan_source(
            "unparseable",
            "Broken.tsx",
            "import Image from 'rari/image'\nexport default () => <Image src=\"/a.jpg\" ",
        );
        assert!(images.is_empty());
    }

    #[test]
    fn missing_source_dir_errors() {
        let error = scan_for_image_usage("/does/not/exist", &[]).unwrap_err();
        assert!(matches!(error, ScanError::MissingSourceDir(_)));
    }

    #[test]
    fn empty_directory_returns_empty_manifest() {
        let dir = test_dir("empty");
        fs::create_dir_all(&dir).expect("create dir");
        let manifest = scan_for_image_usage(&dir, &[]).expect("scan");
        assert!(manifest.images.is_empty());
        cleanup(&dir);
    }

    #[test]
    fn scans_default_import_jsx_in_js_files() {
        let dir = test_dir("default-import-js");
        fs::create_dir_all(&dir).expect("create dir");
        write_source(
            &dir,
            "Component.js",
            r#"
import Image from 'rari/image'

export default function MyComponent() {
  return <Image src="/test.js.jpg" width={800} quality={90} preload />
}
"#,
        );

        let manifest = scan_for_image_usage(&dir, &[]).expect("scan");
        assert_eq!(manifest.images.len(), 1);
        assert_eq!(manifest.images[0].src, "/test.js.jpg");
        assert_eq!(manifest.images[0].width, Some(800));
        assert_eq!(manifest.images[0].quality, Some(90));
        assert_eq!(manifest.images[0].preload, Some(true));
        cleanup(&dir);
    }

    #[test]
    fn scans_default_import_jsx() {
        let dir = test_dir("default-import");
        fs::create_dir_all(&dir).expect("create dir");
        write_source(
            &dir,
            "Component.tsx",
            r#"
import Image from 'rari/image'

export default function MyComponent() {
  return <Image src="/test.jpg" width={800} quality={90} preload />
}
"#,
        );

        let manifest = scan_for_image_usage(&dir, &[]).expect("scan");
        assert_eq!(manifest.images.len(), 1);
        assert_eq!(manifest.images[0].src, "/test.jpg");
        assert_eq!(manifest.images[0].width, Some(800));
        assert_eq!(manifest.images[0].quality, Some(90));
        assert_eq!(manifest.images[0].preload, Some(true));
        cleanup(&dir);
    }

    #[test]
    fn scans_named_import_alias() {
        let dir = test_dir("named-import");
        fs::create_dir_all(&dir).expect("create dir");
        write_source(
            &dir,
            "Test.tsx",
            r#"
import { Image as Img } from 'rari/image'

export default function MyComponent() {
  return <Img src="/photo.png" width={600} />
}
"#,
        );

        let manifest = scan_for_image_usage(&dir, &[]).expect("scan");
        assert_eq!(manifest.images.len(), 1);
        assert_eq!(manifest.images[0].src, "/photo.png");
        assert_eq!(manifest.images[0].width, Some(600));
        cleanup(&dir);
    }

    #[test]
    fn skips_node_modules_and_dist() {
        let dir = test_dir("skip-dirs");
        fs::create_dir_all(dir.join("node_modules/pkg")).expect("node_modules");
        fs::create_dir_all(dir.join("dist")).expect("dist");
        fs::create_dir_all(dir.join("src")).expect("src");

        write_source(
            &dir.join("node_modules/pkg"),
            "Hidden.tsx",
            r#"import Image from 'rari/image'; export default () => <Image src="/hidden.jpg" />"#,
        );
        write_source(
            &dir.join("dist"),
            "Hidden.tsx",
            r#"import Image from 'rari/image'; export default () => <Image src="/hidden.jpg" />"#,
        );
        write_source(
            &dir.join("src"),
            "Visible.tsx",
            r#"import Image from 'rari/image'; export default () => <Image src="/visible.jpg" width={400} />"#,
        );

        let manifest = scan_for_image_usage(&dir, &[]).expect("scan");
        assert_eq!(manifest.images.len(), 1);
        assert_eq!(manifest.images[0].src, "/visible.jpg");
        cleanup(&dir);
    }

    #[test]
    fn scans_multiple_images_and_deduplicates() {
        let dir = test_dir("multiple");
        fs::create_dir_all(&dir).expect("create dir");
        write_source(
            &dir,
            "Gallery.tsx",
            r#"
import Image from 'rari/image'

export default function Gallery() {
  return (
    <>
      <Image src="/img1.jpg" width={400} />
      <Image src="/img2.jpg" width={600} quality={80} />
      <Image src="/img3.jpg" preload />
      <Image src="/img1.jpg" width={400} />
    </>
  )
}
"#,
        );

        let manifest = scan_for_image_usage(&dir, &[]).expect("scan");
        assert_eq!(manifest.images.len(), 3);
        cleanup(&dir);
    }

    #[test]
    fn skips_dynamic_src() {
        let dir = test_dir("dynamic-src");
        fs::create_dir_all(&dir).expect("create dir");
        write_source(
            &dir,
            "Dynamic.tsx",
            r"
import Image from 'rari/image'

export default function DynamicImage({ src }) {
  return <Image src={src} width={800} />
}
",
        );

        let manifest = scan_for_image_usage(&dir, &[]).expect("scan");
        assert!(manifest.images.is_empty());
        cleanup(&dir);
    }

    #[test]
    fn handles_preload_false() {
        let dir = test_dir("preload-false");
        fs::create_dir_all(&dir).expect("create dir");
        write_source(
            &dir,
            "NoPreload.tsx",
            r#"
import Image from 'rari/image'

export default function NoPreload() {
  return <Image src="/test.jpg" width={800} preload={false} />
}
"#,
        );

        let manifest = scan_for_image_usage(&dir, &[]).expect("scan");
        assert_eq!(manifest.images.len(), 1);
        assert_eq!(manifest.images[0].preload, Some(false));
        cleanup(&dir);
    }

    #[test]
    fn scans_additional_directories() {
        let src = test_dir("additional-src");
        let extra = test_dir("additional-extra");
        fs::create_dir_all(&src).expect("create src");
        fs::create_dir_all(&extra).expect("create extra");

        write_source(
            &extra,
            "component.tsx",
            r#"
import Image from 'rari/image'

export default function AdditionalComponent() {
  return <Image src="/additional.jpg" width={1024} quality={85} />
}
"#,
        );

        let manifest = scan_for_image_usage(&src, slice::from_ref(&extra)).expect("scan");
        assert_eq!(manifest.images.len(), 1);
        assert_eq!(manifest.images[0].src, "/additional.jpg");
        assert_eq!(manifest.images[0].width, Some(1024));
        assert_eq!(manifest.images[0].quality, Some(85));
        cleanup(&src);
        cleanup(&extra);
    }

    #[test]
    fn ignores_missing_additional_directories() {
        let src = test_dir("missing-extra-src");
        fs::create_dir_all(&src).expect("create src");
        let manifest =
            scan_for_image_usage(&src, &[PathBuf::from("/missing/additional")]).expect("scan");
        assert!(manifest.images.is_empty());
        cleanup(&src);
    }

    #[test]
    fn only_processes_source_extensions() {
        let dir = test_dir("extensions");
        fs::create_dir_all(&dir).expect("create dir");
        write_source(
            &dir,
            "Component.tsx",
            r#"import Image from 'rari/image'; export default () => <Image src="/test.jpg" />"#,
        );
        write_source(&dir, "styles.css", "body {}");
        write_source(&dir, "data.json", "{}");
        write_source(&dir, "README.md", "# docs");

        let manifest = scan_for_image_usage(&dir, &[]).expect("scan");
        assert_eq!(manifest.images.len(), 1);
        cleanup(&dir);
    }
}
