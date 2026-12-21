//! One rule per test, on small hand-written snapshots.
mod common;
use common::*;
use serde_json::{Value, json};

const M: &str = "org-merchant-1";

/// One CAD order of 25.00 captured by one sale, with one 5.00 refund, mirrored at Stripe.
fn agreeing() -> Value {
    snapshot(
        provider(&[M], vec![payment("pi_1", M, "CAD", 2500)], vec![provider_refund("re_1", M, "pi_1", "CAD", 500)]),
        commerce(&[M], vec![order("ord-1", M, "CAD", 2500, "pi_1")], vec![sale("tx-1", M, "ord-1", "pi_1", "CAD", 2500)], vec![commerce_refund("cr-1", M, "ord-1", 500, "re_1", "pi_1")]),
    )
}

#[test]
fn matching_sets_agree_with_totals() {
    let r = report(&agreeing());
    assert_eq!(r["result"], "agree");
    assert_eq!(r["ledger"], "absent");
    assert_eq!(
        r["totals"],
        json!([
            { "merchant": M, "currency": "CAD", "operation": "capture", "provider_minor": 2500, "commerce_minor": 2500, "differences": 0, "overflow": false },
            { "merchant": M, "currency": "CAD", "operation": "refund", "provider_minor": 500, "commerce_minor": 500, "differences": 0, "overflow": false },
        ])
    );
}

#[test]
fn a_missing_set_is_incomplete_never_agree() {
    let full = agreeing();
    for (missing, reason, present) in [("provider", "provider_set_missing", "commerce"), ("commerce", "commerce_set_missing", "provider")] {
        let mut s = full.clone();
        s[missing] = Value::Null;
        let r = report(&s);
        assert_eq!(r["result"], "incomplete");
        let nc = r["not_comparable"].as_array().unwrap();
        assert!(!nc.is_empty());
        assert!(nc.iter().all(|n| n["reason"] == reason && n["side"] == present));
    }
    let mut neither = full;
    neither["provider"] = Value::Null;
    neither["commerce"] = Value::Null;
    assert_eq!(report(&neither)["result"], "incomplete");
}

#[test]
fn stripe_money_that_names_no_shop_is_never_agreement() {
    let mut s = agreeing();
    s["provider"]["unattributed"] = json!([{ "set": "refunds", "id": "re_nobody" }, { "set": "payments", "id": "ch_nobody" }]);
    let r = report(&s);
    assert_eq!(r["result"], "incomplete");
    assert_eq!(r["differences"], json!([]));
    assert_eq!(
        r["not_comparable"],
        json!([
            { "reason": "shop_not_named", "side": "provider", "set": "payments", "id": "ch_nobody", "merchant": M },
            { "reason": "shop_not_named", "side": "provider", "set": "refunds", "id": "re_nobody", "merchant": M },
        ])
    );
}

#[test]
fn currencies_whose_units_differ_are_not_comparable() {
    let s = snapshot(
        provider(&[M], vec![payment("pi_1", M, "ISK", 250000)], vec![]),
        commerce(&[M], vec![order("ord-1", M, "ISK", 2500, "pi_1")], vec![sale("tx-1", M, "ord-1", "pi_1", "ISK", 2500)], vec![]),
    );
    let r = report(&s);
    assert_eq!(r["result"], "incomplete");
    assert_eq!(r["differences"], json!([]));
    let nc: Vec<(&str, &str)> = r["not_comparable"].as_array().unwrap().iter().map(|n| (n["reason"].as_str().unwrap(), n["set"].as_str().unwrap())).collect();
    assert_eq!(nc, [("currency_units_differ", "orders"), ("currency_units_differ", "payment_transactions"), ("currency_units_differ", "payments"), ("nothing_compared", "merchants")]);
}

#[test]
fn an_overflowing_sum_is_not_comparable() {
    let half = u64::MAX / 2 + 1;
    let s = snapshot(
        provider(&[M], vec![payment("pi_1", M, "CAD", 10)], vec![]),
        commerce(&[M], vec![order("ord-1", M, "CAD", 10, "pi_1")], vec![sale("tx-1", M, "ord-1", "pi_1", "CAD", half), sale("tx-2", M, "ord-1", "pi_1", "CAD", half)], vec![]),
    );
    let r = report(&s);
    assert_eq!(r["result"], "incomplete");
    let reasons: Vec<&str> = r["not_comparable"].as_array().unwrap().iter().map(|n| n["reason"].as_str().unwrap()).collect();
    assert_eq!(reasons, ["amount_overflow", "amount_overflow", "amount_overflow", "nothing_compared"]);
}

#[test]
fn an_overflowing_total_is_flagged_with_null_sums() {
    let big = u64::MAX - 1;
    let s = snapshot(
        provider(&[M], vec![payment("pi_1", M, "CAD", big), payment("pi_2", M, "CAD", big)], vec![]),
        commerce(
            &[M],
            vec![order("ord-1", M, "CAD", big, "pi_1"), order("ord-2", M, "CAD", big, "pi_2")],
            vec![sale("tx-1", M, "ord-1", "pi_1", "CAD", big), sale("tx-2", M, "ord-2", "pi_2", "CAD", big)],
            vec![],
        ),
    );
    let r = report(&s);
    assert_eq!(r["result"], "agree");
    let t = &r["totals"][0];
    assert_eq!((t["overflow"].clone(), t["provider_minor"].clone(), t["commerce_minor"].clone()), (json!(true), Value::Null, Value::Null));
}

#[test]
fn bad_snapshots_are_refused() {
    let good = agreeing();
    let mut wrong_version = good.clone();
    wrong_version["version"] = json!(2);
    let mut float_amount = good.clone();
    float_amount["provider"]["payments"][0]["captured_minor"] = json!(25.0);
    let mut negative = good.clone();
    negative["commerce"]["orders"][0]["total_minor"] = json!(-1);
    let mut lowercase = good.clone();
    lowercase["provider"]["payments"][0]["currency"] = json!("cad");
    let mut unknown = good.clone();
    unknown["commerce"]["orders"][0]["note"] = json!("x");
    let mut unknown_top = good.clone();
    unknown_top["extra"] = json!(1);
    let mut wrong_format = good.clone();
    wrong_format["format"] = json!("something-else");
    let mut conflicting = good.clone();
    let mut other = conflicting["commerce"]["orders"][0].clone();
    other["total_minor"] = json!(1);
    conflicting["commerce"]["orders"].as_array_mut().unwrap().push(other);
    for s in [wrong_version, float_amount, negative, lowercase, unknown, unknown_top, wrong_format, conflicting] {
        refused(&s);
    }
}

#[test]
fn identical_duplicates_collapse() {
    let mut s = agreeing();
    let tx = s["commerce"]["payment_transactions"][0].clone();
    s["commerce"]["payment_transactions"].as_array_mut().unwrap().push(tx);
    let mut stored = s["provider"]["payments"][0].clone();
    stored["source"] = json!("stored_event");
    s["provider"]["payments"].as_array_mut().unwrap().push(stored);
    assert_eq!(report(&s)["result"], "agree");
}

#[test]
fn disagreeing_provider_sources_are_reported_and_the_export_is_compared() {
    let mut s = agreeing();
    let mut stored = s["provider"]["payments"][0].clone();
    stored["source"] = json!("stored_event");
    stored["captured_minor"] = json!(9999);
    s["provider"]["payments"].as_array_mut().unwrap().push(stored);
    // The listing and Commerce agree: the stored copy is shown and changes nothing.
    let r = report(&s);
    assert_eq!((r["result"].as_str(), codes(&r)), (Some("agree"), vec![]));
    assert_eq!(r["stored_event_disagreements"][0]["amount_minor"], 9999);
    // They disagree: it is reported too.
    s["commerce"]["payment_transactions"][0]["amount_minor"] = json!(2400);
    let r = report(&s);
    assert_eq!(r["result"], "differences");
    assert_eq!(codes(&r), [("capture_amount_differs".to_owned(), "pi_1".to_owned()), ("provider_sources_disagree".to_owned(), "pi_1".to_owned())]);
    let d = &r["differences"][1];
    assert_eq!(d["correction"]["action"], json!({ "kind": "review_provider_sources", "key": "pi_1" }));
    assert_eq!(d["records"].as_array().unwrap().len(), 2);
}

#[test]
fn the_same_input_in_another_order_gives_identical_bytes() {
    let s = snapshot(
        provider(&[M, "org-2"], vec![payment("pi_1", M, "CAD", 2500), payment("pi_2", "org-2", "USD", 100), payment("pi_3", M, "CAD", 7)], vec![provider_refund("re_1", M, "pi_1", "CAD", 500)]),
        commerce(
            &[M, "org-2"],
            vec![order("ord-1", M, "CAD", 2500, "pi_1"), order("ord-2", "org-2", "USD", 100, "pi_2")],
            vec![sale("tx-1", M, "ord-1", "pi_1", "CAD", 2400), sale("tx-2", "org-2", "ord-2", "pi_2", "USD", 100), sale("tx-3", "org-2", "ord-2", "pi_2", "USD", 100)],
            vec![commerce_refund("cr-1", M, "ord-1", 400, "re_1", "pi_1"), commerce_refund("cr-2", M, "ord-1", 1, "re_9", "pi_1")],
        ),
    );
    let r = report(&s);
    assert!(codes(&r).len() >= 4, "{r}");
    assert_eq!(text(&s), text(&reversed(&s)));
}

#[test]
fn impact_preview_and_correction_text_carry_no_ids() {
    let s = snapshot(
        provider(&[M], vec![payment("pi_1", M, "CAD", 2500), payment("pi_2", M, "JPY", 300)], vec![provider_refund("re_1", M, "pi_1", "CAD", 500)]),
        commerce(&[M], vec![order("ord-1", M, "CAD", 2500, "pi_1")], vec![sale("tx-1", M, "ord-1", "pi_1", "CAD", 2000)], vec![]),
    );
    let r = report(&s);
    let diffs = r["differences"].as_array().unwrap();
    assert_eq!(diffs.len(), 3);
    for d in diffs {
        let shown = format!("{}{}", d["impact_preview"], d["correction"]["text"]);
        for rec in d["records"].as_array().unwrap() {
            for id in [&rec["id"], &rec["merchant"]] {
                assert!(!shown.contains(id.as_str().unwrap()), "{id} leaked into {shown}");
            }
        }
        assert_eq!(d["impact_preview"]["notice"], d["correction"]["text"]);
        assert_eq!(d["impact_preview"]["exceptionsCount"], d["records"].as_array().unwrap().len());
    }
    let amount = diffs.iter().find(|d| d["code"] == "capture_amount_differs").unwrap();
    assert_eq!(
        amount["impact_preview"]["metrics"],
        json!([{ "label": "Stripe", "value": "25.00 CAD" }, { "label": "Commerce", "value": "20.00 CAD", "delta": "-5.00 CAD", "tone": "danger" }])
    );
    assert_eq!(amount["impact_preview"]["scopeLabel"], "Capture · CAD");
    let yen = diffs.iter().find(|d| d["code"] == "payment_without_order").unwrap();
    assert_eq!(yen["impact_preview"]["metrics"][0]["value"], "300 JPY");
}

#[test]
fn out_of_scope_records_are_skipped_and_counted() {
    let mut s = agreeing();
    let mut gift = commerce_refund("cr-g", M, "ord-1", 100, "gc_1", "pi_1");
    gift["tender"] = json!("gift_card");
    let mut unsent = commerce_refund("cr-u", M, "ord-1", 100, "x", "pi_1");
    unsent["provider_refund_id"] = Value::Null;
    unsent["status"] = json!("pending");
    let mut dispute = sale("tx-d", M, "ord-1", "pi_1", "CAD", 100);
    dispute["kind"] = json!("dispute");
    s["commerce"]["refunds"].as_array_mut().unwrap().extend([gift, unsent]);
    s["commerce"]["payment_transactions"].as_array_mut().unwrap().push(dispute);
    let r = report(&s);
    assert_eq!(r["result"], "agree");
    let reasons: Vec<&str> = r["skipped"].as_array().unwrap().iter().map(|k| k["reason"].as_str().unwrap()).collect();
    assert_eq!(reasons, ["dispute_not_compared_in_v1", "not_provider_money", "refund_not_sent_yet"]);
}

#[test]
fn each_comparison_rule_gives_its_code() {
    let n = "org-not-covered";
    let s = snapshot(
        provider(
            &[M],
            vec![payment("pi_ok", M, "CAD", 100), payment("pi_order", M, "CAD", 100), json!({ "id": "pi_fail", "merchant": M, "currency": "CAD", "captured_minor": 0, "status": "failed", "source": "provider_export" }), payment("pi_nc", n, "CAD", 5)],
            vec![provider_refund("re_amt", M, "pi_ok", "CAD", 10), provider_refund("re_cur", M, "pi_ok", "USD", 10), json!({ "id": "re_st", "merchant": M, "payment_id": "pi_ok", "currency": "CAD", "amount_minor": 10, "status": "pending", "source": "provider_export" })],
        ),
        commerce(
            &[M],
            vec![order("ord-1", M, "CAD", 100, "pi_ok"), order("ord-2", M, "CAD", 100, "pi_order")],
            vec![sale("tx-1", M, "ord-1", "pi_ok", "CAD", 100), sale("tx-2", M, "ord-1", "pi_fail", "CAD", 100), sale("tx-3", M, "ord-1", "pi_extra", "CAD", 3)],
            vec![
                commerce_refund("cr-1", M, "ord-1", 11, "re_amt", "pi_ok"),
                commerce_refund("cr-2", M, "ord-1", 10, "re_cur", "pi_ok"),
                commerce_refund("cr-3", M, "ord-1", 10, "re_st", "pi_ok"),
                commerce_refund("cr-4", M, "ord-1", 10, "re_lost", "pi_ok"),
                commerce_refund("cr-5", M, "ord-missing", 10, "re_x", "pi_ok"),
            ],
        ),
    );
    let r = report(&s);
    let mut got = codes(&r);
    got.sort();
    let want: Vec<(String, String)> = [
        ("capture_missing_at_provider", "pi_extra"),
        ("capture_missing_in_commerce", "pi_order"),
        ("capture_status_differs", "pi_fail"),
        ("refund_amount_differs", "re_amt"),
        ("refund_currency_differs", "re_cur"),
        ("refund_missing_at_provider", "re_lost"),
        ("refund_status_differs", "re_st"),
    ]
    .iter()
    .map(|(a, b)| (a.to_string(), b.to_string()))
    .collect();
    assert_eq!(got, want);
    let nc: Vec<(&str, &str)> = r["not_comparable"].as_array().unwrap().iter().map(|n| (n["reason"].as_str().unwrap(), n["id"].as_str().unwrap())).collect();
    assert_eq!(nc, [("merchant_not_covered", "pi_nc"), ("order_not_in_snapshot", "cr-5")]);
    assert_eq!(r["result"], "differences");
}

#[test]
fn the_binary_prints_the_report_and_exits_by_result() {
    use std::io::Write;
    use std::process::{Command, Stdio};
    let exe = env!("CARGO_BIN_EXE_reconcile");
    let run = |input: &[u8]| {
        let mut child = Command::new(exe).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped()).spawn().unwrap();
        child.stdin.take().unwrap().write_all(input).unwrap();
        let out = child.wait_with_output().unwrap();
        (out.status.code(), String::from_utf8(out.stdout).unwrap(), out.stderr.is_empty())
    };
    let s = agreeing();
    let (code, stdout, quiet) = run(&serde_json::to_vec(&s).unwrap());
    assert_eq!((code, quiet), (Some(0), true));
    assert_eq!(stdout, text(&s));
    let mut differs = s.clone();
    differs["provider"]["payments"][0]["captured_minor"] = json!(1);
    assert_eq!(run(&serde_json::to_vec(&differs).unwrap()).0, Some(1));
    let mut incomplete = s.clone();
    incomplete["commerce"] = Value::Null;
    assert_eq!(run(&serde_json::to_vec(&incomplete).unwrap()).0, Some(2));
    let (code, stdout, quiet) = run(b"{\"format\":1}");
    assert_eq!((code, stdout.as_str(), quiet), (Some(3), "", false));
}
