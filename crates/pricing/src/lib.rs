//! Archway Commerce pricing engine.
//!
//! Pure functions over plain data: no clock, no I/O, no floating point. Money is an integer count of minor units.
//! Both operations take JSON bytes in and return JSON bytes through the Wasm ABI:
//!
//! * `alloc(len) -> ptr`: reserves `len` bytes in the module's memory for the caller to write a request into.
//! * `dealloc(ptr, len)`: gives a buffer back, whether the caller made it with `alloc` or received it from either operation.
//! * `price(ptr, len) -> ptr` and `allocate_refund(ptr, len) -> ptr`: reads the UTF-8 JSON request at `ptr` (and frees it), and returns a buffer that holds
//!   a 4-byte little-endian length followed by that many bytes of UTF-8 JSON. Free it with `dealloc(ptr, 4 + length)`.
//!
//! The answer is `{"error":{"code":..,"message":..}}` when the request is refused, and the response otherwise. `price` never traps on bad input.

pub mod engine;
pub mod model;
mod refund;

use model::{ErrorBody, Output, Request};

/// JSON request in, JSON response out.
pub fn run(input: &[u8]) -> Vec<u8> {
    let out = match serde_json::from_slice::<Request>(input) {
        Err(e) => Output::Err { error: ErrorBody { code: "INVALID_REQUEST", message: e.to_string() } },
        Ok(request) => match engine::price(&request) {
            Ok(response) => Output::Ok(Box::new(response)),
            Err(f) => Output::Err { error: ErrorBody { code: f.code, message: f.message } },
        },
    };
    serde_json::to_vec(&out).expect("a response is always serializable")
}

#[unsafe(no_mangle)]
pub extern "C" fn alloc(len: usize) -> *mut u8 {
    Box::into_raw(vec![0u8; len.max(1)].into_boxed_slice()) as *mut u8
}

/// # Safety
/// `ptr` and `len` must describe a buffer made by `alloc` (with the same `len`) or returned by either operation (with `4 + length`), freed once.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn dealloc(ptr: *mut u8, len: usize) {
    drop(unsafe { Box::from_raw(std::ptr::slice_from_raw_parts_mut(ptr, len.max(1))) });
}

/// # Safety
/// `ptr` and `len` must describe a buffer made by `alloc(len)` that the caller has filled. It is freed here.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn price(ptr: *mut u8, len: usize) -> *mut u8 {
    unsafe { respond(ptr, len, run) }
}

/// # Safety
/// The input buffer follows the same ownership contract as `price`.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn allocate_refund(ptr: *mut u8, len: usize) -> *mut u8 {
    unsafe { respond(ptr, len, refund::run) }
}

unsafe fn respond(ptr: *mut u8, len: usize, operation: fn(&[u8]) -> Vec<u8>) -> *mut u8 {
    let input = unsafe { std::slice::from_raw_parts(ptr, len) };
    let body = operation(input);
    unsafe { dealloc(ptr, len) };
    let mut framed = Vec::with_capacity(4 + body.len());
    framed.extend_from_slice(&(body.len() as u32).to_le_bytes());
    framed.extend_from_slice(&body);
    Box::into_raw(framed.into_boxed_slice()) as *mut u8
}
