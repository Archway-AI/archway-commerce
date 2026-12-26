//! Property tests: random carts, discounts, zones and tax, checked against the rules that must hold for every input.
mod common;
use common::*;
use proptest::prelude::*;
use serde_json::{Value, json};

fn arb_line() -> impl Strategy<Value = Value> {
    (
        0i64..30,
        0i64..200_000,
        0usize..4,
        proptest::collection::vec(0usize..3, 0..3),
        any::<bool>(),
        0i64..3000,
        proptest::option::of((100i64..250_000, 0i64..4, proptest::option::of(1i64..4))),
    )
        .prop_map(|(quantity, unit, product, collections, ships, weight, sale)| {
            let mut l = json!({
                "id": "x", "quantity": quantity, "unit_minor": unit.to_string(), "product_id": format!("p{product}"),
                "collection_ids": collections.iter().map(|c| format!("c{c}")).collect::<Vec<_>>(),
                "requires_shipping": ships, "weight_grams": weight,
            });
            if let Some((price, start, len)) = sale {
                let now = 1_700_000_000i64;
                l["scheduled"] = json!([{ "price_minor": price.to_string(), "starts_at": now - 2 + start, "ends_at": len.map(|n| now - 2 + start + n) }]);
            }
            l
        })
}

fn arb_scope() -> impl Strategy<Value = (&'static str, Vec<String>, Vec<String>)> {
    prop_oneof![
        Just(("all", vec![], vec![])),
        proptest::collection::vec(0usize..4, 1..3).prop_map(|p| ("products", p.iter().map(|i| format!("p{i}")).collect(), vec![])),
        proptest::collection::vec(0usize..3, 1..3).prop_map(|c| ("collections", vec![], c.iter().map(|i| format!("c{i}")).collect())),
    ]
}

fn arb_discount(n: usize) -> impl Strategy<Value = Value> {
    (
        0usize..4,
        1i64..=10_000,
        1i64..300_000,
        arb_scope(),
        (any::<bool>(), any::<bool>(), any::<bool>()),
        (prop_oneof![3 => Just(0i64), 1 => 0i64..200_000], prop_oneof![3 => Just(0i64), 1 => 0i64..6]),
        (1i64..4, 1i64..4),
        any::<bool>(),
        proptest::option::of(1i64..5_000),
        (any::<bool>(), 0i64..4),
    )
        .prop_map(move |(kind, bp, amount, (scope, products, collections), combines, (min_sub, min_qty), (buy, get), automatic, max_ship, (cur_ok, used))| {
            let (kind_name, class) = match kind {
                0 => ("percentage", if n.is_multiple_of(2) { "order" } else { "product" }),
                1 => ("fixed_amount", if n.is_multiple_of(2) { "order" } else { "product" }),
                2 => ("buy_x_get_y", "product"),
                _ => ("free_shipping", "shipping"),
            };
            let mut d = json!({
                "id": format!("d{n}"), "title": format!("Discount {n}"), "method": if automatic { "automatic" } else { "code" },
                "kind": kind_name, "class": class, "basis_points": bp, "amount_minor": amount.to_string(),
                "currency": if cur_ok { "USD" } else { "CAD" },
                "applies_to": scope, "product_ids": products, "collection_ids": collections,
                "minimum_subtotal_minor": min_sub.to_string(), "minimum_quantity": min_qty,
                "combines_with": { "product": combines.0, "order": combines.1, "shipping": combines.2 },
                "buy_quantity": buy, "get_quantity": get,
                "usage_limit": 3, "used_count": used,
            });
            if !automatic {
                d["code"] = json!(format!("CODE{n}"));
            }
            if let Some(m) = max_ship {
                d["max_shipping_minor"] = json!(m.to_string());
            }
            d
        })
}

fn arb_shipping() -> impl Strategy<Value = Value> {
    (any::<bool>(), 0i64..3000, proptest::option::of(1i64..200_000), proptest::option::of(1i64..3000)).prop_map(|(zones, flat, free_over, weight_max)| {
        if !zones {
            return json!({ "fallback_flat_minor": flat.to_string() });
        }
        let mut r1 = json!({ "id": "r1", "name": "A", "kind": "flat", "amount_minor": flat.to_string() });
        if let Some(f) = free_over {
            r1["free_over_minor"] = json!(f.to_string());
        }
        let mut r2 = json!({ "id": "r2", "name": "B", "kind": "weight", "amount_minor": "999" });
        if let Some(w) = weight_max {
            r2["max_weight_grams"] = json!(w);
        }
        json!({ "zones": [
            { "id": "z1", "countries": ["US"], "rates": [r1, r2] },
            { "id": "z2", "countries": ["*"], "rates": [{ "id": "r3", "name": "C", "kind": "flat", "amount_minor": "1500" }] },
        ], "pickup": [{ "id": "p", "name": "Pickup", "kind": "pickup", "amount_minor": "0" }] })
    })
}

fn arb_request() -> impl Strategy<Value = Value> {
    (
        proptest::collection::vec(arb_line(), 0..6),
        proptest::collection::vec(0usize..4, 0..5).prop_flat_map(|picks| {
            let n = picks.len();
            let defs: Vec<_> = (0..n.max(1)).map(arb_discount).collect();
            (Just(picks), defs)
        }),
        proptest::option::of(arb_shipping()),
        prop_oneof![Just("US"), Just("DE")],
        proptest::option::of(0i64..50_000),
        any::<bool>(),
    )
        .prop_map(|(mut lines, (picks, discounts), shipping, country, tax, stripe)| {
            for (i, l) in lines.iter_mut().enumerate() {
                l["id"] = json!(format!("l{i}"));
            }
            let codes: Vec<String> = picks.iter().map(|p| format!("code{p}")).collect();
            let mut r = request(lines, &[], discounts);
            r["codes"] = json!(codes);
            if let Some(s) = shipping {
                r["shipping"] = s;
                r["destination"] = json!({ "country": country });
            }
            if stripe {
                r["tax"] = json!({ "mode": "stripe", "stripe": tax.map(|t| json!({ "amount_minor": t })) });
            }
            r
        })
}

fn eligible_subtotal(d: &Value, lines: &[Value], resp: &Value) -> i64 {
    let scope = d["applies_to"].as_str().unwrap();
    lines
        .iter()
        .zip(resp["lines"].as_array().unwrap())
        .filter(|(l, _)| match scope {
            "products" => d["product_ids"].as_array().unwrap().contains(&l["product_id"]),
            "collections" => l["collection_ids"].as_array().unwrap().iter().any(|c| d["collection_ids"].as_array().unwrap().contains(c)),
            _ => true,
        })
        .map(|(_, r)| minor(&r["subtotal_minor"]))
        .sum()
}

proptest! {
    #![proptest_config(ProptestConfig { cases: 2000, ..ProptestConfig::default() })]

    #[test]
    fn totals_add_up_and_nothing_goes_negative(req in arb_request()) {
        let out = ok(&req);
        let subtotal = minor(&out["subtotal_minor"]);
        let discount = minor(&out["discount_minor"]);
        let shipping = minor(&out["shipping_minor"]);
        let tax = minor(&out["tax_minor"]);
        let total = minor(&out["total_minor"]);
        prop_assert!(subtotal >= 0 && discount >= 0 && shipping >= 0 && tax >= 0 && total >= 0);
        prop_assert!(discount <= subtotal);
        prop_assert_eq!(total, subtotal - discount + shipping + tax);

        let mut line_totals = 0;
        for l in out["lines"].as_array().unwrap() {
            let (sub, tot) = (minor(&l["subtotal_minor"]), minor(&l["total_minor"]));
            let allocated: i64 = l["allocations"].as_array().unwrap().iter().map(|a| minor(&a["amount_minor"])).sum();
            prop_assert!(tot >= 0 && sub >= 0);
            prop_assert_eq!(sub, tot + allocated, "a line's discounts take exactly its subtotal minus its total");
            prop_assert_eq!(sub, minor(&l["unit_minor"]) * l["quantity"].as_i64().unwrap());
            line_totals += tot;
        }
        prop_assert_eq!(line_totals, subtotal - discount);

        let mut applied = 0;
        let mut shipping_saved = 0;
        for d in out["discounts"].as_array().unwrap() {
            let (amount, ship) = (minor(&d["amount_minor"]), minor(&d["shipping_amount_minor"]));
            prop_assert!(amount >= 0 && ship >= 0);
            if d["applicable"] == true { applied += amount; shipping_saved += ship; } else { prop_assert_eq!((amount, ship), (0, 0)); }
            let id = d["id"].as_str().map(str::to_string);
            let allocated: i64 = out["lines"].as_array().unwrap().iter().flat_map(|l| l["allocations"].as_array().unwrap().clone())
                .filter(|a| a["discount_id"].as_str().map(str::to_string) == id).map(|a| minor(&a["amount_minor"])).sum();
            prop_assert_eq!(allocated, amount, "a discount's amount is the sum of what it took from lines");
        }
        prop_assert_eq!(applied, discount);
        prop_assert_eq!(shipping_saved, minor(&out["shipping_discount_minor"]));
    }

    #[test]
    fn a_discount_never_exceeds_what_it_is_eligible_for(req in arb_request()) {
        let out = ok(&req);
        let lines = req["lines"].as_array().unwrap();
        for (r, d) in out["discounts"].as_array().unwrap().iter().filter(|d| d["applicable"] == true).filter_map(|r| {
            let def = req["discounts"].as_array().unwrap().iter().find(|d| d["id"] == r["id"])?;
            Some((r, def))
        }) {
            let amount = minor(&r["amount_minor"]);
            match d["kind"].as_str().unwrap() {
                "free_shipping" => prop_assert_eq!(amount, 0),
                "buy_x_get_y" => {
                    let get = json!({ "applies_to": if d["get_applies_to"].is_null() { d["applies_to"].clone() } else { d["get_applies_to"].clone() },
                        "product_ids": d["product_ids"], "collection_ids": d["collection_ids"] });
                    // The get set is the buy set unless the request names another; the generator never does.
                    prop_assert!(amount <= eligible_subtotal(&get, lines, &out));
                }
                _ => prop_assert!(amount <= eligible_subtotal(d, lines, &out), "{} > eligible {}", amount, eligible_subtotal(d, lines, &out)),
            }
            if d["kind"] == "fixed_amount" {
                prop_assert!(amount <= minor(&d["amount_minor"]));
            }
            if d["kind"] == "percentage" {
                let cap = eligible_subtotal(d, lines, &out) as i128 * d["basis_points"].as_i64().unwrap() as i128;
                prop_assert!((amount as i128) * 10_000 <= cap + 5_000, "a percentage never takes more than its share, rounded half up");
            }
            if let Some(max) = d["minimum_subtotal_minor"].as_str() {
                prop_assert!(d["kind"] == "free_shipping" || eligible_subtotal(d, lines, &out) >= max.parse::<i64>().unwrap() || d["kind"] == "buy_x_get_y");
            }
        }
    }

    #[test]
    fn discounts_that_apply_together_allow_each_other(req in arb_request()) {
        let out = ok(&req);
        let defs = req["discounts"].as_array().unwrap();
        let applied: Vec<&Value> = out["discounts"].as_array().unwrap().iter().filter(|d| d["applicable"] == true)
            .filter_map(|r| defs.iter().find(|d| d["id"] == r["id"])).collect();
        for (i, a) in applied.iter().enumerate() {
            for b in &applied[i + 1..] {
                prop_assert_eq!(a["combines_with"][b["class"].as_str().unwrap()].as_bool(), Some(true), "{} must allow {}", a["id"], b["class"]);
                prop_assert_eq!(b["combines_with"][a["class"].as_str().unwrap()].as_bool(), Some(true), "{} must allow {}", b["id"], a["class"]);
            }
        }
    }

    #[test]
    fn the_answer_does_not_depend_on_how_the_request_is_written(req in arb_request()) {
        let bytes = serde_json::to_vec(&req).unwrap();
        let first = pricing::run(&bytes);
        prop_assert_eq!(&first, &pricing::run(&bytes));
        // Re-serialising through a pretty printer and back reorders nothing the engine reads: same bytes out.
        let again: Value = serde_json::from_slice(&serde_json::to_vec_pretty(&req).unwrap()).unwrap();
        prop_assert_eq!(&first, &pricing::run(&serde_json::to_vec(&again).unwrap()));
    }

    #[test]
    fn sale_prices_never_raise_a_price(req in arb_request()) {
        let out = ok(&req);
        for (l, r) in req["lines"].as_array().unwrap().iter().zip(out["lines"].as_array().unwrap()) {
            prop_assert!(minor(&r["unit_minor"]) <= minor(&l["unit_minor"]));
            prop_assert_eq!(r["sale_applied"] == true, minor(&r["unit_minor"]) < minor(&l["unit_minor"]));
        }
    }
}

fn arb_balances() -> impl Strategy<Value = Vec<i64>> {
    proptest::collection::vec(prop_oneof![2 => Just(0i64), 4 => 1i64..400_000, 2 => 1i64..500, 1 => Just(i64::MAX)], 0..6)
}

proptest! {
    #![proptest_config(ProptestConfig::with_cases(2000))]

    /// Gift cards are a payment after tax and shipping: they never change what the rest of the engine answers, each pays at most its
    /// balance, together they pay at most the total, and what is left to pay is never below zero.
    #[test]
    fn gift_cards_pay_the_total_and_never_take_it_below_zero(req in arb_request(), balances in arb_balances()) {
        let base = ok(&req);
        prop_assert_eq!(minor(&base["gift_card_minor"]), 0);
        prop_assert_eq!(minor(&base["payable_minor"]), minor(&base["total_minor"]));
        prop_assert_eq!(&base["gift_cards"], &json!([]));

        let mut with = req.clone();
        with["gift_cards"] = json!(balances.iter().enumerate().map(|(i, b)| json!({ "id": format!("g{i}"), "balance_minor": b.to_string() })).collect::<Vec<_>>());
        let out = ok(&with);

        let strip = |v: &Value| { let mut v = v.clone(); for k in ["gift_card_minor", "payable_minor", "gift_cards"] { v.as_object_mut().unwrap().remove(k); } v };
        prop_assert_eq!(strip(&out), strip(&base), "a gift card changes nothing but the payment");

        let total = minor(&out["total_minor"]);
        let cards = out["gift_cards"].as_array().unwrap();
        prop_assert_eq!(cards.len(), balances.len());
        let mut left = total;
        let mut paid = 0;
        for (card, balance) in cards.iter().zip(&balances) {
            let (applied, after) = (minor(&card["applied_minor"]), minor(&card["balance_after_minor"]));
            prop_assert!(applied >= 0 && after >= 0);
            prop_assert!(applied <= *balance, "a card pays at most its balance");
            prop_assert_eq!(applied + after, *balance);
            prop_assert_eq!(applied, left.min(*balance), "each card pays what it can of what is still due, in order");
            left -= applied;
            paid += applied;
        }
        prop_assert!(paid <= total);
        prop_assert_eq!(minor(&out["gift_card_minor"]), paid);
        prop_assert_eq!(minor(&out["payable_minor"]), total - paid);
        prop_assert!(minor(&out["payable_minor"]) >= 0);
    }
}

/// The tax inside `gross` at `bp` basis points, rounded half up, as a provider would report it.
fn included(gross: i64, bp: i64) -> i64 {
    ((gross as i128 * bp as i128 + (10_000 + bp as i128) / 2) / (10_000 + bp as i128)) as i64
}

/// The same request on a tax-inclusive market, with the provider-shaped tax for the gross the exclusive answer priced.
fn inclusive_of(req: &Value, exclusive: &Value, items_bp: i64, shipping_bp: i64) -> Value {
    let items = included(minor(&exclusive["subtotal_minor"]) - minor(&exclusive["discount_minor"]), items_bp);
    let shipping = included(minor(&exclusive["shipping_minor"]), shipping_bp);
    let mut r = req.clone();
    r["tax"] = json!({ "mode": "stripe", "inclusive": true, "stripe": { "amount_minor": (items + shipping).to_string(), "shipping_amount_minor": shipping.to_string() } });
    r
}

fn without(v: &Value, keys: &[&str]) -> Value {
    let mut v = v.clone();
    for k in keys {
        v.as_object_mut().unwrap().remove(*k);
    }
    v
}

const RATES: [i64; 6] = [0, 500, 1000, 1900, 2000, 2700];

proptest! {
    #![proptest_config(ProptestConfig::with_cases(2000))]

    /// Inclusive: the total is the gross (items after discounts plus shipping), the tax sits inside it, and the reported net, the discount,
    /// the net shipping and the tax add back up to it. Everything before tax is what the exclusive answer priced.
    #[test]
    fn inclusive_totals_are_gross_and_the_tax_sits_inside_them(req in arb_request(), items_bp in 0usize..6, shipping_bp in 0usize..6) {
        let mut exclusive_req = req.clone();
        exclusive_req.as_object_mut().unwrap().remove("tax");
        let exclusive = ok(&exclusive_req);
        let out = ok(&inclusive_of(&req, &exclusive, RATES[items_bp], RATES[shipping_bp]));
        let (subtotal, discount, shipping, tax, total) = (minor(&out["subtotal_minor"]), minor(&out["discount_minor"]), minor(&out["shipping_minor"]),
            minor(&out["tax_minor"]), minor(&out["total_minor"]));
        prop_assert_eq!(total, subtotal - discount + shipping);
        prop_assert!(0 <= tax && tax <= total);
        let (net, shipping_net) = (minor(&out["subtotal_net_minor"]), minor(&out["shipping_net_minor"]));
        prop_assert!(0 <= shipping_net && shipping_net <= shipping);
        prop_assert!(net - discount >= 0, "the tax never passes the discounted items");
        prop_assert_eq!(net - discount + shipping_net + tax, total);
        prop_assert_eq!(out["tax"]["inclusive"].as_bool(), Some(true));
        let before_tax = ["tax_minor", "total_minor", "gift_card_minor", "payable_minor", "gift_cards", "tax", "subtotal_net_minor", "shipping_net_minor"];
        prop_assert_eq!(without(&out, &before_tax), without(&exclusive, &before_tax), "discounts, lines and shipping do not depend on the tax mode");
    }

    /// `inclusive: false` is today's request: the answer is the same bytes as without the field, and it names nothing new.
    #[test]
    fn exclusive_answers_are_unchanged_by_the_inclusive_field(req in arb_request()) {
        let mut explicit = req.clone();
        if explicit.get("tax").is_none() {
            explicit["tax"] = json!({ "mode": "none" });
        }
        explicit["tax"]["inclusive"] = json!(false);
        let bytes = pricing::run(&serde_json::to_vec(&explicit).unwrap());
        prop_assert_eq!(&bytes, &pricing::run(&serde_json::to_vec(&req).unwrap()));
        let text = String::from_utf8(bytes).unwrap();
        prop_assert!(!text.contains("inclusive") && !text.contains("_net_minor"));
    }
}

#[test]
fn rounding_is_half_up_and_never_depends_on_float() {
    // 12.5 of 25 minor units at 50% rounds up; 49 at 1% rounds down to nothing.
    for (unit, bp, expected) in [(25, 5000, 13), (49, 100, 0), (50, 100, 1), (1, 5000, 1), (3, 3333, 1), (200_000_000_000_000_001, 5000, 100_000_000_000_000_001)] {
        let out = ok(&request(vec![line("a", 1, unit)], &["P"], vec![percent("P", bp)]));
        assert_eq!(minor(&out["discount_minor"]), expected, "{bp} bp of {unit}");
    }
}

#[test]
fn the_generator_reaches_the_rules_it_claims_to_test() {
    use proptest::strategy::ValueTree;
    use proptest::test_runner::TestRunner;
    let mut runner = TestRunner::deterministic();
    let strategy = arb_request();
    let (mut applied, mut item_discounts, mut shipped, mut sale, mut free_ship, mut rejected_combo, mut tax, mut several) = (0, 0, 0, 0, 0, 0, 0, 0);
    for _ in 0..1000 {
        let req = strategy.new_tree(&mut runner).unwrap().current();
        let out = ok(&req);
        let ds = out["discounts"].as_array().unwrap();
        let n = ds.iter().filter(|d| d["applicable"] == true).count();
        applied += (n > 0) as i32;
        several += (n > 1) as i32;
        item_discounts += (minor(&out["discount_minor"]) > 0) as i32;
        shipped += (minor(&out["shipping_minor"]) > 0) as i32;
        sale += out["lines"].as_array().unwrap().iter().any(|l| l["sale_applied"] == true) as i32;
        free_ship += (minor(&out["shipping_discount_minor"]) > 0) as i32;
        rejected_combo += ds.iter().any(|d| d["reason"] == "DISCOUNT_CODE_NOT_HONOURED") as i32;
        tax += (minor(&out["tax_minor"]) > 0) as i32;
    }
    for (name, count) in [("applied", applied), ("several", several), ("item discounts", item_discounts), ("shipping", shipped), ("sale", sale),
        ("free shipping", free_ship), ("combination rejected", rejected_combo), ("tax", tax)] {
        assert!(count >= 20, "only {count} of 1000 generated requests exercised: {name}");
    }
}
