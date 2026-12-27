//! Archway Commerce pricing engine.
//!
//! Pure functions over plain data: no clock, no I/O, no floating point. Money is an integer count of minor units.
//! All operations take JSON bytes in and return JSON bytes through the Wasm ABI:
//!
//! * `alloc(len) -> ptr`: reserves `len` bytes in the module's memory for the caller to write a request into.
//! * `dealloc(ptr, len)`: gives a buffer back, whether the caller made it with `alloc` or received it from an operation.
//! * `price`, `price_cart` and `allocate_refund` read the UTF-8 JSON request at `(ptr, len)`, free it and return a pointer to a buffer that holds
//!   a 4-byte little-endian length followed by that many bytes of UTF-8 JSON. Free it with `dealloc(ptr, 4 + length)`.
//!
//! The answer is `{"error":{"code":..,"message":..}}` when the request is refused, and the response otherwise. `price` never traps on bad input.

pub mod engine;
pub mod model;
mod refund;

use model::{ErrorBody, Output, Request};

// Product and collection IDs are read during pricing but never returned. Only escaped JSON needs a copy.
#[derive(Default, serde::Deserialize, Hash, Eq, PartialEq)]
#[serde(transparent)]
struct TargetId<'a>(#[serde(borrow)] std::borrow::Cow<'a, str>);

/// JSON request in, JSON response out.
pub fn run(input: &[u8]) -> Vec<u8> {
    serde_json::to_vec(&price_output(input)).expect("a response is always serializable")
}

fn price_output(input: &[u8]) -> Output {
    match serde_json::from_slice::<Request<TargetId>>(input) {
        Err(e) => Output::Err { error: ErrorBody { code: "INVALID_REQUEST", message: e.to_string() } },
        Ok(request) => match engine::price_request(&request) {
            Ok(response) => Output::Ok(Box::new(response)),
            Err(f) => Output::Err { error: ErrorBody { code: f.code, message: f.message } },
        },
    }
}

// Serialize a borrowed iterator as a JSON array without allocating another vector for each row.
struct Rows<I>(I);

impl<I> serde::Serialize for Rows<I>
where
    I: Iterator + Clone,
    I::Item: serde::Serialize,
{
    fn serialize<S: serde::Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        s.collect_seq(self.0.clone())
    }
}

// Keep the named price ABI for external callers. The paired TypeScript client in src/pricing/engine.ts
// reads these fields in order, so repeated rows only carry their values.
fn write_cart(output: &Output, buffer: &mut Vec<u8>) {
    let Output::Ok(result) = output else {
        return serde_json::to_writer(buffer, output).expect("serializable error");
    };
    let model::Response {
        engine_version, currency, subtotal_minor, discount_minor, shipping_minor, shipping_discount_minor,
        subtotal_net_minor, shipping_net_minor, tax_minor, total_minor, gift_card_minor, payable_minor,
        gift_cards, lines, discounts, shipping, tax,
    } = result.as_ref();
    let totals = (
        subtotal_minor, discount_minor, shipping_minor, shipping_discount_minor, subtotal_net_minor,
        shipping_net_minor, tax_minor, total_minor, gift_card_minor, payable_minor,
    );
    let lines = Rows(lines.iter().map(|line| {
        let model::LineResult {
            id, quantity, unit_minor, list_minor, compare_at_minor, sale_applied, subtotal_minor, total_minor, allocations,
        } = line;
        let allocations = Rows(allocations.iter().map(|model::Allocation { discount_id, amount_minor }| (discount_id, amount_minor)));
        (id, quantity, unit_minor, list_minor, compare_at_minor, sale_applied, subtotal_minor, total_minor, allocations)
    }));
    let discounts = Rows(discounts.iter().map(|d| {
        let model::DiscountResult {
            id, code, title, method, kind, class, applicable, reason, amount_minor, shipping_amount_minor, basis_points, value_amount_minor,
        } = d;
        (id, code, title, method, kind, class, applicable, reason, amount_minor, shipping_amount_minor, basis_points, value_amount_minor)
    }));
    serde_json::to_writer(buffer, &(engine_version, currency, totals, gift_cards, lines, discounts, shipping, tax))
        .expect("serializable cart")
}

#[unsafe(no_mangle)]
pub extern "C" fn alloc(len: usize) -> *mut u8 {
    Box::into_raw(vec![0u8; len.max(1)].into_boxed_slice()) as *mut u8
}

/// # Safety
/// The pointer and length must identify an unconsumed allocation from `alloc` or an operation.
unsafe fn take_buffer(ptr: *mut u8, len: usize) -> Box<[u8]> {
    unsafe { Box::from_raw(std::ptr::slice_from_raw_parts_mut(ptr, len.max(1))) }
}

/// # Safety
/// `ptr` and `len` must describe a buffer made by `alloc` (with the same `len`) or returned by either operation (with `4 + length`), freed once.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn dealloc(ptr: *mut u8, len: usize) {
    drop(unsafe { take_buffer(ptr, len) });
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
pub unsafe extern "C" fn price_cart(ptr: *mut u8, len: usize) -> *mut u8 {
    // The result owns its data, so the request buffer can hold the framed response.
    let mut buffer = unsafe { take_buffer(ptr, len) }.into_vec();
    let output = price_output(&buffer[..len]);
    buffer.clear();
    buffer.extend_from_slice(&[0; 4]);
    write_cart(&output, &mut buffer);
    let size = (buffer.len() - 4) as u32;
    buffer[..4].copy_from_slice(&size.to_le_bytes());
    Box::into_raw(buffer.into_boxed_slice()) as *mut u8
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

#[test]
fn borrowed_and_escaped_targets_match_owned_request() {
    let input = r#"{"currency":"USD","now":1,"lines":[
        {"id":"a","quantity":1,"unit_minor":"100","collection_ids":["plain","quo\u0074e"]}
    ],"discounts":[
        {"id":"d","method":"automatic","class":"product","kind":"percentage",
         "basis_points":5000,"applies_to":"collections","collection_ids":["quote"]}
    ]}"#;
    let request: Request<TargetId<'_>> = serde_json::from_str(input).unwrap();
    let ids = &request.lines[0].collection_ids;
    assert!(matches!(&ids[0].0, std::borrow::Cow::Borrowed("plain")));
    assert!(matches!(&ids[1].0, std::borrow::Cow::Owned(s) if s == "quote"));
    let owned: Request = serde_json::from_value(serde_json::from_str(input).unwrap()).unwrap();
    let result = engine::price(&owned).unwrap();
    assert_eq!(result.total_minor, model::Minor(50));
    assert_eq!(run(input.as_bytes()), serde_json::to_vec(&result).unwrap());
}
