use parking_lot::RwLock;
use rustc_hash::FxHashSet;

use crate::{
    rendering::layout::layout_segment_path,
    server::{middleware::request_context::RequestContext, routing::app_router::LayoutEntry},
};

#[derive(Default)]
pub struct StaticLayouts(RwLock<FxHashSet<String>>);

impl StaticLayouts {
    pub(crate) fn record_render(&self, layouts: &[LayoutEntry], request_context: &RequestContext) {
        if !request_context.rendered_static() {
            return;
        }
        let rendered: Vec<String> =
            layouts.iter().map(|layout| layout_segment_path(&layout.file_path)).collect();
        if !self.contains_all(&rendered) {
            self.0.write().extend(rendered);
        }
    }

    pub(crate) fn contains_all(&self, layout_paths: &[String]) -> bool {
        let known = self.0.read();
        layout_paths.iter().all(|path| known.contains(path))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::server::routing::app_router::RouteFileEntry;

    fn layout(file_path: &str) -> LayoutEntry {
        LayoutEntry {
            entry: RouteFileEntry {
                path: "/".to_string(),
                file_path: file_path.to_string(),
                component_id: None,
                css: vec![],
                additional_paths: None,
            },
            parent_path: None,
            is_root: false,
        }
    }

    fn render(is_dynamic: bool) -> RequestContext {
        let request_context = RequestContext::new("/".to_string());
        request_context.record_render(is_dynamic, Vec::new());
        request_context
    }

    #[test]
    fn only_layouts_of_static_renders_are_known() {
        let layouts = StaticLayouts::default();
        let root = ["/".to_string()];
        let root_and_account = ["/".to_string(), "/account".to_string()];

        layouts.record_render(&[layout("layout.tsx"), layout("account/layout.tsx")], &render(true));
        assert!(!layouts.contains_all(&root));

        layouts.record_render(&[layout("layout.tsx")], &render(false));
        assert!(layouts.contains_all(&root));
        assert!(!layouts.contains_all(&root_and_account));
    }
}
