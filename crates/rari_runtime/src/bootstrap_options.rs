// Copyright 2018-2026 the Deno authors. MIT license.

use std::{env, thread};

#[derive(Clone)]
pub struct BootstrapOptions {
    pub args: Vec<String>,
    pub cpu_count: usize,
    pub no_color: bool,
    pub color_depth: i32,
    pub has_node_modules_dir: bool,
    pub locale: String,
    pub user_agent: String,
}

impl Default for BootstrapOptions {
    fn default() -> Self {
        let no_color = env::var_os("NO_COLOR").is_some_and(|value| !value.is_empty());
        let dumb = env::var_os("TERM").is_some_and(|value| value == "dumb");
        let force_color =
            env::var_os("FORCE_COLOR").is_some_and(|value| value != "0" && value != "false");
        let truecolor =
            env::var_os("COLORTERM").is_some_and(|value| value == "truecolor" || value == "24bit");
        Self {
            args: Vec::new(),
            cpu_count: thread::available_parallelism().map_or(1, usize::from),
            no_color,
            color_depth: match (no_color, dumb, force_color, truecolor) {
                (true, ..) | (false, true, false, _) => 1,
                (false, true, true, _) => 4,
                (false, false, _, true) => 24,
                (false, false, _, false) => 8,
            },
            has_node_modules_dir: false,
            locale: "en".to_string(),
            user_agent: "rari".to_string(),
        }
    }
}
