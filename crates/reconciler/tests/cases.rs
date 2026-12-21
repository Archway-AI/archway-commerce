//! The cases two reviews of PR #150 found: each one read `agree`, stopped the run, or gave a false difference.
//! `agree` means Stripe's own listing confirmed Commerce's money; absence of evidence is never agreement.
mod common;
use common::*;
use serde_json::{Value, json};

const M: &str = "11111111-1111-4111-8111-111111111111";
const N: &str = "22222222-2222-4222-8222-222222222222";

fn with_source(mut record: Value, source: &str) -> Value {
    record["source"] = json!(source);
    record
}

fn with(mut record: Value, field: &str, value: Value) -> Value {
    record[field] = value;
    record
}

/// One CAD order of 50.00 with a 5.00 refund, as Commerce holds it.
fn commerce_one() -> Value {
    commerce(&[M], vec![order("o1", M, "CAD", 5000, "pi_1")], vec![sale("t1", M, "o1", "pi_1", "CAD", 5000)], vec![commerce_refund("r1", M, "o1", 500, "re_1", "pi_1")])
}

/// The same money as Commerce's stored copy of Stripe's webhooks.
fn stored_only(merchants: &[&str]) -> Value {
    provider(merchants, vec![with_source(payment("pi_1", M, "CAD", 5000), "stored_event")], vec![with_source(provider_refund("re_1", M, "pi_1", "CAD", 500), "stored_event")])
}

fn reasons(r: &Value) -> Vec<(String, String, String)> {
    r["not_comparable"].as_array().unwrap().iter().map(|n| (n["reason"].as_str().unwrap().into(), n["set"].as_str().unwrap().into(), n["id"].as_str().unwrap().into())).collect()
}

fn skipped(r: &Value) -> Vec<(String, String, u64)> {
    r["skipped"].as_array().unwrap().iter().map(|k| (k["reason"].as_str().unwrap().into(), k["set"].as_str().unwrap().into(), k["count"].as_u64().unwrap())).collect()
}

fn pairs(list: &[(&str, &str)]) -> Vec<(String, String)> {
    list.iter().map(|(a, b)| (a.to_string(), b.to_string())).collect()
}

fn triples(list: &[(&str, &str, &str)]) -> Vec<(String, String, String)> {
    list.iter().map(|(a, b, c)| (a.to_string(), b.to_string(), c.to_string())).collect()
}

// Brief 1, a1: the listing covers the shop and lists nothing; only Commerce's stored webhooks hold the money.
#[test]
fn a_listing_that_covers_the_shop_and_lists_nothing_reports_commerce_money_missing() {
    let r = report(&snapshot(stored_only(&[M]), commerce_one()));
    assert_eq!(r["result"], "differences");
    assert_eq!(codes(&r), pairs(&[("capture_missing_at_provider", "pi_1"), ("refund_missing_at_provider", "re_1")]));
    assert_eq!(reasons(&r), triples(&[("stored_event_only", "payments", "pi_1"), ("stored_event_only", "refunds", "re_1")]));
}

// Brief 1, a2: no provider export, so the listing covers no shop.
#[test]
fn without_a_listing_the_shop_is_not_comparable() {
    let r = report(&snapshot(stored_only(&[]), commerce_one()));
    assert_eq!(r["result"], "incomplete");
    assert_eq!(r["differences"], json!([]));
    let got = reasons(&r);
    for want in [("merchant_not_covered", "merchants", M), ("stored_event_only", "payments", "pi_1"), ("stored_event_only", "refunds", "re_1")] {
        assert!(got.contains(&(want.0.into(), want.1.into(), want.2.into())), "{want:?} not in {got:?}");
    }
}

// Brief 1, a3: an org id that names no shop gives empty sets: a comparison of nothing.
#[test]
fn a_comparison_of_nothing_is_incomplete() {
    let r = report(&snapshot(provider(&[], vec![], vec![]), commerce(&["typo-org"], vec![], vec![], vec![])));
    assert_eq!(r["result"], "incomplete");
    assert_eq!(reasons(&r), triples(&[("merchant_not_covered", "merchants", "typo-org")]));
    // Covered, but nothing on either side.
    let r = report(&snapshot(provider(&[M], vec![], vec![]), commerce(&[M], vec![], vec![], vec![])));
    assert_eq!(r["result"], "incomplete");
    assert_eq!(reasons(&r), triples(&[("nothing_compared", "merchants", M)]));
    // No shop at all.
    let r = report(&snapshot(provider(&[], vec![], vec![]), commerce(&[], vec![], vec![], vec![])));
    assert_eq!(r["result"], "incomplete");
}

// Brief 2, a4: a declined attempt and its paid retry on one payment intent are one payment.
#[test]
fn a_declined_attempt_and_its_paid_retry_are_one_payment() {
    let declined = with(with(payment("pi_1", M, "CAD", 0), "status", json!("failed")), "captured_minor", json!(0));
    let s = snapshot(provider(&[M], vec![declined, payment("pi_1", M, "CAD", 5000)], vec![]), commerce(&[M], vec![order("o1", M, "CAD", 5000, "pi_1")], vec![sale("t1", M, "o1", "pi_1", "CAD", 5000)], vec![]));
    let r = report(&s);
    assert_eq!(r["result"], "agree", "{r}");
    assert_eq!(r["totals"][0]["provider_minor"], 5000);
    assert_eq!(text(&s), text(&reversed(&s)));
}

// Addendum 3: two succeeded captures on one payment intent are summed, not collapsed.
#[test]
fn several_captures_on_one_payment_intent_are_summed() {
    let two = vec![payment("pi_1", M, "CAD", 1000), payment("pi_1", M, "CAD", 1500)];
    let agreeing = snapshot(provider(&[M], two.clone(), vec![]), commerce(&[M], vec![order("o1", M, "CAD", 2500, "pi_1")], vec![sale("t1", M, "o1", "pi_1", "CAD", 2500)], vec![]));
    assert_eq!(report(&agreeing)["result"], "agree");
    let short = snapshot(provider(&[M], two, vec![]), commerce(&[M], vec![order("o1", M, "CAD", 2500, "pi_1")], vec![sale("t1", M, "o1", "pi_1", "CAD", 1000)], vec![]));
    let r = report(&short);
    assert_eq!(codes(&r), pairs(&[("capture_amount_differs", "pi_1")]));
    assert_eq!((r["differences"][0]["provider_minor"].clone(), r["differences"][0]["commerce_minor"].clone()), (json!(2500), json!(1000)));
}

// Brief 3, a5: an order imported from Shopify (src/importer/writes.ts) held no Stripe money.
#[test]
fn an_imported_shopify_order_is_skipped_with_its_reason() {
    let imported_sale = with(with(sale("t9", M, "o9", "x", "CAD", 4000), "payment_id", Value::Null), "provider_object_id", json!("shopify:777:sale"));
    let imported_refund_tx = with(with(with(sale("t9r", M, "o9", "x", "CAD", 1000), "payment_id", Value::Null), "provider_object_id", json!("shopify:refund:55")), "kind", json!("refund"));
    let imported_refund = with(commerce_refund("r9", M, "o9", 1000, "shopify:refund:55", "x"), "payment_id", Value::Null);
    let o9 = with(order("o9", M, "CAD", 4000, "x"), "payment_id", Value::Null);
    let s = snapshot(
        provider(&[M], vec![payment("pi_1", M, "CAD", 5000)], vec![]),
        commerce(&[M], vec![o9, order("o1", M, "CAD", 5000, "pi_1")], vec![imported_sale, imported_refund_tx, sale("t1", M, "o1", "pi_1", "CAD", 5000)], vec![imported_refund]),
    );
    let r = report(&s);
    assert_eq!(r["result"], "agree", "{r}");
    assert_eq!(skipped(&r), vec![("imported_from_shopify".into(), "payment_transactions".into(), 2), ("imported_from_shopify".into(), "refunds".into(), 1)]);
}

// Brief 4, a12: Commerce books the refund against the edit's payment, Stripe against the order's own.
#[test]
fn a_refund_booked_against_another_payment_is_reported() {
    let s: Value = serde_json::from_str(include_str!("fixtures/a12-refund-on-other-payment.json")).unwrap();
    let r = report(&s);
    assert_eq!(r["result"], "differences");
    assert_eq!(codes(&r), pairs(&[("refund_payment_differs", "re_1")]));
    assert_eq!(
        r["differences"][0]["correction"]["action"],
        json!({ "kind": "review_refund_payment", "refund_id": "re_1", "provider_payment_id": "pi_own", "commerce_payment_id": "pi_edit" })
    );
    // Where Commerce recorded a checkout session id instead of a payment intent, there is nothing to check it against.
    let mut session = s.clone();
    session["commerce"]["refunds"][0]["payment_id"] = json!("cs_edit_link");
    assert_eq!(report(&session)["result"], "agree");
}

// Brief 7: a record outside the listing's period is not comparable, not missing.
#[test]
fn a_record_outside_the_listing_period_is_not_comparable() {
    let at = |r: Value, t: u64| with(r, "created", json!(t));
    let mut p = provider(&[M], vec![at(payment("pi_1", M, "CAD", 5000), 150)], vec![]);
    p["period"] = json!({ "start": 100, "end": 200 });
    let c = commerce(
        &[M],
        vec![order("o1", M, "CAD", 5000, "pi_1"), order("o0", M, "CAD", 700, "pi_0")],
        vec![at(sale("t1", M, "o1", "pi_1", "CAD", 5000), 160), at(sale("t0", M, "o0", "pi_0", "CAD", 700), 50)],
        vec![],
    );
    let r = report(&snapshot(p.clone(), c.clone()));
    assert_eq!(r["result"], "incomplete");
    assert_eq!(r["differences"], json!([]));
    assert_eq!(reasons(&r), triples(&[("outside_listing_period", "payment_transactions", "t0")]));
    // A listing that states a period must date every record it compares.
    let mut undated = c;
    undated["payment_transactions"][0].as_object_mut().unwrap().remove("created");
    assert!(refused(&snapshot(p, undated)).contains("no created time"));
}

// Addendum 8: an order of one shop never answers for another shop's payment.
#[test]
fn orders_are_looked_up_by_merchant() {
    let s = snapshot(
        provider(&[M, N], vec![payment("pi_x", M, "CAD", 2500)], vec![provider_refund("re_x", M, "pi_x", "CAD", 500)]),
        commerce(&[M, N], vec![order("ord_n", N, "CAD", 2500, "pi_x")], vec![], vec![]),
    );
    let r = report(&s);
    assert_eq!(codes(&r), pairs(&[("payment_without_order", "pi_x"), ("refund_missing_in_commerce", "re_x")]));
    let refund = &r["differences"][1];
    assert_eq!(refund["correction"]["action"].get("order_id"), None, "{refund}");
    assert!(refund["records"].as_array().unwrap().iter().all(|rec| rec["merchant"] == M));
}

// Addendum 2: pending and failed refunds.
#[test]
fn pending_and_failed_refunds_are_compared() {
    let status = |r: Value, s: &str| with(r, "status", json!(s));
    let s = snapshot(
        provider(
            &[M],
            vec![payment("pi_1", M, "CAD", 2500)],
            vec![
                status(provider_refund("re_failed_at_stripe", M, "pi_1", "CAD", 600), "failed"),
                status(provider_refund("re_stripe_only", M, "pi_1", "CAD", 500), "pending"),
                status(provider_refund("re_amount", M, "pi_1", "CAD", 500), "pending"),
                status(provider_refund("re_never", M, "pi_1", "CAD", 50), "canceled"),
            ],
        ),
        commerce(
            &[M],
            vec![order("o1", M, "CAD", 2500, "pi_1")],
            vec![sale("t1", M, "o1", "pi_1", "CAD", 2500)],
            vec![
                status(commerce_refund("r1", M, "o1", 600, "re_failed_at_stripe", "pi_1"), "pending"),
                status(commerce_refund("r2", M, "o1", 400, "re_commerce_only", "pi_1"), "pending"),
                status(commerce_refund("r3", M, "o1", 99999, "re_amount", "pi_1"), "pending"),
                status(commerce_refund("r4", M, "o1", 70, "re_failed_in_commerce", "pi_1"), "failed"),
            ],
        ),
    );
    let r = report(&s);
    assert_eq!(r["result"], "differences");
    assert_eq!(
        codes(&r),
        pairs(&[("refund_amount_differs", "re_amount"), ("refund_missing_at_provider", "re_commerce_only"), ("refund_missing_in_commerce", "re_stripe_only"), ("refund_status_differs", "re_failed_at_stripe")])
    );
    let sides: Vec<&str> = r["skipped"].as_array().unwrap().iter().map(|k| { assert_eq!(k["reason"], "refund_never_paid"); k["side"].as_str().unwrap() }).collect();
    assert_eq!(sides, ["commerce", "provider"]);
}

// Addendum 5: Stripe counts these in thousandths; Commerce stores them in hundredths.
#[test]
fn three_decimal_currencies_are_not_comparable() {
    for code in ["BHD", "JOD", "KWD", "OMR", "TND"] {
        let s = snapshot(provider(&[M], vec![payment("pi_1", M, code, 1000)], vec![]), commerce(&[M], vec![order("o1", M, code, 1000, "pi_1")], vec![sale("t1", M, "o1", "pi_1", code, 1000)], vec![]));
        let r = report(&s);
        assert_eq!(r["result"], "incomplete", "{code}");
        assert!(reasons(&r).iter().any(|(reason, _, _)| reason == "currency_units_differ"), "{code}");
    }
}

// Addendum 6: an edit marked paid by hand (src/orders/payment-intents.ts recordStripeSale) is recorded under Stripe but is not its money.
#[test]
fn a_payment_marked_paid_by_hand_is_skipped() {
    let manual = with(sale("t2", M, "o1", "pi_1", "CAD", 2000), "provider_object_id", json!("manual:edit-1:evt-1"));
    let s = snapshot(provider(&[M], vec![payment("pi_1", M, "CAD", 1500)], vec![]), commerce(&[M], vec![order("o1", M, "CAD", 3500, "pi_1")], vec![sale("t1", M, "o1", "pi_1", "CAD", 1500), manual], vec![]));
    let r = report(&s);
    assert_eq!(r["result"], "agree", "{r}");
    assert_eq!(skipped(&r), vec![("marked_paid_outside_stripe".into(), "payment_transactions".into(), 1)]);
}

// Addendum 10.
#[test]
fn an_uncaptured_authorization_is_not_a_payment_without_an_order() {
    let s = snapshot(provider(&[M], vec![payment("pi_1", M, "CAD", 2500), payment("pi_auth", M, "CAD", 0)], vec![]), commerce(&[M], vec![order("o1", M, "CAD", 2500, "pi_1")], vec![sale("t1", M, "o1", "pi_1", "CAD", 2500)], vec![]));
    let r = report(&s);
    assert_eq!(r["result"], "agree", "{r}");
    assert_eq!(skipped(&r), vec![("nothing_captured".into(), "payments".into(), 1)]);
}

#[test]
fn a_sale_on_an_order_the_snapshot_lacks_is_not_comparable() {
    let s = snapshot(provider(&[M], vec![payment("pi_1", M, "CAD", 2500)], vec![]), commerce(&[M], vec![], vec![sale("t1", M, "ord_does_not_exist", "pi_1", "CAD", 2500)], vec![]));
    let r = report(&s);
    assert_ne!(r["result"], "agree");
    assert!(reasons(&r).contains(&("order_not_in_snapshot".into(), "payment_transactions".into(), "t1".into())), "{r}");
}

#[test]
fn a_captured_order_with_no_transaction_is_not_comparable() {
    let s = snapshot(
        provider(&[M], vec![payment("pi_1", M, "CAD", 2500)], vec![]),
        commerce(&[M], vec![order("o1", M, "CAD", 2500, "pi_1"), order("o_ghost", M, "CAD", 2500, "pi_ghost")], vec![sale("t1", M, "o1", "pi_1", "CAD", 2500)], vec![]),
    );
    let r = report(&s);
    assert_eq!(r["result"], "incomplete");
    assert_eq!(reasons(&r), triples(&[("order_without_transaction", "orders", "o_ghost")]));
}

#[test]
fn a_disagreeing_stored_event_is_shown_beside_the_listing_not_as_commerce() {
    let s = snapshot(
        provider(&[M], vec![payment("pi_1", M, "CAD", 2500), with_source(payment("pi_1", M, "CAD", 2000), "stored_event")], vec![]),
        commerce(&[M], vec![order("o1", M, "CAD", 2500, "pi_1")], vec![sale("t1", M, "o1", "pi_1", "CAD", 2400)], vec![]),
    );
    let r = report(&s);
    assert_eq!(codes(&r), pairs(&[("capture_amount_differs", "pi_1"), ("provider_sources_disagree", "pi_1")]));
    assert_eq!(
        r["differences"][1]["impact_preview"]["metrics"],
        json!([{ "label": "Stripe", "value": "25.00 CAD" }, { "label": "Stored event", "value": "20.00 CAD", "delta": "-5.00 CAD", "tone": "danger" }])
    );
}

// A stored event that matches the listing in everything but its time is the same record, not a disagreement.
#[test]
fn a_stored_event_without_a_time_agrees_with_the_dated_listing() {
    let mut p = provider(&[M], vec![with(payment("pi_1", M, "CAD", 5000), "created", json!(150)), with_source(payment("pi_1", M, "CAD", 5000), "stored_event")], vec![]);
    p["period"] = json!({ "start": 100, "end": 200 });
    let s = snapshot(p, commerce(&[M], vec![order("o1", M, "CAD", 5000, "pi_1")], vec![with(sale("t1", M, "o1", "pi_1", "CAD", 5000), "created", json!(160))], vec![]));
    assert_eq!(report(&s)["result"], "agree");
}

fn not_comparable(r: &Value) -> Vec<(String, String, String, String)> {
    r["not_comparable"].as_array().unwrap().iter()
        .map(|n| (n["reason"].as_str().unwrap().into(), n["side"].as_str().unwrap().into(), n["set"].as_str().unwrap().into(), n["id"].as_str().unwrap().into()))
        .collect()
}

// Review 2, item 2: Stripe lists the money but no shop can be told for it. Commerce's record of it is not missing at Stripe.
#[test]
fn commerce_money_whose_stripe_record_is_unplaced_is_not_missing_at_stripe() {
    let mut p = provider(&[M], vec![payment("pi_1", M, "CAD", 5000)], vec![]);
    p["unattributed"] = json!([
        { "set": "payments", "id": "ch_2", "payment_id": "pi_2" },
        { "set": "payments", "id": "ch_3", "payment_id": "pi_3" },
        { "set": "refunds", "id": "re_1" },
    ]);
    let by_charge = with(sale("t3", M, "o3", "pi_other", "CAD", 700), "provider_object_id", json!("ch_3"));
    let s = snapshot(p, commerce(
        &[M],
        vec![order("o1", M, "CAD", 5000, "pi_1"), order("o2", M, "CAD", 900, "pi_2"), order("o3", M, "CAD", 700, "pi_other")],
        vec![sale("t1", M, "o1", "pi_1", "CAD", 5000), sale("t2", M, "o2", "pi_2", "CAD", 900), by_charge],
        // re_1 is unplaced by its own id; re_9 is a refund of an unplaced charge's payment.
        vec![commerce_refund("r1", M, "o1", 500, "re_1", "pi_1"), commerce_refund("r9", M, "o2", 100, "re_9", "pi_2")],
    ));
    let r = report(&s);
    assert_eq!(r["differences"], json!([]), "{r}");
    assert_eq!(r["result"], "incomplete");
    let commerce: Vec<_> = not_comparable(&r).into_iter().filter(|n| n.1 == "commerce").map(|n| (n.0, n.2, n.3)).collect();
    assert_eq!(commerce, triples(&[("shop_not_named", "payment_transactions", "t2"), ("shop_not_named", "payment_transactions", "t3"), ("shop_not_named", "refunds", "r1"), ("shop_not_named", "refunds", "r9")]));
}

// Review 2, item 3: webhooks arrive out of order, so Commerce's stored copy is behind while its books match Stripe.
#[test]
fn an_older_stored_event_does_not_change_the_result_when_the_listing_and_commerce_agree() {
    let older = with_source(with(provider_refund("re_1", M, "pi_1", "CAD", 500), "status", json!("pending")), "stored_event");
    let p = provider(&[M], vec![payment("pi_1", M, "CAD", 5000)], vec![provider_refund("re_1", M, "pi_1", "CAD", 500), older]);
    let r = report(&snapshot(p, commerce_one()));
    assert_eq!((r["result"].as_str(), &r["differences"]), (Some("agree"), &json!([])), "{r}");
    assert_eq!(r["stored_event_disagreements"], json!([{ "side": "provider", "set": "refunds", "id": "re_1", "merchant": M, "currency": "CAD", "amount_minor": 500, "status": "pending" }]));
}

// Review 2, item 4: an order of another shop answers for nothing.
#[test]
fn a_row_that_names_another_shops_order_is_not_comparable() {
    let s = snapshot(
        provider(&[M, N], vec![payment("pi_1", M, "CAD", 2500), payment("pi_2", N, "USD", 2500)], vec![provider_refund("re_1", M, "pi_1", "USD", 500)]),
        commerce(
            &[M, N],
            vec![order("o1", M, "CAD", 2500, "pi_1"), order("o2", N, "USD", 2500, "pi_2")],
            vec![sale("t1", M, "o1", "pi_1", "CAD", 2500), sale("t2", N, "o2", "pi_2", "USD", 2500), sale("t3", M, "o2", "pi_3", "USD", 1)],
            vec![commerce_refund("r1", M, "o2", 500, "re_1", "pi_1")],
        ),
    );
    let r = report(&s);
    assert_ne!(r["result"], "agree", "{r}");
    for want in [("order_not_in_snapshot", "payment_transactions", "t3"), ("order_not_in_snapshot", "refunds", "r1")] {
        assert!(reasons(&r).contains(&(want.0.into(), want.1.into(), want.2.into())), "{want:?} not in {r}");
    }
}

// Review 2, item 5: the second capture of one payment is after the period.
#[test]
fn a_payment_captured_on_both_sides_of_the_period_end_is_outside_the_period() {
    let dated = |amount, at: u64| with(payment("pi_1", M, "CAD", amount), "created", json!(at));
    let mut p = provider(&[M], vec![dated(1000, 1500), dated(1000, 2050)], vec![]);
    p["period"] = json!({ "start": 1000, "end": 2000 });
    let s = snapshot(p, commerce(&[M], vec![order("o1", M, "CAD", 1000, "pi_1")], vec![with(sale("t1", M, "o1", "pi_1", "CAD", 1000), "created", json!(1500))], vec![]));
    let r = report(&s);
    assert_eq!(r["differences"], json!([]), "{r}");
    assert_eq!(reasons(&r), triples(&[("nothing_compared", "merchants", M), ("outside_listing_period", "payment_transactions", "t1"), ("outside_listing_period", "payments", "pi_1")]));
}

// Review 2, item 6: captured money needs a succeeded payment behind it.
#[test]
fn a_captured_order_with_no_succeeded_payment_is_not_comparable() {
    let paid = |orders: Vec<Value>, transactions: Vec<Value>| {
        let orders = [vec![order("o1", M, "CAD", 2500, "pi_1")], orders].concat();
        let transactions = [vec![sale("t1", M, "o1", "pi_1", "CAD", 2500)], transactions].concat();
        report(&snapshot(provider(&[M], vec![payment("pi_1", M, "CAD", 2500)], vec![]), commerce(&[M], orders, transactions, vec![])))
    };
    let ghost = |payment_id: Value| with(order("o_ghost", M, "CAD", 2500, "pi_ghost"), "payment_id", payment_id);
    let failed = with(sale("t_fail", M, "o_ghost", "pi_ghost", "CAD", 2500), "status", json!("failed"));
    for r in [paid(vec![ghost(Value::Null)], vec![]), paid(vec![ghost(json!("pi_ghost"))], vec![failed])] {
        assert_eq!(r["result"], "incomplete", "{r}");
        assert_eq!(reasons(&r), triples(&[("order_without_transaction", "orders", "o_ghost")]));
    }
    // An order marked paid by hand (cm.order.mark_as_paid) holds its money in a succeeded manual row and names no payment.
    let mut by_hand = with(sale("t_hand", M, "o_ghost", "manual_1", "CAD", 2500), "kind", json!("manual"));
    by_hand["provider"] = json!("manual");
    by_hand["payment_id"] = Value::Null;
    let r = paid(vec![ghost(Value::Null)], vec![by_hand]);
    assert_eq!(r["result"], "agree", "{r}");
}
