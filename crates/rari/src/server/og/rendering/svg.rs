use cow_utils::CowUtils;
use image::{Rgba, RgbaImage};
use resvg::{
    tiny_skia::{Pixmap, Transform},
    usvg::{Options, Resolvers, Size, Tree},
};

use super::{
    super::{
        layout::ComputedLayout,
        types::{JsxChild, JsxElement},
    },
    renderer::ImageRenderer,
};
use crate::{error::RariError, utils};

const SVG_ELEMENTS: &[&str] = &[
    "svg",
    "g",
    "path",
    "circle",
    "ellipse",
    "rect",
    "line",
    "polyline",
    "polygon",
    "defs",
    "use",
    "symbol",
    "clipPath",
    "mask",
    "linearGradient",
    "radialGradient",
    "stop",
    "pattern",
    "image",
    "text",
    "tspan",
    "textPath",
    "switch",
    "foreignObject",
];

pub fn is_svg_element(element_type: &str) -> bool {
    SVG_ELEMENTS.contains(&element_type)
}

impl ImageRenderer {
    pub(super) fn render_svg(
        &self,
        layout: &ComputedLayout,
        image: &mut RgbaImage,
    ) -> Result<(), RariError> {
        let width = utils::f32_to_u32(layout.width.round());
        let height = utils::f32_to_u32(layout.height.round());

        if width == 0 || height == 0 {
            return Ok(());
        }

        let svg_string = jsx_to_svg_string(&layout.element);

        let options = Options {
            default_size: Size::from_wh(utils::u32_to_f32(width), utils::u32_to_f32(height))
                .unwrap_or_else(|| {
                    #[expect(
                        clippy::expect_used,
                        reason = "Hardcoded size (100x100) is guaranteed valid"
                    )]
                    Size::from_wh(100.0, 100.0).expect("hardcoded fallback size is always valid")
                }),
            ..Default::default()
        };

        let tree = Tree::from_str(&svg_string, &options, &Resolvers::default())
            .map_err(|e| RariError::validation(format!("SVG parse error: {e}")))?;

        let mut pixmap = Pixmap::new(width, height)
            .ok_or_else(|| RariError::internal("Failed to create pixmap"))?;

        let svg_size = tree.size();
        let scale_x = utils::u32_to_f32(width) / svg_size.width();
        let scale_y = utils::u32_to_f32(height) / svg_size.height();
        let transform = Transform::from_scale(scale_x, scale_y);

        resvg::render(&tree, transform, &mut pixmap.as_mut());

        let x_start = utils::f32_to_u32(layout.x.round());
        let y_start = utils::f32_to_u32(layout.y.round());
        let data = pixmap.data();

        for py in 0..height {
            for px in 0..width {
                let idx = ((py * width + px) * 4) as usize;
                if idx + 3 >= data.len() {
                    continue;
                }
                let a = data[idx + 3];
                if a == 0 {
                    continue;
                }

                let (r, g, b) = if a == 255 {
                    (data[idx], data[idx + 1], data[idx + 2])
                } else {
                    let af = f32::from(a) / 255.0;
                    (
                        utils::f32_to_u8((f32::from(data[idx]) / af).min(255.0)),
                        utils::f32_to_u8((f32::from(data[idx + 1]) / af).min(255.0)),
                        utils::f32_to_u8((f32::from(data[idx + 2]) / af).min(255.0)),
                    )
                };

                let canvas_x = x_start + px;
                let canvas_y = y_start + py;
                if canvas_x < self.width && canvas_y < self.height {
                    let bg = image.get_pixel(canvas_x, canvas_y);
                    let fg = Rgba([r, g, b, a]);
                    let blended = Self::alpha_blend(*bg, fg);
                    image.put_pixel(canvas_x, canvas_y, blended);
                }
            }
        }

        Ok(())
    }
}

fn jsx_to_svg_string(element: &JsxElement) -> String {
    let mut buf = String::with_capacity(512);
    write_element(element, &mut buf);
    buf
}

fn json_attr_value(value: &serde_json::Value) -> Option<String> {
    match value {
        serde_json::Value::String(s) => Some(s.clone()),
        serde_json::Value::Number(n) => Some(n.to_string()),
        serde_json::Value::Bool(b) => Some(b.to_string()),
        _ => None,
    }
}

fn is_svg_presentation_style(key: &str) -> bool {
    if key.starts_with("--") || key.starts_with('-') {
        return false;
    }

    matches!(
        key,
        "color"
            | "fill"
            | "stroke"
            | "opacity"
            | "fillOpacity"
            | "strokeOpacity"
            | "strokeWidth"
            | "strokeLinecap"
            | "strokeLinejoin"
            | "strokeDasharray"
            | "strokeDashoffset"
            | "strokeMiterlimit"
            | "fillRule"
            | "clipPath"
            | "clipRule"
            | "fontFamily"
            | "fontSize"
            | "fontWeight"
            | "fontStyle"
            | "fontVariant"
            | "letterSpacing"
            | "wordSpacing"
            | "textAnchor"
            | "textDecoration"
            | "stopColor"
            | "stopOpacity"
            | "floodColor"
            | "floodOpacity"
            | "transform"
            | "filter"
            | "mask"
            | "vectorEffect"
            | "paintOrder"
            | "dominantBaseline"
    )
}

fn write_element(element: &JsxElement, buf: &mut String) {
    let tag = &element.element_type;
    buf.push('<');
    buf.push_str(tag);

    let mut attrs: Vec<(String, String)> = Vec::new();

    if let Some(obj) = element.props.as_object() {
        for (key, value) in obj {
            if matches!(key.as_str(), "children" | "key" | "ref" | "style") {
                continue;
            }
            if let Some(attr_val) = json_attr_value(value) {
                attrs.push((camel_to_kebab(key), attr_val));
            }
        }

        if let Some(style) = obj.get("style").and_then(serde_json::Value::as_object) {
            for (key, value) in style {
                if !is_svg_presentation_style(key) {
                    continue;
                }
                let attr_name = camel_to_kebab(key);
                if attrs.iter().any(|(name, _)| name == &attr_name) {
                    continue;
                }
                if let Some(attr_val) = json_attr_value(value) {
                    attrs.push((attr_name, attr_val));
                }
            }
        }
    }

    for (name, val) in attrs {
        buf.push(' ');
        buf.push_str(&name);
        buf.push_str("=\"");
        buf.push_str(&escape_xml(&val));
        buf.push('"');
    }

    if element.children.is_empty() {
        buf.push_str("/>");
    } else {
        buf.push('>');
        for child in &element.children {
            match child {
                JsxChild::Element(el) => write_element(el, buf),
                JsxChild::Text(t) => buf.push_str(&escape_xml(t)),
            }
        }
        buf.push_str("</");
        buf.push_str(tag);
        buf.push('>');
    }
}

fn camel_to_kebab(s: &str) -> String {
    match s {
        "viewBox" => "viewBox".to_string(),
        "gradientUnits" => "gradientUnits".to_string(),
        "gradientTransform" => "gradientTransform".to_string(),
        "patternUnits" => "patternUnits".to_string(),
        "patternTransform" => "patternTransform".to_string(),
        "patternContentUnits" => "patternContentUnits".to_string(),
        "clipPathUnits" => "clipPathUnits".to_string(),
        "maskUnits" => "maskUnits".to_string(),
        "maskContentUnits" => "maskContentUnits".to_string(),
        "spreadMethod" => "spreadMethod".to_string(),
        "markerUnits" => "markerUnits".to_string(),
        "markerWidth" => "markerWidth".to_string(),
        "markerHeight" => "markerHeight".to_string(),
        "refX" => "refX".to_string(),
        "refY" => "refY".to_string(),
        "startOffset" => "startOffset".to_string(),
        "textLength" => "textLength".to_string(),
        "lengthAdjust" => "lengthAdjust".to_string(),
        "numOctaves" => "numOctaves".to_string(),
        "baseFrequency" => "baseFrequency".to_string(),
        "stdDeviation" => "stdDeviation".to_string(),
        "tableValues" => "tableValues".to_string(),
        "filterUnits" => "filterUnits".to_string(),
        "primitiveUnits" => "primitiveUnits".to_string(),
        "xChannelSelector" => "xChannelSelector".to_string(),
        "yChannelSelector" => "yChannelSelector".to_string(),
        "edgeMode" => "edgeMode".to_string(),
        "stitchTiles" => "stitchTiles".to_string(),
        "preserveAspectRatio" => "preserveAspectRatio".to_string(),
        "xlinkHref" => "xlink:href".to_string(),
        "xmlSpace" => "xml:space".to_string(),
        "xmlLang" => "xml:lang".to_string(),

        "strokeWidth" => "stroke-width".to_string(),
        "strokeLinecap" => "stroke-linecap".to_string(),
        "strokeLinejoin" => "stroke-linejoin".to_string(),
        "strokeDasharray" => "stroke-dasharray".to_string(),
        "strokeDashoffset" => "stroke-dashoffset".to_string(),
        "strokeMiterlimit" => "stroke-miterlimit".to_string(),
        "strokeOpacity" => "stroke-opacity".to_string(),
        "fillOpacity" => "fill-opacity".to_string(),
        "fillRule" => "fill-rule".to_string(),
        "clipPath" => "clip-path".to_string(),
        "clipRule" => "clip-rule".to_string(),
        "colorInterpolation" => "color-interpolation".to_string(),
        "colorInterpolationFilters" => "color-interpolation-filters".to_string(),
        "dominantBaseline" => "dominant-baseline".to_string(),
        "enableBackground" => "enable-background".to_string(),
        "floodColor" => "flood-color".to_string(),
        "floodOpacity" => "flood-opacity".to_string(),
        "fontFamily" => "font-family".to_string(),
        "fontSize" => "font-size".to_string(),
        "fontSizeAdjust" => "font-size-adjust".to_string(),
        "fontStretch" => "font-stretch".to_string(),
        "fontStyle" => "font-style".to_string(),
        "fontVariant" => "font-variant".to_string(),
        "fontWeight" => "font-weight".to_string(),
        "imageRendering" => "image-rendering".to_string(),
        "letterSpacing" => "letter-spacing".to_string(),
        "lightingColor" => "lighting-color".to_string(),
        "markerEnd" => "marker-end".to_string(),
        "markerMid" => "marker-mid".to_string(),
        "markerStart" => "marker-start".to_string(),
        "shapeRendering" => "shape-rendering".to_string(),
        "stopColor" => "stop-color".to_string(),
        "stopOpacity" => "stop-opacity".to_string(),
        "textAnchor" => "text-anchor".to_string(),
        "textDecoration" => "text-decoration".to_string(),
        "textRendering" => "text-rendering".to_string(),
        "unicodeBidi" => "unicode-bidi".to_string(),
        "vectorEffect" => "vector-effect".to_string(),
        "wordSpacing" => "word-spacing".to_string(),
        "writingMode" => "writing-mode".to_string(),

        _ => {
            let mut out = String::with_capacity(s.len() + 4);
            for ch in s.chars() {
                if ch.is_ascii_uppercase() && !out.is_empty() {
                    out.push('-');
                    out.push(ch.to_ascii_lowercase());
                } else {
                    out.push(ch);
                }
            }
            out
        }
    }
}

fn escape_xml(s: &str) -> String {
    s.cow_replace('&', "&amp;")
        .cow_replace('<', "&lt;")
        .cow_replace('>', "&gt;")
        .cow_replace('"', "&quot;")
        .into_owned()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_is_svg_element_known_types() {
        for tag in &[
            "svg", "g", "path", "circle", "ellipse", "rect", "line", "polyline", "polygon", "defs",
            "use", "symbol", "text",
        ] {
            assert!(is_svg_element(tag), "{tag} should be an SVG element");
        }
    }

    #[test]
    fn test_is_svg_element_non_svg() {
        for tag in &["div", "span", "img", "p"] {
            assert!(!is_svg_element(tag), "{tag} should not be an SVG element");
        }
    }

    #[test]
    fn test_camel_to_kebab_presentation_attrs() {
        assert_eq!(camel_to_kebab("strokeWidth"), "stroke-width");
        assert_eq!(camel_to_kebab("fillOpacity"), "fill-opacity");
        assert_eq!(camel_to_kebab("stopColor"), "stop-color");
        assert_eq!(camel_to_kebab("fontFamily"), "font-family");
        assert_eq!(camel_to_kebab("strokeLinecap"), "stroke-linecap");
        assert_eq!(camel_to_kebab("strokeDasharray"), "stroke-dasharray");
    }

    #[test]
    fn test_camel_to_kebab_preserves_mixed_case() {
        assert_eq!(camel_to_kebab("viewBox"), "viewBox");
        assert_eq!(camel_to_kebab("gradientUnits"), "gradientUnits");
        assert_eq!(camel_to_kebab("preserveAspectRatio"), "preserveAspectRatio");
        assert_eq!(camel_to_kebab("spreadMethod"), "spreadMethod");
    }

    #[test]
    fn test_camel_to_kebab_passthrough() {
        assert_eq!(camel_to_kebab("fill"), "fill");
        assert_eq!(camel_to_kebab("stroke"), "stroke");
        assert_eq!(camel_to_kebab("opacity"), "opacity");
        assert_eq!(camel_to_kebab("transform"), "transform");
        assert_eq!(camel_to_kebab("d"), "d");
        assert_eq!(camel_to_kebab("cx"), "cx");
        assert_eq!(camel_to_kebab("r"), "r");
        assert_eq!(camel_to_kebab("x"), "x");
        assert_eq!(camel_to_kebab("y"), "y");
    }

    #[test]
    fn test_escape_xml() {
        assert_eq!(escape_xml("a&b"), "a&amp;b");
        assert_eq!(escape_xml("<tag>"), "&lt;tag&gt;");
        assert_eq!(escape_xml("say \"hi\""), "say &quot;hi&quot;");
        assert_eq!(escape_xml("normal"), "normal");
    }

    #[test]
    fn test_jsx_to_svg_style_color_for_current_color() {
        let element = JsxElement {
            element_type: "svg".to_string(),
            props: serde_json::json!({
                "xmlns": "http://www.w3.org/2000/svg",
                "viewBox": "0 0 10 10",
                "style": {
                    "color": "#f0f6fc",
                    "marginRight": "20px",
                    "display": "flex"
                }
            }),
            children: vec![JsxChild::Element(Box::new(JsxElement {
                element_type: "g".to_string(),
                props: serde_json::json!({ "fill": "currentColor" }),
                children: vec![JsxChild::Element(Box::new(JsxElement {
                    element_type: "path".to_string(),
                    props: serde_json::json!({ "d": "M0 0h10v10H0z" }),
                    children: vec![],
                }))],
            }))],
        };

        let svg = jsx_to_svg_string(&element);
        assert!(
            svg.contains("color=\"#f0f6fc\""),
            "style.color should become an SVG attribute: {svg}"
        );
        assert!(!svg.contains("margin"), "layout-only styles must not become SVG attrs: {svg}");
        assert!(!svg.contains("display"), "layout-only styles must not become SVG attrs: {svg}");
        assert!(svg.contains("fill=\"currentColor\""));

        let options = Options::default();
        let result = Tree::from_str(&svg, &options, &Resolvers::default());
        assert!(result.is_ok(), "usvg failed to parse currentColor SVG: {:?}", result.err());
    }

    #[test]
    fn test_jsx_to_svg_rejects_custom_properties_and_vendor_prefixes() {
        let element = JsxElement {
            element_type: "svg".to_string(),
            props: serde_json::json!({
                "xmlns": "http://www.w3.org/2000/svg",
                "viewBox": "0 0 10 10",
                "style": {
                    "--accent": "#fff",
                    "-webkit-text-stroke": "1px red",
                    "color": "#f0f6fc"
                }
            }),
            children: vec![],
        };

        let svg = jsx_to_svg_string(&element);
        assert!(svg.contains("color=\"#f0f6fc\""));
        assert!(!svg.contains("--accent"), "custom properties must not become SVG attrs: {svg}");
        assert!(!svg.contains("webkit"), "vendor-prefixed styles must not become SVG attrs: {svg}");
    }

    #[test]
    fn test_jsx_to_svg_prop_fill_wins_over_style() {
        let element = JsxElement {
            element_type: "path".to_string(),
            props: serde_json::json!({
                "d": "M0 0h10v10H0z",
                "fill": "#fff",
                "style": { "fill": "#000", "strokeWidth": 2 }
            }),
            children: vec![],
        };
        let svg = jsx_to_svg_string(&element);
        assert!(svg.contains("fill=\"#fff\""));
        assert!(!svg.contains("fill=\"#000\""));
        assert!(svg.contains("stroke-width=\"2\""));
    }

    #[test]
    fn test_jsx_to_svg_simple_path() {
        let element = JsxElement {
            element_type: "svg".to_string(),
            props: serde_json::json!({
                "xmlns": "http://www.w3.org/2000/svg",
                "viewBox": "0 0 100 100",
                "width": "100",
                "height": "100"
            }),
            children: vec![JsxChild::Element(Box::new(JsxElement {
                element_type: "path".to_string(),
                props: serde_json::json!({ "d": "M0 0 L100 100", "fill": "#fff" }),
                children: vec![],
            }))],
        };
        let svg = jsx_to_svg_string(&element);
        assert!(svg.contains("<svg"));
        assert!(svg.contains("viewBox=\"0 0 100 100\""));
        assert!(svg.contains("<path"));
        assert!(svg.contains("fill=\"#fff\""));
        assert!(svg.contains("</svg>"));
    }

    #[test]
    fn test_jsx_to_svg_self_closing_leaf() {
        let element = JsxElement {
            element_type: "circle".to_string(),
            props: serde_json::json!({ "cx": "50", "cy": "50", "r": "25" }),
            children: vec![],
        };
        let mut buf = String::new();
        write_element(&element, &mut buf);
        assert!(buf.ends_with("/>"));
        assert!(!buf.contains("</circle>"));
    }

    #[test]
    fn test_jsx_to_svg_nested_g_inherits_fill() {
        let element = JsxElement {
            element_type: "svg".to_string(),
            props: serde_json::json!({ "xmlns": "http://www.w3.org/2000/svg", "viewBox": "0 0 10 10" }),
            children: vec![JsxChild::Element(Box::new(JsxElement {
                element_type: "g".to_string(),
                props: serde_json::json!({ "fill": "#ff0000" }),
                children: vec![JsxChild::Element(Box::new(JsxElement {
                    element_type: "rect".to_string(),
                    props: serde_json::json!({ "x": "0", "y": "0", "width": "10", "height": "10" }),
                    children: vec![],
                }))],
            }))],
        };
        let svg = jsx_to_svg_string(&element);
        assert!(svg.contains("fill=\"#ff0000\""));
        assert!(svg.contains("<rect"));
        assert!(svg.contains("</g>"));
    }

    #[test]
    fn test_jsx_to_svg_rari_logo_parses_with_resvg() {
        let element = JsxElement {
            element_type: "svg".to_string(),
            props: serde_json::json!({
                "xmlns": "http://www.w3.org/2000/svg",
                "width": "437",
                "height": "145",
                "fill": "none",
                "viewBox": "0 0 437 145"
            }),
            children: vec![JsxChild::Element(Box::new(JsxElement {
                element_type: "g".to_string(),
                props: serde_json::json!({}),
                children: vec![JsxChild::Element(Box::new(JsxElement {
                    element_type: "g".to_string(),
                    props: serde_json::json!({ "fill": "#fff" }),
                    children: vec![
                        JsxChild::Element(Box::new(JsxElement {
                            element_type: "path".to_string(),
                            props: serde_json::json!({ "d": "m436.808 0-5.6 24.6h-46.2l5.6-24.6zm-8.2 35.2-24.4 106h-46.2l24.6-106z" }),
                            children: vec![],
                        })),
                        JsxChild::Element(Box::new(JsxElement {
                            element_type: "path".to_string(),
                            props: serde_json::json!({ "d": "M253.303 64.8q0 7.4-2.6 18.6l-9.2 40q-1 3.6-1 7.6 0 1.4 2.2 10.2h-49.4q-.6-5.6.2-11.8-10.8 5.8-12.2 6.6-17.8 8.4-39.8 8.4-8.6 0-15.4-1.6a45 45 0 0 1-6.8-2.2q-3.4-1.4-8.8-4.6-5.2-3.4-8.6-9.2-3.2-6-3.2-13.8 0-5 1.6-9.8 4.6-13 16.8-19.2 2.4-1.2 5.4-2.2 3-1.2 6.6-1.8 3.8-.8 6.8-1.4 3.2-.6 7.8-1 4.6-.6 7.2-.8 2.8-.4 7.8-.6t6.8-.2q2-.2 6.8-.4 5-.2 5.8-.2 4.4-.2 13.4-.4 9-.4 13.4-.6.8-5.8-1.4-9.2-4-6.6-20.2-6.6-14.8 0-20.2 3.8-1.6 1.2-4.2 5.4h-45.6q4.6-12.4 8.2-16.8 5.2-6.4 13.6-10.6t19-5.8 18.2-2q7.6-.6 17.8-.6 37.6 0 51.2 8.6 12 7.6 12 24.2m-53 29.4q-16.8-1-32.2 1.4-11 1.6-15.2 4-5.2 2.6-5.2 7.6 0 2.2 1.8 4.8 3.8 4.6 13 4.6 23.8 0 34-14.4 2-2.6 3.8-8" }),
                            children: vec![],
                        })),
                        JsxChild::Element(Box::new(JsxElement {
                            element_type: "path".to_string(),
                            props: serde_json::json!({ "d": "m108.4 33-9.6 41.6q-7.8-2.2-15.6-2.2-12.8 0-19.2 6.4-2.6 2.6-4.8 8.2-3 8.4-13 54.2H0l24.4-106h46l-3.8 16.6q4.8-5.6 7.6-8 12.4-11.4 27-11.4 3.6 0 7.2.6" }),
                            children: vec![],
                        })),
                    ],
                }))],
            }))],
        };

        let svg = jsx_to_svg_string(&element);
        assert!(svg.contains("viewBox=\"0 0 437 145\""));
        assert!(svg.contains("fill=\"#fff\""));

        let options = Options::default();
        let result = Tree::from_str(&svg, &options, &Resolvers::default());
        assert!(result.is_ok(), "usvg failed to parse Rari logo: {:?}", result.err());
    }

    #[test]
    fn test_jsx_to_svg_gradient() {
        let element = JsxElement {
            element_type: "svg".to_string(),
            props: serde_json::json!({ "xmlns": "http://www.w3.org/2000/svg", "viewBox": "0 0 100 100" }),
            children: vec![
                JsxChild::Element(Box::new(JsxElement {
                    element_type: "defs".to_string(),
                    props: serde_json::json!({}),
                    children: vec![JsxChild::Element(Box::new(JsxElement {
                        element_type: "linearGradient".to_string(),
                        props: serde_json::json!({ "id": "grad1", "gradientUnits": "userSpaceOnUse" }),
                        children: vec![
                            JsxChild::Element(Box::new(JsxElement {
                                element_type: "stop".to_string(),
                                props: serde_json::json!({ "offset": "0", "stopColor": "#ff0000" }),
                                children: vec![],
                            })),
                            JsxChild::Element(Box::new(JsxElement {
                                element_type: "stop".to_string(),
                                props: serde_json::json!({ "offset": "1", "stopColor": "#0000ff" }),
                                children: vec![],
                            })),
                        ],
                    }))],
                })),
                JsxChild::Element(Box::new(JsxElement {
                    element_type: "rect".to_string(),
                    props: serde_json::json!({ "x": "0", "y": "0", "width": "100", "height": "100", "fill": "url(#grad1)" }),
                    children: vec![],
                })),
            ],
        };
        let svg = jsx_to_svg_string(&element);
        assert!(svg.contains("linearGradient"));
        assert!(svg.contains("gradientUnits=\"userSpaceOnUse\""));
        assert!(svg.contains("stop-color=\"#ff0000\""));

        let options = Options::default();
        let result = Tree::from_str(&svg, &options, &Resolvers::default());
        assert!(result.is_ok(), "usvg failed to parse gradient SVG: {:?}", result.err());
    }
}
