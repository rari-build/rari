use std::{ffi::c_void, fs::OpenOptions, io::Write, ptr::null_mut};

type Env = *mut c_void;
type Value = *mut c_void;
type Info = *mut c_void;
type Reference = *mut c_void;
type Callback = unsafe extern "C" fn(Env, Info) -> Value;
type Hook = unsafe extern "C" fn(*mut c_void);
type AsyncHook = unsafe extern "C" fn(*mut c_void, *mut c_void);
type Finalize = unsafe extern "C" fn(Env, *mut c_void, *mut c_void);

const UINT32_ARRAY: i32 = 6;

unsafe extern "C" {
    fn napi_create_function(
        env: Env,
        name: *const u8,
        length: usize,
        callback: Callback,
        data: *mut c_void,
        result: *mut Value,
    ) -> i32;
    fn napi_set_named_property(env: Env, object: Value, name: *const u8, value: Value) -> i32;
    fn napi_get_cb_info(
        env: Env,
        info: Info,
        argc: *mut usize,
        argv: *mut Value,
        this: *mut Value,
        data: *mut *mut c_void,
    ) -> i32;
    fn napi_get_value_string_utf8(
        env: Env,
        value: Value,
        buffer: *mut u8,
        size: usize,
        copied: *mut usize,
    ) -> i32;
    fn napi_wrap(
        env: Env,
        object: Value,
        data: *mut c_void,
        finalize: Finalize,
        hint: *mut c_void,
        result: *mut *mut c_void,
    ) -> i32;
    fn napi_add_env_cleanup_hook(env: Env, hook: Hook, data: *mut c_void) -> i32;
    fn napi_add_async_cleanup_hook(
        env: Env,
        hook: AsyncHook,
        data: *mut c_void,
        handle: *mut *mut c_void,
    ) -> i32;
    fn napi_remove_async_cleanup_hook(handle: *mut c_void) -> i32;
    fn napi_remove_wrap(env: Env, object: Value, data: *mut *mut c_void) -> i32;
    fn napi_create_reference(env: Env, value: Value, count: u32, result: *mut Reference) -> i32;
    fn napi_get_reference_value(env: Env, reference: Reference, result: *mut Value) -> i32;
    fn node_api_post_finalizer(
        env: Env,
        finalize: Finalize,
        data: *mut c_void,
        hint: *mut c_void,
    ) -> i32;
    fn napi_create_object(env: Env, result: *mut Value) -> i32;
    fn napi_create_typedarray(
        env: Env,
        kind: i32,
        length: usize,
        buffer: Value,
        offset: usize,
        result: *mut Value,
    ) -> i32;
}

enum Then {
    Stop,
    Unwrap(Reference),
    WrapAnother,
    Post,
}

struct Wrapped {
    log: String,
    name: String,
    then: Then,
}

unsafe fn arguments<const N: usize>(env: Env, info: Info) -> [Value; N] {
    let mut values = [null_mut(); N];
    let mut count = N;
    unsafe { napi_get_cb_info(env, info, &mut count, values.as_mut_ptr(), null_mut(), null_mut()) };
    values
}

unsafe fn text(env: Env, value: Value) -> String {
    let mut buffer = [0; 1024];
    let mut length = 0;
    unsafe { napi_get_value_string_utf8(env, value, buffer.as_mut_ptr(), 1024, &mut length) };
    String::from_utf8_lossy(&buffer[..length]).into_owned()
}

unsafe extern "C" fn log_finalized(env: Env, data: *mut c_void, _: *mut c_void) {
    let Wrapped { log, name, then } = *unsafe { Box::from_raw(data.cast::<Wrapped>()) };
    let mut object = null_mut();
    let status = unsafe { napi_create_object(env, &mut object) };
    let mut file = OpenOptions::new().create(true).append(true).open(&log).unwrap();
    writeln!(file, "{name} {status}").unwrap();
    match then {
        Then::Stop => {}
        Then::Unwrap(reference) => unsafe {
            let mut other = null_mut();
            let mut other_data = null_mut();
            napi_get_reference_value(env, reference, &mut other);
            napi_remove_wrap(env, other, &mut other_data);
        },
        Then::WrapAnother => unsafe {
            wrap_with(env, object, Wrapped { log, name: "another".into(), then: Then::Stop });
        },
        Then::Post => unsafe {
            let posted = Box::new(Wrapped { log, name: "posted".into(), then: Then::Stop });
            node_api_post_finalizer(env, log_finalized, Box::into_raw(posted).cast(), null_mut());
        },
    }
}

unsafe fn wrap_with(env: Env, object: Value, wrapped: Wrapped) {
    let data = Box::into_raw(Box::new(wrapped)).cast();
    unsafe { napi_wrap(env, object, data, log_finalized, null_mut(), null_mut()) };
}

/// `wrap(object, log, name)` appends `name` to the file `log` when `object` is finalized.
unsafe extern "C" fn wrap(env: Env, info: Info) -> Value {
    unsafe {
        let [object, log, name] = arguments(env, info);
        let wrapped = Wrapped { log: text(env, log), name: text(env, name), then: Then::Stop };
        wrap_with(env, object, wrapped);
    }
    null_mut()
}

/// Like `wrap`, and the finalizer then removes the wrap of the fourth argument.
unsafe extern "C" fn wrap_then_unwrap(env: Env, info: Info) -> Value {
    unsafe {
        let [object, log, name, other] = arguments(env, info);
        let mut reference = null_mut();
        napi_create_reference(env, other, 1, &mut reference);
        let then = Then::Unwrap(reference);
        wrap_with(env, object, Wrapped { log: text(env, log), name: text(env, name), then });
    }
    null_mut()
}

/// Like `wrap`, and the finalizer then wraps a new object named `another`.
unsafe extern "C" fn wrap_then_wrap(env: Env, info: Info) -> Value {
    unsafe {
        let [object, log, name] = arguments(env, info);
        let then = Then::WrapAnother;
        wrap_with(env, object, Wrapped { log: text(env, log), name: text(env, name), then });
    }
    null_mut()
}

/// Like `wrap`, and the finalizer then posts one named `posted`.
unsafe extern "C" fn wrap_then_post(env: Env, info: Info) -> Value {
    unsafe {
        let [object, log, name] = arguments(env, info);
        let then = Then::Post;
        wrap_with(env, object, Wrapped { log: text(env, log), name: text(env, name), then });
    }
    null_mut()
}

/// `post(log, name)` posts a finalizer that appends `name` to the file `log`.
unsafe extern "C" fn post(env: Env, info: Info) -> Value {
    unsafe {
        let [log, name] = arguments(env, info);
        let posted = Wrapped { log: text(env, log), name: text(env, name), then: Then::Stop };
        let data = Box::into_raw(Box::new(posted)).cast();
        node_api_post_finalizer(env, log_finalized, data, null_mut());
    }
    null_mut()
}

struct Hooked {
    env: Env,
    log: String,
    name: String,
    then_hook: Option<String>,
}

unsafe extern "C" fn log_cleanup(data: *mut c_void) {
    let mut hooked = unsafe { Box::from_raw(data.cast::<Hooked>()) };
    let mut file = OpenOptions::new().create(true).append(true).open(&hooked.log).unwrap();
    writeln!(file, "{}", hooked.name).unwrap();
    if let Some(name) = hooked.then_hook.take() {
        let env = hooked.env;
        let another = Box::new(Hooked { env, log: hooked.log.clone(), name, then_hook: None });
        unsafe { napi_add_env_cleanup_hook(env, log_cleanup, Box::into_raw(another).cast()) };
    }
}

unsafe extern "C" fn log_async_cleanup(handle: *mut c_void, data: *mut c_void) {
    unsafe {
        log_cleanup(data);
        napi_remove_async_cleanup_hook(handle);
    }
}

unsafe fn hooked(env: Env, info: Info, then_hook: Option<String>) -> *mut c_void {
    let [log, name] = unsafe { arguments(env, info) };
    let (log, name) = unsafe { (text(env, log), text(env, name)) };
    Box::into_raw(Box::new(Hooked { env, log, name, then_hook })).cast()
}

/// `hook(log, name)` appends `name` to the file `log` when the environment is cleaned up.
unsafe extern "C" fn hook(env: Env, info: Info) -> Value {
    unsafe { napi_add_env_cleanup_hook(env, log_cleanup, hooked(env, info, None)) };
    null_mut()
}

/// Like `hook`, and the hook then adds one named `another`.
unsafe extern "C" fn hook_then_hook(env: Env, info: Info) -> Value {
    unsafe {
        let data = hooked(env, info, Some("another".into()));
        napi_add_env_cleanup_hook(env, log_cleanup, data);
    }
    null_mut()
}

/// Like `hook`, with an asynchronous hook that removes itself when done.
unsafe extern "C" fn hook_async(env: Env, info: Info) -> Value {
    let mut handle = null_mut();
    unsafe {
        napi_add_async_cleanup_hook(env, log_async_cleanup, hooked(env, info, None), &mut handle);
    }
    null_mut()
}

/// `overflow(buffer)` asks for a view whose size in bytes wraps around to 0.
unsafe extern "C" fn overflow(env: Env, info: Info) -> Value {
    let mut view = null_mut();
    unsafe {
        let [buffer] = arguments(env, info);
        napi_create_typedarray(env, UINT32_ARRAY, usize::MAX / 4 + 1, buffer, 0, &mut view);
    }
    view
}

#[unsafe(no_mangle)]
unsafe extern "C" fn napi_register_module_v1(env: Env, exports: Value) -> Value {
    for (name, callback) in [
        (c"wrap", wrap as Callback),
        (c"wrapThenUnwrap", wrap_then_unwrap),
        (c"wrapThenWrap", wrap_then_wrap),
        (c"wrapThenPost", wrap_then_post),
        (c"post", post),
        (c"hook", hook),
        (c"hookThenHook", hook_then_hook),
        (c"hookAsync", hook_async),
        (c"overflow", overflow),
    ] {
        let mut function = null_mut();
        unsafe {
            let name = name.as_ptr().cast();
            napi_create_function(env, name, usize::MAX, callback, null_mut(), &mut function);
            napi_set_named_property(env, exports, name, function);
        }
    }
    exports
}
