#[non_exhaustive]
pub struct RscJsLoader;

fn create_js_wrapper(js_code: &str) -> String {
    format!(
        r"
        (function() {{
            try {{
                {js_code}
            }} catch (error) {{
                throw error;
            }}
        }})()
        "
    )
}

impl RscJsLoader {
    #[expect(clippy::too_many_lines)]
    pub fn create_module_operation_script(
        component_id: &str,
        operation: RscModuleOperation,
    ) -> String {
        match operation {
            RscModuleOperation::Load { module_specifier } => {
                format!(
                    r#"
                    (function() {{
                        try {{

                            import("{module_specifier}").then(module => {{
                                try {{
                                    if (typeof globalThis.RscModuleManager?.register === 'function') {{
                                        const result = globalThis.RscModuleManager.register(module, "{component_id}");

                                        let isAsync = false;
                                        if (module.default && typeof module.default === 'function') {{
                                            isAsync = module.default.constructor.name === 'AsyncFunction' ||
                                                     module.default.toString().includes('async function');
                                        }}

                                        return {{ success: true, module: "{component_id}", exports: result.exportCount, async: isAsync }};
                                    }} else if (typeof globalThis.registerModule === 'function') {{
                                        const result = globalThis.registerModule(module, "{component_id}");
                                        return {{ success: true, module: "{component_id}", exports: result.exportCount }};
                                    }}
                                }} catch (registrationError) {{
                                    // Silently handle registration errors
                                }}
                            }}).catch(importError => {{
                                // Silently handle import errors
                            }});

                            return {{ success: true, module: "{component_id}", loading: true }};
                        }} catch (error) {{
                            return {{ success: false, error: error.message }};
                        }}
                    }})()
                    "#
                )
            }
            RscModuleOperation::Register { dependencies_json } => {
                format!(
                    r#"
                    (async function() {{
                        try {{
                            globalThis['~rsc'].moduleDependencies = globalThis['~rsc'].moduleDependencies || {{}};
                            globalThis['~rsc'].moduleDependencies["{component_id}"] = {dependencies_json};

                            globalThis['~rsc'].modules = globalThis['~rsc'].modules || {{}};
                            if (!globalThis['~rsc'].modules["{component_id}"]) {{
                                let componentFunction = null;

                                if (typeof globalThis["{component_id}"] === 'function') {{
                                    componentFunction = globalThis["{component_id}"];
                                }} else if (globalThis['~rsc'].functions && typeof globalThis['~rsc'].functions["{component_id}"] === 'function') {{
                                    componentFunction = globalThis['~rsc'].functions["{component_id}"];
                                }} else if (globalThis['~rsc'].functions && typeof globalThis['~rsc'].functions["fn_{component_id}"] === 'function') {{
                                    componentFunction = globalThis['~rsc'].functions["fn_{component_id}"];
                                }}

                                if (componentFunction) {{
                                    globalThis['~rsc'].modules["{component_id}"] = {{ default: componentFunction }};
                                }} else {{
                                    globalThis['~rsc'].modules["{component_id}"] = {{}};
                                }}
                            }}

                            for (const dep of {dependencies_json}) {{
                                const depName = dep.split('/').pop().replace(/\.\w+$/, '');

                                let resolvedModule = null;

                                if (globalThis['~rsc'].modules && globalThis['~rsc'].modules[depName]) {{
                                    resolvedModule = globalThis['~rsc'].modules[depName];
                                }}

                                if (!resolvedModule) {{
                                    const pathVariants = [
                                        `lib_${{depName}}`,
                                        `utils_${{depName}}`,
                                        `helpers_${{depName}}`,
                                        depName
                                    ];

                                    for (const variant of pathVariants) {{
                                        if (globalThis['~rsc'].modules && globalThis['~rsc'].modules[variant]) {{
                                            resolvedModule = globalThis['~rsc'].modules[variant];
                                            break;
                                        }}
                                    }}
                                }}

                                if (!globalThis['~rsc'].modules[depName]) {{
                                    globalThis['~rsc'].modules[depName] = resolvedModule || new Proxy({{}}, {{
                                        get: function(target, prop) {{
                                            if (resolvedModule && resolvedModule[prop]) {{
                                                return resolvedModule[prop];
                                            }}

                                            if (typeof globalThis.RscModuleManager?.getFunction === 'function') {{
                                                const fn = globalThis.RscModuleManager.getFunction(prop);
                                                if (fn) {{
                                                    return fn;
                                                }}
                                            }}

                                            if (typeof globalThis.getServerFunction === 'function') {{
                                                const fn = globalThis.getServerFunction(prop);
                                                if (fn) {{
                                                    return fn;
                                                }}
                                            }}

                                            if (globalThis['~rsc'].functions && globalThis['~rsc'].functions[prop]) {{
                                                return globalThis['~rsc'].functions[prop];
                                            }}

                                            const moduleSpecificKey = `${{depName}}_${{prop}}`;
                                            if (globalThis['~rsc'].functions && globalThis['~rsc'].functions[moduleSpecificKey]) {{
                                                return globalThis['~rsc'].functions[moduleSpecificKey];
                                            }}

                                            return function(...args) {{
                                                throw new Error(`Function ${{prop}} not available in module ${{depName}}`);
                                            }};
                                        }}
                                    }});
                                }}
                            }}

                            if (!globalThis['~rsc'].modules["{component_id}"] || Object.keys(globalThis['~rsc'].modules["{component_id}"]).length === 0) {{
                                let componentFunction = null;

                                if (typeof globalThis["{component_id}"] === 'function') {{
                                    componentFunction = globalThis["{component_id}"];
                                }} else if (globalThis['~rsc'].functions && typeof globalThis['~rsc'].functions["{component_id}"] === 'function') {{
                                    componentFunction = globalThis['~rsc'].functions["{component_id}"];
                                }} else if (globalThis['~rsc'].functions && typeof globalThis['~rsc'].functions["fn_{component_id}"] === 'function') {{
                                    componentFunction = globalThis['~rsc'].functions["fn_{component_id}"];
                                }}

                                if (componentFunction) {{
                                    globalThis['~rsc'].modules["{component_id}"] = {{ default: componentFunction }};
                                }}
                            }}

                            return {{ success: true, component: "{component_id}", dependencies: {dependencies_json}.length }};
                        }} catch (error) {{
                            return {{ success: false, error: error.message }};
                        }}
                    }})()
                    "#
                )
            }
            RscModuleOperation::PostRegister => {
                format!(
                    r#"
                    (function() {{
                        try {{
                            globalThis['~rsc'].modules = globalThis['~rsc'].modules || {{}};

                            let componentFunction = null;
                            let attempts = 0;
                            const maxAttempts = 5;

                            const findComponent = () => {{
                                if (typeof globalThis["{component_id}"] === 'function') {{
                                    return globalThis["{component_id}"];
                                }} else if (globalThis['~rsc'].functions && typeof globalThis['~rsc'].functions["{component_id}"] === 'function') {{
                                    return globalThis['~rsc'].functions["{component_id}"];
                                }} else if (globalThis['~rsc'].functions && typeof globalThis['~rsc'].functions["fn_{component_id}"] === 'function') {{
                                    return globalThis['~rsc'].functions["fn_{component_id}"];
                                }}
                                return null;
                            }};

                            componentFunction = findComponent();

                            while (!componentFunction && attempts < maxAttempts) {{
                                attempts++;

                                const start = Date.now();
                                while (Date.now() - start < 20) {{
                                }}

                                componentFunction = findComponent();
                                if (componentFunction) {{
                                    break;
                                }}
                            }}

                            if (componentFunction) {{
                                const isAsync = componentFunction.constructor.name === 'AsyncFunction' ||
                                               componentFunction.toString().includes('async function');

                                globalThis['~rsc'].modules["{component_id}"] = {{ default: componentFunction }};

                                return {{ success: true, component: "{component_id}", function_found: true, async: isAsync }};
                            }} else {{
                                return {{
                                    success: false,
                                    component: "{component_id}",
                                    function_found: false
                                }};
                            }}
                        }} catch (error) {{
                            return {{ success: false, error: error.message }};
                        }}
                    }})()
                    "#
                )
            }
        }
    }

    pub fn create_component_verification_script(
        component_id: &str,
        hashed_component_id: &str,
    ) -> String {
        let verification_code = format!(
            r#"
            let isRegistered = false;
            const details = {{
                availableGlobals: [],
                componentName: "{component_id}",
                hashedName: "{hashed_component_id}",
                foundInRegistry: false,
                foundAsGlobal: false,
                foundAsHashedGlobal: false,
                registryContents: []
            }};

            if (globalThis['~rsc'].modules) {{
                details.registryContents = Object.keys(globalThis['~rsc'].modules);
                if (globalThis['~rsc'].modules["{component_id}"]) {{
                    isRegistered = true;
                    details.foundInRegistry = true;
                }}
            }}

            if (typeof globalThis["{component_id}"] === 'function') {{
                isRegistered = true;
                details.foundAsGlobal = true;
            }}

            if (typeof globalThis["{hashed_component_id}"] === 'function') {{
                isRegistered = true;
                details.foundAsHashedGlobal = true;
            }}

            details.availableGlobals = Object.keys(globalThis)
                .filter(k => typeof globalThis[k] === 'function' && k.match(/^[A-Z]/))
                .slice(0, 10);

            return {{
                success: isRegistered,
                details: details
            }};
            "#
        );

        create_js_wrapper(&verification_code)
    }
}

#[derive(Debug, Clone)]
#[non_exhaustive]
pub enum RscModuleOperation {
    Load { module_specifier: String },
    PostRegister,
    Register { dependencies_json: String },
}
