//! Archway Commerce Wasm function host for Shopify Functions.
//!
//! Runs a WASI preview1 function module inside `wasmi` with deterministic instruction fuel metering,
//! linear memory and stack limits matching Shopify's published caps, and a stdio-only sandbox
//! (no filesystem, no network, no clock, no randomness).
//!
//! The Wasm build (`src/functions/host.wasm`) exposes:
//! * `alloc(len) -> ptr`
//! * `dealloc(ptr, len)`
//! * `execute(wasm_ptr, wasm_len, cfg_ptr, cfg_len) -> ptr` (4-byte LE length + JSON `RunResponse`)
//! * `validate(wasm_ptr, wasm_len, cfg_ptr, cfg_len) -> ptr` (4-byte LE length + JSON `ValidateResponse`)

pub mod limits;
pub mod wasi;

use limits::{
    DEFAULT_INSTRUCTION_LIMIT, DEFAULT_MAX_INPUT_BYTES, DEFAULT_MAX_OUTPUT_BYTES,
    DEFAULT_MAX_STDERR_BYTES, DEFAULT_MEMORY_LIMIT_BYTES, DEFAULT_STACK_LIMIT_BYTES,
    MAX_MODULE_BYTES,
};
use serde::{Deserialize, Serialize};
use wasi::{ALLOWED_WASI_IMPORTS, HostTrap, WASI_MODULE, WasiState, register_wasi};
use wasmi::{Config, Engine, ExternType, Linker, Module, Store, TrapCode, errors::{ErrorKind, InstantiationError}};

fn default_export() -> String {
    "_start".to_string()
}
fn default_instruction_limit() -> u64 {
    DEFAULT_INSTRUCTION_LIMIT
}
fn default_memory_limit() -> usize {
    DEFAULT_MEMORY_LIMIT_BYTES
}
fn default_stack_limit() -> usize {
    DEFAULT_STACK_LIMIT_BYTES
}
fn default_max_input() -> usize {
    DEFAULT_MAX_INPUT_BYTES
}
fn default_max_output() -> usize {
    DEFAULT_MAX_OUTPUT_BYTES
}
fn default_max_stderr() -> usize {
    DEFAULT_MAX_STDERR_BYTES
}
fn default_max_module() -> usize {
    MAX_MODULE_BYTES
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RunConfig {
    pub input: String,
    #[serde(default = "default_export")]
    pub export_name: String,
    #[serde(default = "default_instruction_limit")]
    pub instruction_limit: u64,
    #[serde(default = "default_memory_limit")]
    pub memory_limit_bytes: usize,
    #[serde(default = "default_stack_limit")]
    pub stack_limit_bytes: usize,
    #[serde(default = "default_max_input")]
    pub max_input_bytes: usize,
    #[serde(default = "default_max_output")]
    pub max_output_bytes: usize,
    #[serde(default = "default_max_stderr")]
    pub max_stderr_bytes: usize,
    #[serde(default = "default_max_module")]
    pub max_module_bytes: usize,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ValidateConfig {
    #[serde(default = "default_export")]
    pub export_name: String,
    #[serde(default = "default_memory_limit")]
    pub memory_limit_bytes: usize,
    #[serde(default = "default_max_module")]
    pub max_module_bytes: usize,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum ErrorCode {
    InvalidRequest,
    InvalidModule,
    ModuleTooLarge,
    DisallowedImport,
    MissingExport,
    InputLimitExceeded,
    InstructionLimitExceeded,
    MemoryLimitExceeded,
    StackOverflow,
    OutputLimitExceeded,
    NonZeroExit,
    RuntimeTrap,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "status", rename_all = "lowercase")]
pub enum RunResponse {
    #[serde(rename_all = "camelCase")]
    Success {
        output: String,
        stderr: String,
        instructions: u64,
        fuel_limit: u64,
        memory_bytes: usize,
    },
    #[serde(rename_all = "camelCase")]
    Error {
        error_code: ErrorCode,
        message: String,
        stderr: String,
        instructions: u64,
        fuel_limit: u64,
        memory_bytes: usize,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "status", rename_all = "lowercase")]
pub enum ValidateResponse {
    #[serde(rename_all = "camelCase")]
    Valid {
        exports: Vec<String>,
        imports: Vec<String>,
    },
    #[serde(rename_all = "camelCase")]
    Invalid {
        error_code: ErrorCode,
        message: String,
    },
}

fn build_engine(stack_limit_bytes: usize) -> Engine {
    let mut cfg = Config::default();
    cfg.consume_fuel(true);
    let capped_stack = stack_limit_bytes.clamp(64 * 1024, DEFAULT_STACK_LIMIT_BYTES);
    cfg.set_min_stack_height(16 * 1024);
    cfg.set_max_stack_height(capped_stack);
    cfg.set_max_recursion_depth(1024);
    Engine::new(&cfg)
}

fn check_module(
    engine: &Engine,
    wasm: &[u8],
    export_name: &str,
    max_module_bytes: usize,
    memory_limit_bytes: usize,
) -> Result<(Module, Vec<String>, Vec<String>), (ErrorCode, String)> {
    if wasm.is_empty() {
        return Err((ErrorCode::InvalidModule, "Wasm module is empty".to_string()));
    }
    if wasm.len() > max_module_bytes {
        return Err((
            ErrorCode::ModuleTooLarge,
            format!("Wasm module size {} exceeds limit of {} bytes", wasm.len(), max_module_bytes),
        ));
    }
    let module = Module::new(engine, wasm)
        .map_err(|e| (ErrorCode::InvalidModule, format!("Invalid Wasm module: {e}")))?;

    let mut imports = Vec::new();
    for import in module.imports() {
        let qualified = format!("{}.{}", import.module(), import.name());
        if import.module() != WASI_MODULE || !ALLOWED_WASI_IMPORTS.contains(&import.name()) {
            return Err((
                ErrorCode::DisallowedImport,
                format!("Disallowed Wasm import: {qualified}"),
            ));
        }
        imports.push(qualified);
    }

    let mut exports = Vec::new();
    let mut has_target = false;
    let mut has_memory = false;
    for export in module.exports() {
        let name = export.name().to_string();
        if name == export_name && matches!(export.ty(), ExternType::Func(ft) if ft.params().is_empty() && ft.results().is_empty()) {
            has_target = true;
        }
        if name == "memory" && let ExternType::Memory(mt) = export.ty() {
            has_memory = true;
            let initial_bytes = (mt.minimum() as u128).saturating_mul(65_536);
            if initial_bytes > memory_limit_bytes as u128 {
                return Err((
                    ErrorCode::MemoryLimitExceeded,
                    format!("Module initial memory ({initial_bytes} bytes) exceeds limit of {memory_limit_bytes} bytes"),
                ));
            }
        }
        exports.push(name);
    }

    if !has_target {
        return Err((
            ErrorCode::MissingExport,
            format!("Wasm module does not export zero-arg function `{export_name}`"),
        ));
    }
    if !has_memory {
        return Err((
            ErrorCode::InvalidModule,
            "Wasm module must export linear memory `memory`".to_string(),
        ));
    }

    Ok((module, exports, imports))
}

/// Links and instantiates `module` with no fuel, under the limits a run has: every import's kind and signature, every memory and
/// every table, exported or not. A start function traps on its first instruction, so no guest code runs.
fn check_instantiation(engine: &Engine, module: &Module, memory_limit_bytes: usize) -> Result<(), (ErrorCode, String)> {
    let mut store = Store::new(engine, WasiState::new(Vec::new(), 0, 0, memory_limit_bytes));
    store.limiter(|s| &mut s.limiter);
    let mut linker = Linker::<WasiState>::new(engine);
    let setup = store.set_fuel(0).and_then(|()| register_wasi(&mut linker));
    if let Err(e) = setup {
        return Err((ErrorCode::InvalidRequest, format!("Failed to prepare validation: {e}")));
    }
    let Err(e) = linker.instantiate_and_start(&mut store, module) else {
        return Ok(());
    };
    if e.as_trap_code() == Some(TrapCode::OutOfFuel) {
        return Ok(());
    }
    if store.data().limiter.memory_exceeded {
        return Err((
            ErrorCode::MemoryLimitExceeded,
            format!("Module memory exceeds limit of {memory_limit_bytes} bytes"),
        ));
    }
    if matches!(
        e.kind(),
        ErrorKind::Linker(_)
            | ErrorKind::Instantiation(
                InstantiationError::ImportTypeMismatch { .. }
                    | InstantiationError::FuncTypeMismatch { .. }
                    | InstantiationError::GlobalTypeMismatch { .. }
            )
    ) {
        return Err((ErrorCode::DisallowedImport, format!("Disallowed Wasm import: {e}")));
    }
    Err((ErrorCode::InvalidModule, format!("Wasm module cannot be instantiated: {e}")))
}

pub fn validate_module(wasm: &[u8], cfg: &ValidateConfig) -> ValidateResponse {
    let engine = build_engine(DEFAULT_STACK_LIMIT_BYTES);
    let checked = check_module(&engine, wasm, &cfg.export_name, cfg.max_module_bytes, cfg.memory_limit_bytes)
        .and_then(|(module, exports, imports)| {
            check_instantiation(&engine, &module, cfg.memory_limit_bytes).map(|()| (exports, imports))
        });
    match checked {
        Ok((exports, imports)) => ValidateResponse::Valid { exports, imports },
        Err((error_code, message)) => ValidateResponse::Invalid { error_code, message },
    }
}

pub fn execute_module(wasm: &[u8], cfg: &RunConfig) -> RunResponse {
    let fuel_limit = cfg.instruction_limit.max(1);
    let err_early = |error_code: ErrorCode, message: String| RunResponse::Error {
        error_code,
        message,
        stderr: String::new(),
        instructions: 0,
        fuel_limit,
        memory_bytes: 0,
    };

    if cfg.input.len() > cfg.max_input_bytes {
        return err_early(
            ErrorCode::InputLimitExceeded,
            format!("Input JSON size {} exceeds limit of {} bytes", cfg.input.len(), cfg.max_input_bytes),
        );
    }

    let engine = build_engine(cfg.stack_limit_bytes);
    let (module, _exports, _imports) = match check_module(
        &engine,
        wasm,
        &cfg.export_name,
        cfg.max_module_bytes,
        cfg.memory_limit_bytes,
    ) {
        Ok(ok) => ok,
        Err((code, msg)) => return err_early(code, msg),
    };

    let state = WasiState::new(
        cfg.input.as_bytes().to_vec(),
        cfg.max_output_bytes,
        cfg.max_stderr_bytes,
        cfg.memory_limit_bytes,
    );
    let mut store = Store::new(&engine, state);
    store.limiter(|s| &mut s.limiter);
    if let Err(e) = store.set_fuel(fuel_limit) {
        return err_early(ErrorCode::RuntimeTrap, format!("Failed to set fuel: {e}"));
    }

    let mut linker = Linker::<WasiState>::new(&engine);
    if let Err(e) = register_wasi(&mut linker) {
        return err_early(ErrorCode::RuntimeTrap, format!("Failed to register WASI: {e}"));
    }

    let instance = match linker.instantiate_and_start(&mut store, &module) {
        Ok(inst) => inst,
        Err(e) => return classify_error(&store, fuel_limit, e),
    };

    // Capture initial exported memory size in peak tracking.
    if let Some(mem) = instance.get_memory(&store, "memory") {
        let initial = mem.data(&store).len();
        let peak = &mut store.data_mut().limiter.peak_memory_bytes;
        *peak = (*peak).max(initial);
    }

    // For WASI reactor modules targeting a named export other than `_start`, call `_initialize` if present.
    if cfg.export_name != "_start"
        && let Ok(init_fn) = instance.get_typed_func::<(), ()>(&store, "_initialize")
        && let Err(e) = init_fn.call(&mut store, ())
    {
        return classify_error(&store, fuel_limit, e);
    }

    let entry = match instance.get_typed_func::<(), ()>(&store, &cfg.export_name) {
        Ok(f) => f,
        Err(e) => {
            return err_early(
                ErrorCode::MissingExport,
                format!("Export `{}` has wrong signature: {e}", cfg.export_name),
            );
        }
    };

    let call_result = entry.call(&mut store, ());
    let instructions = fuel_limit.saturating_sub(store.get_fuel().unwrap_or(0));
    if let Some(mem) = instance.get_memory(&store, "memory") {
        let len = mem.data(&store).len();
        let peak = &mut store.data_mut().limiter.peak_memory_bytes;
        *peak = (*peak).max(len);
    }

    match call_result {
        Ok(()) => build_success(&store, instructions, fuel_limit),
        Err(e) => {
            if let Some(HostTrap::ProcExit(0)) = e.downcast_ref::<HostTrap>() {
                return build_success(&store, instructions, fuel_limit);
            }
            classify_error(&store, fuel_limit, e)
        }
    }
}

fn build_success(store: &Store<WasiState>, instructions: u64, fuel_limit: u64) -> RunResponse {
    let data = store.data();
    let stderr = String::from_utf8_lossy(&data.stderr).into_owned();
    let memory_bytes = data.limiter.peak_memory_bytes;
    match String::from_utf8(data.stdout.clone()) {
        Ok(output) => RunResponse::Success {
            output,
            stderr,
            instructions,
            fuel_limit,
            memory_bytes,
        },
        Err(_) => RunResponse::Error {
            error_code: ErrorCode::RuntimeTrap,
            message: "Function stdout is not valid UTF-8".to_string(),
            stderr,
            instructions,
            fuel_limit,
            memory_bytes,
        },
    }
}

fn classify_error(store: &Store<WasiState>, fuel_limit: u64, err: wasmi::Error) -> RunResponse {
    let instructions = fuel_limit.saturating_sub(store.get_fuel().unwrap_or(0));
    let data = store.data();
    let stderr = String::from_utf8_lossy(&data.stderr).into_owned();
    let memory_bytes = data.limiter.peak_memory_bytes;

    let (error_code, message) = if let Some(host_trap) = err.downcast_ref::<HostTrap>() {
        match host_trap {
            HostTrap::ProcExit(code) => (ErrorCode::NonZeroExit, format!("Function exited with status {code}")),
            HostTrap::OutputLimitExceeded => (
                ErrorCode::OutputLimitExceeded,
                format!("Function stdout exceeded limit of {} bytes", data.max_output_bytes),
            ),
        }
    } else if data.output_exceeded {
        (
            ErrorCode::OutputLimitExceeded,
            format!("Function stdout exceeded limit of {} bytes", data.max_output_bytes),
        )
    } else if data.limiter.memory_exceeded {
        (
            ErrorCode::MemoryLimitExceeded,
            format!("Function linear memory exceeded limit of {} bytes", data.limiter.max_memory_bytes),
        )
    } else if let Some(code) = err.as_trap_code() {
        match code {
            TrapCode::OutOfFuel => (
                ErrorCode::InstructionLimitExceeded,
                format!("Function exceeded instruction limit of {fuel_limit}"),
            ),
            TrapCode::StackOverflow => (
                ErrorCode::StackOverflow,
                "Function exceeded call stack limit".to_string(),
            ),
            TrapCode::GrowthOperationLimited | TrapCode::OutOfSystemMemory => (
                ErrorCode::MemoryLimitExceeded,
                format!("Function linear memory exceeded limit of {} bytes", data.limiter.max_memory_bytes),
            ),
            other => (ErrorCode::RuntimeTrap, format!("Function trapped: {other}")),
        }
    } else {
        (ErrorCode::RuntimeTrap, format!("Function error: {err}"))
    };

    RunResponse::Error {
        error_code,
        message,
        stderr,
        instructions,
        fuel_limit,
        memory_bytes,
    }
}

// ---- Wasm C ABI exports (same framing protocol as crates/pricing) ---------------------------

fn frame_json<T: Serialize>(value: &T) -> *mut u8 {
    let body = serde_json::to_vec(value).expect("host response is always serializable");
    let mut framed = Vec::with_capacity(4 + body.len());
    framed.extend_from_slice(&(body.len() as u32).to_le_bytes());
    framed.extend_from_slice(&body);
    Box::into_raw(framed.into_boxed_slice()) as *mut u8
}

#[unsafe(no_mangle)]
pub extern "C" fn alloc(len: usize) -> *mut u8 {
    Box::into_raw(vec![0u8; len.max(1)].into_boxed_slice()) as *mut u8
}

/// # Safety
/// `ptr` and `len` must match an earlier `alloc(len)` or framed response (`4 + length`), freed once.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn dealloc(ptr: *mut u8, len: usize) {
    drop(unsafe { Box::from_raw(std::ptr::slice_from_raw_parts_mut(ptr, len.max(1))) });
}

/// # Safety
/// Both `(wasm_ptr, wasm_len)` and `(cfg_ptr, cfg_len)` must come from `alloc` and are freed here.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn execute(
    wasm_ptr: *const u8,
    wasm_len: usize,
    cfg_ptr: *const u8,
    cfg_len: usize,
) -> *mut u8 {
    let wasm = unsafe { std::slice::from_raw_parts(wasm_ptr, wasm_len) };
    let cfg_bytes = unsafe { std::slice::from_raw_parts(cfg_ptr, cfg_len) };
    let response = match serde_json::from_slice::<RunConfig>(cfg_bytes) {
        Ok(cfg) => execute_module(wasm, &cfg),
        Err(e) => RunResponse::Error {
            error_code: ErrorCode::InvalidRequest,
            message: format!("Invalid host request: {e}"),
            stderr: String::new(),
            instructions: 0,
            fuel_limit: DEFAULT_INSTRUCTION_LIMIT,
            memory_bytes: 0,
        },
    };
    unsafe {
        dealloc(wasm_ptr as *mut u8, wasm_len);
        dealloc(cfg_ptr as *mut u8, cfg_len);
    }
    frame_json(&response)
}

/// # Safety
/// Both `(wasm_ptr, wasm_len)` and `(cfg_ptr, cfg_len)` must come from `alloc` and are freed here.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn validate(
    wasm_ptr: *const u8,
    wasm_len: usize,
    cfg_ptr: *const u8,
    cfg_len: usize,
) -> *mut u8 {
    let wasm = unsafe { std::slice::from_raw_parts(wasm_ptr, wasm_len) };
    let cfg_bytes = unsafe { std::slice::from_raw_parts(cfg_ptr, cfg_len) };
    let response = match serde_json::from_slice::<ValidateConfig>(cfg_bytes) {
        Ok(cfg) => validate_module(wasm, &cfg),
        Err(e) => ValidateResponse::Invalid {
            error_code: ErrorCode::InvalidRequest,
            message: format!("Invalid validate request: {e}"),
        },
    };
    unsafe {
        dealloc(wasm_ptr as *mut u8, wasm_len);
        dealloc(cfg_ptr as *mut u8, cfg_len);
    }
    frame_json(&response)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn base_cfg(input: &str) -> RunConfig {
        RunConfig {
            input: input.to_string(),
            export_name: "_start".to_string(),
            instruction_limit: DEFAULT_INSTRUCTION_LIMIT,
            memory_limit_bytes: DEFAULT_MEMORY_LIMIT_BYTES,
            stack_limit_bytes: DEFAULT_STACK_LIMIT_BYTES,
            max_input_bytes: DEFAULT_MAX_INPUT_BYTES,
            max_output_bytes: DEFAULT_MAX_OUTPUT_BYTES,
            max_stderr_bytes: DEFAULT_MAX_STDERR_BYTES,
            max_module_bytes: MAX_MODULE_BYTES,
        }
    }

    #[test]
    fn echoes_stdin_to_stdout_and_captures_stderr_with_fuel_accounting() {
        let wasm = wat::parse_str(
            r#"
            (module
              (import "wasi_snapshot_preview1" "fd_read" (func $fd_read (param i32 i32 i32 i32) (result i32)))
              (import "wasi_snapshot_preview1" "fd_write" (func $fd_write (param i32 i32 i32 i32) (result i32)))
              (memory (export "memory") 1)
              (data (i32.const 1024) "hello-stderr")
              (func (export "_start")
                ;; iov at 0: buf=256, len=512
                (i32.store (i32.const 0) (i32.const 256))
                (i32.store (i32.const 4) (i32.const 512))
                ;; read stdin into 256, nread at 16
                (drop (call $fd_read (i32.const 0) (i32.const 0) (i32.const 1) (i32.const 16)))
                ;; write stdout from 256, len = nread
                (i32.store (i32.const 0) (i32.const 256))
                (i32.store (i32.const 4) (i32.load (i32.const 16)))
                (drop (call $fd_write (i32.const 1) (i32.const 0) (i32.const 1) (i32.const 20)))
                ;; write stderr from 1024, len=12
                (i32.store (i32.const 0) (i32.const 1024))
                (i32.store (i32.const 4) (i32.const 12))
                (drop (call $fd_write (i32.const 2) (i32.const 0) (i32.const 1) (i32.const 20)))
              )
            )
            "#,
        )
        .unwrap();

        let res = execute_module(&wasm, &base_cfg(r#"{"operations":[]}"#));
        match res {
            RunResponse::Success { output, stderr, instructions, memory_bytes, .. } => {
                assert_eq!(output, r#"{"operations":[]}"#);
                assert_eq!(stderr, "hello-stderr");
                assert!(instructions > 0);
                assert_eq!(memory_bytes, 65_536);
            }
            other => panic!("expected success, got {other:?}"),
        }
    }

    #[test]
    fn enforces_instruction_fuel_limit_on_infinite_loop() {
        let wasm = wat::parse_str(
            r#"
            (module
              (memory (export "memory") 1)
              (func (export "_start")
                (loop $l (br $l))
              )
            )
            "#,
        )
        .unwrap();

        let mut cfg = base_cfg("{}");
        cfg.instruction_limit = 50_000;
        match execute_module(&wasm, &cfg) {
            RunResponse::Error { error_code, instructions, fuel_limit, .. } => {
                assert_eq!(error_code, ErrorCode::InstructionLimitExceeded);
                assert_eq!(fuel_limit, 50_000);
                assert!(instructions >= 49_000);
            }
            other => panic!("expected instruction limit error, got {other:?}"),
        }
    }

    #[test]
    fn enforces_memory_limit_on_growth() {
        let wasm = wat::parse_str(
            r#"
            (module
              (memory (export "memory") 1)
              (func (export "_start")
                ;; try to grow by 200 pages (~12.8 MiB > 10 MiB limit)
                (drop (memory.grow (i32.const 200)))
              )
            )
            "#,
        )
        .unwrap();

        match execute_module(&wasm, &base_cfg("{}")) {
            RunResponse::Error { error_code, .. } => {
                assert_eq!(error_code, ErrorCode::MemoryLimitExceeded);
            }
            other => panic!("expected memory limit error, got {other:?}"),
        }
    }

    #[test]
    fn rejects_filesystem_and_network_imports() {
        let fs_wasm = wat::parse_str(
            r#"
            (module
              (import "wasi_snapshot_preview1" "path_open" (func (param i32 i32 i32 i32 i32 i64 i64 i32 i32) (result i32)))
              (memory (export "memory") 1)
              (func (export "_start"))
            )
            "#,
        )
        .unwrap();

        match execute_module(&fs_wasm, &base_cfg("{}")) {
            RunResponse::Error { error_code, message, .. } => {
                assert_eq!(error_code, ErrorCode::DisallowedImport);
                assert!(message.contains("path_open"), "{message}");
            }
            other => panic!("expected disallowed import error, got {other:?}"),
        }

        let sock_wasm = wat::parse_str(
            r#"
            (module
              (import "wasi_snapshot_preview1" "sock_recv" (func (param i32 i32 i32 i32 i32 i32) (result i32)))
              (memory (export "memory") 1)
              (func (export "_start"))
            )
            "#,
        )
        .unwrap();

        match validate_module(
            &sock_wasm,
            &ValidateConfig {
                export_name: "_start".to_string(),
                memory_limit_bytes: DEFAULT_MEMORY_LIMIT_BYTES,
                max_module_bytes: MAX_MODULE_BYTES,
            },
        ) {
            ValidateResponse::Invalid { error_code, message } => {
                assert_eq!(error_code, ErrorCode::DisallowedImport);
                assert!(message.contains("sock_recv"), "{message}");
            }
            other => panic!("expected invalid response, got {other:?}"),
        }
    }

    #[test]
    fn enforces_output_size_limit_and_truncates_stderr() {
        let wasm = wat::parse_str(
            r#"
            (module
              (import "wasi_snapshot_preview1" "fd_write" (func $fd_write (param i32 i32 i32 i32) (result i32)))
              (memory (export "memory") 1)
              (func (export "_start")
                ;; write 2048 bytes to stderr (should truncate cleanly to 1024)
                (i32.store (i32.const 0) (i32.const 1024))
                (i32.store (i32.const 4) (i32.const 2048))
                (drop (call $fd_write (i32.const 2) (i32.const 0) (i32.const 1) (i32.const 16)))
                ;; write 45000 bytes to stdout (exceeds 40,000 byte cap)
                (i32.store (i32.const 0) (i32.const 1024))
                (i32.store (i32.const 4) (i32.const 45000))
                (drop (call $fd_write (i32.const 1) (i32.const 0) (i32.const 1) (i32.const 16)))
              )
            )
            "#,
        )
        .unwrap();

        match execute_module(&wasm, &base_cfg("{}")) {
            RunResponse::Error { error_code, stderr, .. } => {
                assert_eq!(error_code, ErrorCode::OutputLimitExceeded);
                assert_eq!(stderr.len(), DEFAULT_MAX_STDERR_BYTES);
            }
            other => panic!("expected output limit error, got {other:?}"),
        }
    }

    #[test]
    fn enforces_stack_overflow() {
        let wasm = wat::parse_str(
            r#"
            (module
              (memory (export "memory") 1)
              (func $recurse (call $recurse))
              (func (export "_start") (call $recurse))
            )
            "#,
        )
        .unwrap();

        match execute_module(&wasm, &base_cfg("{}")) {
            RunResponse::Error { error_code, .. } => {
                assert_eq!(error_code, ErrorCode::StackOverflow);
            }
            other => panic!("expected stack overflow, got {other:?}"),
        }
    }

    fn validate_wat(body: &str) -> ValidateResponse {
        let wasm = wat::parse_str(format!("(module {body} (func (export \"_start\")))")).unwrap();
        validate_module(
            &wasm,
            &ValidateConfig {
                export_name: "_start".to_string(),
                memory_limit_bytes: DEFAULT_MEMORY_LIMIT_BYTES,
                max_module_bytes: MAX_MODULE_BYTES,
            },
        )
    }

    #[test]
    fn validation_refuses_what_execution_cannot_instantiate() {
        let cases = [
            (
                "a WASI import with the wrong signature",
                r#"(import "wasi_snapshot_preview1" "fd_write" (func (param i32) (result i32))) (memory (export "memory") 1)"#,
                ErrorCode::DisallowedImport,
            ),
            (
                "a WASI name imported as a global",
                r#"(import "wasi_snapshot_preview1" "fd_write" (global i32)) (memory (export "memory") 1)"#,
                ErrorCode::DisallowedImport,
            ),
            (
                "a second, unexported memory",
                r#"(memory (export "memory") 1) (memory 1)"#,
                ErrorCode::InvalidModule,
            ),
            (
                "a table over 10,000 elements",
                r#"(memory (export "memory") 1) (table 10001 funcref)"#,
                ErrorCode::InvalidModule,
            ),
            (
                "five tables",
                r#"(memory (export "memory") 1) (table 1 funcref) (table 1 funcref) (table 1 funcref) (table 1 funcref) (table 1 funcref)"#,
                ErrorCode::InvalidModule,
            ),
        ];
        let wrong: Vec<String> = cases
            .into_iter()
            .filter_map(|(name, body, code)| match validate_wat(body) {
                ValidateResponse::Invalid { error_code, .. } if error_code == code => None,
                other => Some(format!("{name}: expected {code:?}, got {other:?}")),
            })
            .collect();
        assert!(wrong.is_empty(), "{}", wrong.join("\n"));
        match validate_wat(r#"(memory (export "memory") 160) (table 10000 funcref) (table 1 funcref) (table 1 funcref) (table 1 funcref)"#) {
            ValidateResponse::Valid { .. } => {}
            other => panic!("a module at every limit: expected valid, got {other:?}"),
        }
    }

    #[test]
    fn validation_never_runs_a_start_function() {
        match validate_wat(r#"(memory (export "memory") 1) (func $spin (loop $l (br $l))) (start $spin)"#) {
            ValidateResponse::Valid { .. } => {}
            other => panic!("expected valid, got {other:?}"),
        }
    }

    /// `_start` passes `iovs_len` zero-length iovecs to `fd_<op>` and exits with the errno it returns.
    fn iovec_count_wasm(op: &str, fd: i32, iovs_len: i32) -> Vec<u8> {
        wat::parse_str(format!(
            r#"
            (module
              (import "wasi_snapshot_preview1" "fd_{op}" (func $io (param i32 i32 i32 i32) (result i32)))
              (import "wasi_snapshot_preview1" "proc_exit" (func $exit (param i32)))
              (memory (export "memory") 1)
              (func (export "_start")
                (call $exit (call $io (i32.const {fd}) (i32.const 1024) (i32.const {iovs_len}) (i32.const 16)))
              )
            )
            "#
        ))
        .unwrap()
    }

    #[test]
    fn refuses_more_iovecs_than_iov_max() {
        for (op, fd) in [("read", 0), ("write", 1), ("write", 2)] {
            match execute_module(&iovec_count_wasm(op, fd, 1024), &base_cfg("{}")) {
                RunResponse::Success { .. } => {}
                other => panic!("fd_{op}({fd}) with 1024 iovecs: expected success, got {other:?}"),
            }
            match execute_module(&iovec_count_wasm(op, fd, 1025), &base_cfg("{}")) {
                RunResponse::Error { error_code: ErrorCode::NonZeroExit, message, .. } => {
                    assert!(message.ends_with("status 28"), "fd_{op}({fd}) with 1025 iovecs: {message}");
                }
                other => panic!("fd_{op}({fd}) with 1025 iovecs: expected EINVAL exit, got {other:?}"),
            }
        }
    }

    #[test]
    fn charges_one_instruction_per_iovec() {
        let instructions = |op: &str, fd: i32, iovs_len: i32| match execute_module(&iovec_count_wasm(op, fd, iovs_len), &base_cfg("{}")) {
            RunResponse::Success { instructions, .. } => instructions,
            other => panic!("expected success, got {other:?}"),
        };
        for (op, fd) in [("read", 0), ("write", 1), ("write", 2)] {
            let one = instructions(op, fd, 1);
            let many = instructions(op, fd, 1000);
            assert!(many >= one + 999, "fd_{op}({fd}): 1 iovec used {one}, 1000 used {many}");
        }
    }

    #[test]
    fn truncates_large_repeated_stderr_writes_without_oom() {
        let wasm = wat::parse_str(
            r#"
            (module
              (import "wasi_snapshot_preview1" "fd_write" (func $fd_write (param i32 i32 i32 i32) (result i32)))
              (memory (export "memory") 64)
              (func (export "_start")
                (local $i i32)
                ;; iov at 0: ptr=4096, len=4000000 (~4 MiB)
                (i32.store (i32.const 0) (i32.const 4096))
                (i32.store (i32.const 4) (i32.const 4000000))
                (loop $l
                  (drop (call $fd_write (i32.const 2) (i32.const 0) (i32.const 1) (i32.const 16)))
                  (local.set $i (i32.add (local.get $i) (i32.const 1)))
                  (br_if $l (i32.lt_u (local.get $i) (i32.const 32)))
                )
              )
            )
            "#,
        )
        .unwrap();

        match execute_module(&wasm, &base_cfg("{}")) {
            RunResponse::Success { stderr, .. } => {
                assert_eq!(stderr.len(), DEFAULT_MAX_STDERR_BYTES);
            }
            other => panic!("expected truncated stderr success, got {other:?}"),
        }
    }
}
