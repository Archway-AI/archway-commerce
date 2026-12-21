//! Property tests: a generated consistent history agrees, each single injected fault gives exactly one difference
//! with the right code and key, and a history Stripe's listing does not confirm never agrees.
mod common;
use common::*;
use proptest::prelude::*;
use proptest::sample::Index;
use serde_json::{Value, json};

const CURRENCIES: [&str; 4] = ["CAD", "USD", "EUR", "JPY"];

#[derive(Debug, Clone)]
struct OrderPlan {
    merchant: usize,
    currency: &'static str,
    capture: u64,
    /// Each refund is capture * n / 300, so up to three of them never exceed the capture.
    refund_parts: Vec<u64>,
    /// Which Stripe sources mirror the records: the export, or the export and an identical stored event (they collapse).
    /// A stored event alone is never Stripe's confirmation, so it is not a consistent history.
    source: u8,
}

#[derive(Debug, Clone)]
struct History {
    merchants: Vec<String>,
    orders: Vec<OrderPlan>,
}

fn arb_history(min_merchants: usize) -> impl Strategy<Value = History> {
    (min_merchants..=3usize, proptest::sample::subsequence(CURRENCIES.to_vec(), 1..=2)).prop_flat_map(|(merchant_count, currencies)| {
        let order = (0..merchant_count, proptest::sample::select(currencies), 300u64..5_000_000, proptest::collection::vec(1u64..=100, 0..=3), 0u8..2)
            .prop_map(|(merchant, currency, capture, refund_parts, source)| OrderPlan { merchant, currency, capture, refund_parts, source });
        // Every shop has an order: a covered shop where nothing is compared is not agreement.
        proptest::collection::vec(order, merchant_count..8).prop_map(move |mut orders| {
            for (m, o) in orders.iter_mut().take(merchant_count).enumerate() {
                o.merchant = m;
            }
            History { merchants: (0..merchant_count).map(|m| format!("org-{m:04}")).collect(), orders }
        })
    })
}

fn mirrored(record: Value, source: u8) -> Vec<Value> {
    let with = |s: &str| {
        let mut r = record.clone();
        r["source"] = json!(s);
        r
    };
    match source {
        0 => vec![with("provider_export")],
        _ => vec![with("stored_event"), with("provider_export")],
    }
}

fn build(h: &History) -> Value {
    let merchants: Vec<&str> = h.merchants.iter().map(String::as_str).collect();
    let (mut payments, mut provider_refunds, mut orders, mut sales, mut refunds) = (vec![], vec![], vec![], vec![], vec![]);
    for (i, o) in h.orders.iter().enumerate() {
        let (m, pi, ord) = (merchants[o.merchant], format!("pi_{i}"), format!("ord-{i}"));
        payments.extend(mirrored(payment(&pi, m, o.currency, o.capture), o.source));
        let refunded: u64 = o.refund_parts.iter().map(|n| o.capture * n / 300).sum();
        orders.push(json!({ "id": ord, "merchant": m, "number": 1000 + i, "currency": o.currency, "total_minor": o.capture,
                            "captured_minor": o.capture, "refunded_minor": refunded, "payment_id": pi }));
        sales.push(sale(&format!("tx-{i}"), m, &ord, &pi, o.currency, o.capture));
        for (j, n) in o.refund_parts.iter().enumerate() {
            let (re, amount) = (format!("re_{i}_{j}"), o.capture * n / 300);
            provider_refunds.extend(mirrored(provider_refund(&re, m, &pi, o.currency, amount), o.source));
            refunds.push(commerce_refund(&format!("cr-{i}-{j}"), m, &ord, amount, &re, &pi));
        }
    }
    snapshot(provider(&merchants, payments, provider_refunds), commerce(&merchants, orders, sales, refunds))
}

/// Exactly one difference, with this code and key.
fn only(report: &Value, code: &str, key: &str) -> Result<(), TestCaseError> {
    prop_assert_eq!(codes(report), vec![(code.to_owned(), key.to_owned())]);
    prop_assert_eq!(&report["result"], "differences");
    prop_assert_eq!(&report["not_comparable"], &json!([]));
    Ok(())
}

/// Every provider payment record (both sources) for one id.
fn provider_payments<'a>(s: &'a mut Value, id: &str) -> impl Iterator<Item = &'a mut Value> {
    let id = id.to_owned();
    s["provider"]["payments"].as_array_mut().unwrap().iter_mut().filter(move |p| p["id"] == id.as_str())
}

/// Fisher-Yates with a small LCG: a reorder driven by one generated seed.
fn shuffle(list: &mut [Value], seed: &mut u64) {
    for i in (1..list.len()).rev() {
        *seed = seed.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
        list.swap(i, (*seed >> 33) as usize % (i + 1));
    }
}

proptest! {
    #![proptest_config(ProptestConfig::with_cases(128))]

    #[test]
    fn a_consistent_history_agrees(h in arb_history(1)) {
        let r = report(&build(&h));
        prop_assert_eq!(&r["result"], "agree");
        prop_assert_eq!(&r["differences"], &json!([]));
        prop_assert_eq!(&r["not_comparable"], &json!([]));
        for t in r["totals"].as_array().unwrap() {
            prop_assert_eq!(&t["provider_minor"], &t["commerce_minor"]);
        }
    }

    #[test]
    fn shuffling_the_input_gives_an_identical_report(h in arb_history(1), mut seed in any::<u64>()) {
        let s = build(&h);
        let mut shuffled = s.clone();
        for (set, list) in [("provider", "merchants"), ("provider", "payments"), ("provider", "refunds"), ("commerce", "merchants"),
                            ("commerce", "orders"), ("commerce", "payment_transactions"), ("commerce", "refunds")] {
            shuffle(shuffled[set][list].as_array_mut().unwrap(), &mut seed);
        }
        prop_assert_eq!(text(&s), text(&shuffled));
    }

    #[test]
    fn a_lost_refund_is_missing_in_commerce(h in arb_history(1), pick in any::<Index>()) {
        let mut s = build(&h);
        let refunds = s["commerce"]["refunds"].as_array_mut().unwrap();
        prop_assume!(!refunds.is_empty());
        let lost = refunds.remove(pick.index(refunds.len()));
        only(&report(&s), "refund_missing_in_commerce", lost["provider_refund_id"].as_str().unwrap())?;
    }

    #[test]
    fn a_doubled_capture_is_duplicated(h in arb_history(1), pick in any::<Index>()) {
        let mut s = build(&h);
        let sales = s["commerce"]["payment_transactions"].as_array_mut().unwrap();
        let mut copy = sales[pick.index(sales.len())].clone();
        copy["id"] = json!("tx-doubled");
        let key = copy["payment_id"].as_str().unwrap().to_owned();
        sales.push(copy);
        only(&report(&s), "capture_duplicated", &key)?;
    }

    #[test]
    fn a_wrong_provider_amount_differs(h in arb_history(1), pick in any::<Index>(), change in 1u64..1000) {
        let mut s = build(&h);
        let key = format!("pi_{}", pick.index(h.orders.len()));
        for p in provider_payments(&mut s, &key) {
            p["captured_minor"] = json!(p["captured_minor"].as_u64().unwrap() + change);
        }
        only(&report(&s), "capture_amount_differs", &key)?;
    }

    #[test]
    fn a_wrong_provider_currency_differs(h in arb_history(1), pick in any::<Index>(), other in any::<Index>()) {
        let mut s = build(&h);
        let i = pick.index(h.orders.len());
        let others: Vec<&str> = CURRENCIES.iter().copied().filter(|c| *c != h.orders[i].currency).collect();
        let currency = others[other.index(others.len())];
        let key = format!("pi_{i}");
        for p in provider_payments(&mut s, &key) {
            p["currency"] = json!(currency);
        }
        only(&report(&s), "capture_currency_differs", &key)?;
    }

    #[test]
    fn a_wrong_provider_merchant_differs(h in arb_history(2), pick in any::<Index>(), other in any::<Index>()) {
        let mut s = build(&h);
        let i = pick.index(h.orders.len());
        let others: Vec<&String> = h.merchants.iter().enumerate().filter(|(m, _)| *m != h.orders[i].merchant).map(|(_, m)| m).collect();
        let merchant = others[other.index(others.len())];
        let key = format!("pi_{i}");
        for p in provider_payments(&mut s, &key) {
            p["merchant"] = json!(merchant);
        }
        only(&report(&s), "merchant_differs", &key)?;
    }

    #[test]
    fn a_provider_payment_without_an_order_is_reported(h in arb_history(1), merchant in any::<Index>(), currency in any::<Index>(), amount in 1u64..1_000_000) {
        let mut s = build(&h);
        let m = &h.merchants[merchant.index(h.merchants.len())];
        let fresh = payment("pi_fresh", m, CURRENCIES[currency.index(CURRENCIES.len())], amount);
        s["provider"]["payments"].as_array_mut().unwrap().push(fresh);
        only(&report(&s), "payment_without_order", "pi_fresh")?;
    }

    #[test]
    fn stored_events_alone_never_agree(h in arb_history(1)) {
        let mut s = build(&h);
        for list in ["payments", "refunds"] {
            let records = s["provider"][list].as_array_mut().unwrap();
            records.retain(|r| r["source"] == "provider_export");
            for r in records.iter_mut() {
                r["source"] = json!("stored_event");
            }
        }
        let r = report(&s);
        prop_assert_ne!(&r["result"], "agree");
        let nc = r["not_comparable"].as_array().unwrap();
        prop_assert!(nc.iter().any(|n| n["reason"] == "stored_event_only"));
    }

    #[test]
    fn a_listing_that_does_not_cover_a_shop_never_agrees(h in arb_history(1), pick in any::<Index>()) {
        let mut s = build(&h);
        let dropped = h.merchants[pick.index(h.merchants.len())].clone();
        s["provider"]["merchants"].as_array_mut().unwrap().retain(|m| *m != dropped.as_str());
        let r = report(&s);
        prop_assert_ne!(&r["result"], "agree");
        let shop = r["not_comparable"].as_array().unwrap().iter().any(|n| n["reason"] == "merchant_not_covered" && n["set"] == "merchants" && n["id"] == dropped.as_str());
        prop_assert!(shop, "{}", r);
    }

    #[test]
    fn an_empty_listing_reports_every_commerce_record_missing(h in arb_history(1)) {
        let mut s = build(&h);
        s["provider"]["payments"] = json!([]);
        s["provider"]["refunds"] = json!([]);
        let r = report(&s);
        prop_assert_eq!(&r["result"], "differences");
        let missing = codes(&r).iter().filter(|(code, _)| code == "capture_missing_at_provider").count();
        prop_assert_eq!(missing, h.orders.len());
    }
}
