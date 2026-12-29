use std::{ffi::c_void, fs::OpenOptions, io::Write, ptr::null_mut};

type Env = *mut c_void;
type Value = *mut c_void;
type Info = *mut c_void;
type Reference = *mut c_void;
type Callback = unsafe extern "C" fn(Env, Info) -> Value;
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
    fn napi_remove_wrap(env: Env, object: Value, data: *mut *mut c_void) -> i32;
    fn napi_create_reference(env: Env, value: Value, count: u32, result: *mut Reference) -> i32;
    fn napi_get_reference_value(env: Env, reference: Reference, result: *mut Value) -> i32;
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
