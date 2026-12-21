//! Tax-inclusive pricing (TAX-02, docs/payments-wave3-routing-tax-inclusive-adr.md section 2.1): the prices and shipping hold the tax, the
//! discounts come off those prices, and the tax the provider reports is the part of the total that is tax.
mod common;
use common::*;
use serde_json::{Value, json};

/// The tax inside `gross` at `bp` basis points, rounded half up: the provider-shaped oracle of section 2.1.
fn included(gross: i64, bp: i64) -> i64 {
    (gross * bp + (10_000 + bp) / 2) / (10_000 + bp)
}

fn priced(currency: &str, lines: Vec<Value>, codes: &[&str], discounts: Vec<Value>, flat_shipping: Option<i64>) -> Value {
    let mut r = request(lines, codes, discounts);
    r["currency"] = json!(currency);
    if let Some(flat) = flat_shipping {
        r["shipping"] = json!({ "fallback_flat_minor": flat.to_string() });
    }
    r
}

fn with_tax(mut r: Value, inclusive: bool, amount: i64, shipping: i64) -> Value {
    r["tax"] = json!({ "mode": "stripe", "inclusive": inclusive, "stripe": { "amount_minor": amount.to_string(), "shipping_amount_minor": shipping.to_string() } });
    r
}

fn m(out: &Value, key: &str) -> i64 {
    minor(&out[key])
}

/// The figures every inclusive answer must agree on: gross total, stored net plus tax equals it, and the tax sits inside the gross.
fn assert_inclusive(out: &Value) {
    let (subtotal, discount, shipping, tax, total) = (m(out, "subtotal_minor"), m(out, "discount_minor"), m(out, "shipping_minor"), m(out, "tax_minor"), m(out, "total_minor"));
    assert_eq!(out["tax"]["inclusive"], true);
    assert_eq!(total, subtotal - discount + shipping, "the total is the gross the shopper sees");
    assert_eq!(m(out, "subtotal_net_minor") - discount + m(out, "shipping_net_minor") + tax, total, "net, discount, shipping and tax add up to the gross");
    assert!(0 <= tax && tax <= total);
    assert!(m(out, "shipping_net_minor") >= 0 && m(out, "shipping_net_minor") <= shipping);
    let line_totals: i64 = out["lines"].as_array().unwrap().iter().map(|l| minor(&l["total_minor"])).sum();
    assert_eq!(line_totals, subtotal - discount, "line totals stay gross");
}

#[test]
fn uk_vat_20_percent_with_a_percentage_discount_and_shipping() {
    // 120.00 with 10% off is 108.00 gross, 18.00 of it VAT; stored net unit 102.00 with the 12.00 discount (the ADR's worked example).
    let base = priced("GBP", vec![line("a", 1, 12_000)], &["TEN"], vec![percent("TEN", 1000)], Some(500));
    let (item_tax, ship_tax) = (included(10_800, 2000), included(500, 2000));
    assert_eq!((item_tax, ship_tax), (1_800, 83));
    let out = ok(&with_tax(base.clone(), true, item_tax + ship_tax, ship_tax));
    assert_inclusive(&out);
    assert_eq!(m(&out, "discount_minor"), 1_200);
    assert_eq!(m(&out, "total_minor"), 11_300);
    assert_eq!(m(&out, "tax_minor"), 1_883);
    assert_eq!(m(&out, "subtotal_net_minor"), 10_200);
    assert_eq!(m(&out, "shipping_net_minor"), 417);
    assert_eq!(m(&out, "payable_minor"), 11_300);

    let exclusive = ok(&with_tax(base, false, item_tax + ship_tax, ship_tax));
    assert_eq!(m(&exclusive, "total_minor"), 11_300 + 1_883, "an exclusive market adds the same tax on top");
    assert_eq!(exclusive["discounts"], out["discounts"], "the discount is the same amount off the shown price either way");
}

#[test]
fn germany_19_percent_with_a_fixed_discount_over_several_units() {
    let base = priced("EUR", vec![line("a", 3, 999)], &["FIVE"], vec![fixed("FIVE", 500, "EUR")], None);
    let tax = included(2_997 - 500, 1900);
    assert_eq!(tax, 399);
    let out = ok(&with_tax(base, true, tax, 0));
    assert_inclusive(&out);
    assert_eq!((m(&out, "discount_minor"), m(&out, "total_minor")), (500, 2_497));
    assert_eq!(m(&out, "subtotal_net_minor"), 2_997 - 399);
    assert_eq!(m(&out, "shipping_minor"), 0);
}

#[test]
fn australia_10_percent_gst_where_the_net_unit_does_not_divide_by_the_quantity() {
    let base = priced("AUD", vec![line("a", 7, 333), line("b", 2, 1_000)], &[], vec![], Some(995));
    let (a, b, ship) = (included(2_331, 1000), included(2_000, 1000), included(995, 1000));
    let out = ok(&with_tax(base, true, a + b + ship, ship));
    assert_inclusive(&out);
    assert_eq!(m(&out, "total_minor"), 2_331 + 2_000 + 995);
    assert_eq!(m(&out, "subtotal_net_minor"), 4_331 - a - b);
    assert_ne!((2_331 - a) % 7, 0, "the case the order lines split into two rows (OD-B4)");
    for l in out["lines"].as_array().unwrap() {
        assert_eq!(minor(&l["subtotal_minor"]), minor(&l["unit_minor"]) * l["quantity"].as_i64().unwrap(), "lines keep the gross unit");
    }
}

#[test]
fn japanese_yen_has_no_minor_digits_and_rounds_half_up_on_whole_yen() {
    let base = priced("JPY", vec![line("a", 3, 1_100)], &["P15"], vec![percent("P15", 1500)], Some(550));
    let discount = (3_300 * 1500 + 5_000) / 10_000;
    let (items, ship) = (included(3_300 - discount, 1000), included(550, 1000));
    assert_eq!((discount, items, ship), (495, 255, 50));
    let out = ok(&with_tax(base, true, items + ship, ship));
    assert_inclusive(&out);
    assert_eq!(m(&out, "total_minor"), 2_805 + 550);
    assert_eq!((m(&out, "subtotal_net_minor"), m(&out, "shipping_net_minor")), (3_300 - 255, 500));
}

#[test]
fn kuwaiti_dinar_has_three_minor_digits() {
    let base = priced("KWD", vec![line("a", 2, 12_345)], &[], vec![], Some(1_250));
    let (items, ship) = (included(24_690, 500), included(1_250, 500));
    assert_eq!((items, ship), (1_176, 60));
    let out = ok(&with_tax(base, true, items + ship, ship));
    assert_inclusive(&out);
    assert_eq!(m(&out, "total_minor"), 25_940);
    assert_eq!(m(&out, "subtotal_net_minor"), 23_514);
}

#[test]
fn free_over_thresholds_are_judged_on_the_discounted_gross() {
    let mut base = priced("GBP", vec![line("a", 1, 12_000)], &["TEN"], vec![percent("TEN", 1000)], None);
    base["destination"] = json!({ "country": "GB" });
    base["shipping"] = json!({ "zones": [{ "id": "uk", "countries": ["GB"], "rates": [{ "id": "std", "name": "Standard", "kind": "flat", "amount_minor": "495", "free_over_minor": "10800" }] }] });
    let out = ok(&with_tax(base.clone(), true, 1_800, 0));
    assert_inclusive(&out);
    assert_eq!(m(&out, "shipping_minor"), 0, "108.00 gross after the discount reaches the 108.00 threshold");
    base["discounts"][0]["basis_points"] = json!(1001);
    let below = ok(&with_tax(base, true, 1_800, 83));
    assert_inclusive(&below);
    assert_eq!(m(&below, "shipping_minor"), 495, "107.99 gross misses it");
}

#[test]
fn a_whole_order_discount_leaves_no_negative_line_and_no_room_for_tax() {
    let base = priced("EUR", vec![line("a", 2, 1_000), line("b", 1, 1)], &["ALL"], vec![percent("ALL", 10_000)], None);
    let out = ok(&with_tax(base.clone(), true, 0, 0));
    assert_inclusive(&out);
    assert_eq!(m(&out, "total_minor"), 0);
    assert!(out["lines"].as_array().unwrap().iter().all(|l| minor(&l["total_minor"]) == 0));
    assert_eq!(run(&with_tax(base, true, 1, 0))["error"]["code"], "TAX_EXCEEDS_GROSS");
}

#[test]
fn included_tax_above_the_gross_is_refused() {
    let base = priced("GBP", vec![line("a", 1, 1_200)], &[], vec![], Some(500));
    assert_eq!(run(&with_tax(base.clone(), true, 1_201, 0))["error"]["code"], "TAX_EXCEEDS_GROSS", "the item tax passes the items");
    assert_eq!(run(&with_tax(base.clone(), true, 501, 501))["error"]["code"], "TAX_EXCEEDS_GROSS", "the shipping tax passes shipping");
    assert_eq!(run(&with_tax(base.clone(), true, 100, 101))["error"]["code"], "TAX_MISMATCH", "the shipping tax passes the tax");
    assert_eq!(run(&with_tax(base.clone(), true, 100, -1))["error"]["code"], "NEGATIVE_AMOUNT");
    let out = ok(&with_tax(base.clone(), true, 1_700, 500));
    assert_eq!((m(&out, "subtotal_net_minor"), m(&out, "shipping_net_minor")), (0, 0), "every minor unit tax is still within the gross");
    assert!(run(&with_tax(base, false, 5_000, 0))["error"].is_null(), "tax added on top has no such ceiling");
}

#[test]
fn gift_card_lines_hold_no_tax_so_the_tax_ceiling_leaves_them_out() {
    let mut card = line("g", 1, 5_000);
    card["gift_card"] = json!(true);
    let base = priced("GBP", vec![line("a", 1, 1_200), card], &[], vec![], None);
    assert_eq!(run(&with_tax(base.clone(), true, 1_201, 0))["error"]["code"], "TAX_EXCEEDS_GROSS", "the gift card's 50.00 is not taxable gross");
    let out = ok(&with_tax(base, true, 1_200, 0));
    assert_inclusive(&out);
    assert_eq!((m(&out, "total_minor"), m(&out, "tax_minor"), m(&out, "subtotal_net_minor")), (6_200, 1_200, 5_000));
}

#[test]
fn a_pending_tax_leaves_the_inclusive_total_final() {
    let mut r = priced("GBP", vec![line("a", 2, 600)], &[], vec![], Some(300));
    r["tax"] = json!({ "mode": "stripe", "inclusive": true });
    let out = ok(&r);
    assert_eq!(out["tax"]["pending"], true);
    assert_inclusive(&out);
    assert_eq!(m(&out, "total_minor"), 1_500, "the shopper pays the shown gross whatever the tax turns out to be");
    assert_eq!((m(&out, "subtotal_net_minor"), m(&out, "shipping_net_minor")), (1_200, 300));
}

#[test]
fn without_a_tax_provider_net_is_gross_and_the_tax_is_zero() {
    let mut r = priced("EUR", vec![line("a", 3, 333)], &[], vec![], Some(450));
    r["tax"] = json!({ "mode": "none", "inclusive": true });
    let out = ok(&r);
    assert_inclusive(&out);
    assert_eq!(out["tax"]["mode"], "none");
    assert_eq!((m(&out, "tax_minor"), m(&out, "subtotal_net_minor"), m(&out, "shipping_net_minor")), (0, 999, 450));
}

#[test]
fn gift_cards_pay_the_gross_total() {
    let mut r = with_tax(priced("GBP", vec![line("a", 1, 12_000)], &[], vec![], Some(500)), true, 2_083, 83);
    r["gift_cards"] = json!([{ "id": "g", "balance_minor": "20000" }]);
    let out = ok(&r);
    assert_inclusive(&out);
    assert_eq!((m(&out, "gift_card_minor"), m(&out, "payable_minor")), (12_500, 0));
}

#[test]
fn an_exclusive_answer_is_byte_for_byte_what_it_was() {
    let base = with_tax(priced("USD", vec![line("a", 3, 999)], &["TEN"], vec![percent("TEN", 1000)], Some(500)), false, 250, 40);
    let explicit = pricing::run(&serde_json::to_vec(&base).unwrap());
    let mut omitted = base.clone();
    omitted["tax"].as_object_mut().unwrap().remove("inclusive");
    omitted["tax"]["stripe"].as_object_mut().unwrap().remove("shipping_amount_minor");
    assert_eq!(explicit, pricing::run(&serde_json::to_vec(&omitted).unwrap()));
    let text = String::from_utf8(explicit).unwrap();
    assert!(!text.contains("inclusive") && !text.contains("_net_minor"), "{text}");
    let out: Value = serde_json::from_str(&text).unwrap();
    assert_eq!(m(&out, "total_minor"), 2_997 - 300 + 500 + 250);
}
