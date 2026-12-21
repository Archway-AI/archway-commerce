mod common;
use common::*;
use serde_json::{Value, json};

/// The fixture that src/pricing/free-shipping-countries.test.ts runs through the Wasm module and the cart.
#[test]
fn every_fixture_case_gives_its_total_and_reasons() {
    let cases: Vec<Value> = serde_json::from_str(include_str!("fixtures/free-shipping-countries.json")).unwrap();
    assert!(!cases.is_empty());
    let failures: Vec<String> = cases
        .iter()
        .filter_map(|case| {
            let out = ok(&case["request"]);
            let discounts = out["discounts"].as_array().unwrap();
            assert!(discounts.iter().all(|d| d["applicable"] == json!(d["reason"].is_null())), "{}", case["name"]);
            let got = json!({
                "total_minor": out["total_minor"],
                "shipping_discount_minor": out["shipping_discount_minor"],
                "reasons": discounts.iter().map(|d| d["reason"].clone()).collect::<Vec<_>>(),
            });
            (got != case["expect"]).then(|| format!("{}: got {got}, expected {}", case["name"], case["expect"]))
        })
        .collect();
    assert!(failures.is_empty(), "{} of {} cases differ:\n{}", failures.len(), cases.len(), failures.join("\n"));
}
