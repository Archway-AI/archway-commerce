#![allow(dead_code)]
use serde_json::{Value, json};

pub fn run(request: &Value) -> Value {
    let bytes = pricing::run(serde_json::to_vec(request).unwrap().as_slice());
    serde_json::from_slice(&bytes).unwrap()
}

pub fn ok(request: &Value) -> Value {
    let out = run(request);
    assert!(out.get("error").is_none(), "refused: {out}");
    out
}

pub fn minor(v: &Value) -> i64 {
    v.as_str().expect("money is a string").parse().unwrap()
}

pub fn line(id: &str, quantity: i64, unit: i64) -> Value {
    json!({ "id": id, "quantity": quantity, "unit_minor": unit.to_string(), "product_id": format!("p-{id}") })
}

pub fn request(lines: Vec<Value>, codes: &[&str], discounts: Vec<Value>) -> Value {
    json!({ "currency": "USD", "now": 1_700_000_000, "lines": lines, "codes": codes, "discounts": discounts })
}

pub const ALL: Value = Value::Null;

pub fn percent(code: &str, bp: i64) -> Value {
    json!({ "id": format!("d-{code}"), "method": "code", "code": code.to_uppercase(), "kind": "percentage", "class": "order",
      "basis_points": bp, "combines_with": { "product": true, "order": true, "shipping": true } })
}

pub fn fixed(code: &str, amount: i64, currency: &str) -> Value {
    json!({ "id": format!("d-{code}"), "method": "code", "code": code.to_uppercase(), "kind": "fixed_amount", "class": "order",
      "amount_minor": amount.to_string(), "currency": currency, "combines_with": { "product": true, "order": true, "shipping": true } })
}
