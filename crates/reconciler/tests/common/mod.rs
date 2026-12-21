#![allow(dead_code)]
use serde_json::{Value, json};

pub fn report(snapshot: &Value) -> Value {
    serde_json::from_str(&text(snapshot)).unwrap()
}

/// The exact report bytes the binary would print.
pub fn text(snapshot: &Value) -> String {
    let report = reconciler::run(serde_json::to_vec(snapshot).unwrap().as_slice()).expect("snapshot accepted");
    reconciler::to_json(&report)
}

pub fn refused(snapshot: &Value) -> String {
    reconciler::run(serde_json::to_vec(snapshot).unwrap().as_slice()).expect_err("snapshot refused").to_string()
}

pub fn snapshot(provider: Value, commerce: Value) -> Value {
    json!({ "format": "archway-reconciler-snapshot", "version": 1, "provider": provider, "commerce": commerce, "ledger": null })
}

pub fn provider(merchants: &[&str], payments: Vec<Value>, refunds: Vec<Value>) -> Value {
    json!({ "name": "stripe", "merchants": merchants, "payments": payments, "refunds": refunds })
}

pub fn commerce(merchants: &[&str], orders: Vec<Value>, transactions: Vec<Value>, refunds: Vec<Value>) -> Value {
    json!({ "merchants": merchants, "orders": orders, "payment_transactions": transactions, "refunds": refunds })
}

pub fn payment(id: &str, merchant: &str, currency: &str, captured: u64) -> Value {
    json!({ "id": id, "merchant": merchant, "currency": currency, "captured_minor": captured, "status": "succeeded", "source": "provider_export" })
}

pub fn provider_refund(id: &str, merchant: &str, payment_id: &str, currency: &str, amount: u64) -> Value {
    json!({ "id": id, "merchant": merchant, "payment_id": payment_id, "currency": currency, "amount_minor": amount, "status": "succeeded", "source": "provider_export" })
}

pub fn order(id: &str, merchant: &str, currency: &str, total: u64, payment_id: &str) -> Value {
    json!({ "id": id, "merchant": merchant, "number": 1001, "currency": currency, "total_minor": total, "captured_minor": total, "refunded_minor": 0, "payment_id": payment_id })
}

pub fn sale(id: &str, merchant: &str, order_id: &str, payment_id: &str, currency: &str, amount: u64) -> Value {
    json!({ "id": id, "merchant": merchant, "order_id": order_id, "kind": "sale", "status": "succeeded", "provider": "stripe",
            "amount_minor": amount, "currency": currency, "provider_object_id": payment_id, "payment_id": payment_id })
}

pub fn commerce_refund(id: &str, merchant: &str, order_id: &str, amount: u64, refund_id: &str, payment_id: &str) -> Value {
    json!({ "id": id, "merchant": merchant, "order_id": order_id, "amount_minor": amount, "status": "succeeded",
            "provider_refund_id": refund_id, "payment_id": payment_id, "tender": "stripe" })
}

pub fn codes(report: &Value) -> Vec<(String, String)> {
    report["differences"].as_array().unwrap().iter().map(|d| (d["code"].as_str().unwrap().to_owned(), d["key"].as_str().unwrap().to_owned())).collect()
}

/// Reverse every record list, a cheap reorder that must not change the report.
pub fn reversed(snapshot: &Value) -> Value {
    let mut s = snapshot.clone();
    for (set, lists) in [("provider", &["merchants", "payments", "refunds"][..]), ("commerce", &["merchants", "orders", "payment_transactions", "refunds"][..])] {
        for list in lists {
            if let Some(a) = s[set][*list].as_array_mut() {
                a.reverse();
            }
        }
    }
    s
}
