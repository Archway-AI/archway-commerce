use super::*;

fn subscription(db: &Store, key: &str) -> Result<Value, Error> {
    let record = db.get(key)?;
    if record["object"] != "subscription" {
        return Err(missing());
    }
    Ok(record)
}

fn invoice(db: &Store, key: &str) -> Result<Value, Error> {
    let record = db.get(key)?;
    if record["object"] != "invoice" {
        return Err(missing());
    }
    Ok(record)
}

// For a load run, represent months/years as fixed periods. A supplied trial always
// takes precedence and is preserved exactly, as required for scheduled starts.
fn period_end(start: u64, recurring: &Value, params: &Value) -> Result<u64, Error> {
    if let Some(end) = params["trial_end"].as_u64() {
        return Ok(end);
    }
    let days = match recurring["interval"].as_str() {
        Some("day") => 1,
        Some("week") => 7,
        Some("year") => 365,
        _ => 30,
    };
    let count = recurring["interval_count"]
        .as_u64()
        .unwrap_or(1)
        .clamp(1, 365);
    start
        .checked_add(
            86400
                * params["trial_period_days"]
                    .as_u64()
                    .unwrap_or(days * count)
                    .min(3650),
        )
        .ok_or_else(|| invalid("Period end overflow"))
}

fn price_of(db: &Store, input: &Value) -> Result<Value, Error> {
    let mut price = if input["price_data"].is_object() {
        input["price_data"].clone()
    } else {
        input["price"].clone()
    };
    if !price.is_object() {
        return Err(invalid("Missing price data"));
    }
    if let Some(product) = price["product"].as_str()
        && let Some(record) = db.objects.get(product)
        && record["object"] == "product"
    {
        price["product"] = record.clone();
    }
    if price["id"].is_null() {
        price["id"] = json!(id("price"));
    }
    price["object"] = json!("price");
    price["unit_amount"] = json!(num(&price["unit_amount"]));
    Ok(price)
}

fn item(db: &Store, input: &Value, sub: &Value) -> Result<Value, Error> {
    Ok(json!({
        "object":"subscription_item", "id":id("si"),"subscription":sub["id"],
        "price":price_of(db,input)?, "quantity":num(&input["quantity"]).max(1),
        "current_period_start":sub["current_period_start"],"current_period_end":sub["current_period_end"],
        "metadata":input["metadata"]
    }))
}

fn pay(db: &mut Store, mut bill: Value, existing: Option<&Value>) -> Value {
    bill["status"] = json!("paid");
    bill["amount_paid"] = bill["amount_due"].clone();
    bill["amount_remaining"] = json!(0);
    if num(&bill["amount_paid"]) > 0 {
        let intent = match existing {
            Some(pi) => pi["id"].clone(),
            None => payment_intent(db,&json!({
                "amount":bill["amount_paid"], "customer":bill["customer"], "currency":bill["currency"],
                "payment_method":bill["default_payment_method"], "confirm":true
            }))["id"].clone(),
        };
        // Current Stripe invoices expose their intent through invoice_payments.
        let payment = json!({
            "id":id("inpay"),"object":"invoice_payment","invoice":bill["id"],
            "currency":bill["currency"],"status":"paid","amount_paid":bill["amount_paid"],
            "payment":{"type":"payment_intent","payment_intent":intent}
        });
        bill["payments"] = list(vec![payment]);
    }
    db.save(bill)
}

fn pay_invoice(db: &mut Store, bill: Value, events: &mut Events) -> Reply {
    match bill["status"].as_str() {
        Some("paid") => Ok(bill),
        Some("open") => {
            let paid = pay(db, bill, None);
            events.push(("invoice.paid", paid.clone()));
            Ok(paid)
        }
        _ => Err(invalid("Invoice is not payable")),
    }
}

fn create(
    db: &mut Store,
    p: &Value,
    checkout: Option<(&Value, &Value)>,
) -> Result<(Value, Value), Error> {
    let inputs = p["items"]
        .as_array()
        .filter(|a| !a.is_empty())
        .ok_or_else(|| invalid("Missing subscription items"))?;
    let start = now();
    if !p["metadata"].is_null() && !p["metadata"].is_object() {
        return Err(invalid("Invalid subscription metadata"));
    }
    let first = inputs
        .iter()
        .find(|i| i["price"]["recurring"].is_object())
        .unwrap_or(&inputs[0]);
    let first = price_of(db, first)?;
    let end = period_end(start, &first["recurring"], p)?;
    let trial = end > start && (!p["trial_end"].is_null() || !p["trial_period_days"].is_null());
    let mut sub = json!({
        "object":"subscription", "id":id("sub"),"customer":p["customer"],"metadata":p["metadata"],
        "default_payment_method":p["default_payment_method"],"currency":first["currency"],
        "created":start, "current_period_start":start,"current_period_end":end,
        "status":if trial {"trialing"}else{"active"}, "cancel_at_period_end":false, "pause_collection":null,
        "latest_invoice":id("in"),"discounts":p["discounts"],"automatic_tax":p["automatic_tax"],
        "livemode":false
    });
    if sub["metadata"].is_null() {
        sub["metadata"] = json!({});
    }
    if trial {
        sub["trial_end"] = json!(end);
        sub["trial_start"] = json!(start);
    }
    let mut items = inputs
        .iter()
        .map(|input| item(db, input, &sub))
        .collect::<Result<Vec<_>, _>>()?;
    let mut bill = build_invoice(
        &sub,
        &items,
        "subscription_create",
        checkout.map(|(session, _)| session),
    )?;
    if checkout.is_some() {
        items.retain(|entry| entry["price"]["recurring"].is_object());
    }
    sub["items"] = list(items);
    if checkout.is_none()
        && p["collection_method"] == "send_invoice"
        && num(&bill["amount_due"]) > 0
    {
        bill = db.save(bill);
    } else {
        bill = pay(db, bill, checkout.map(|(_, pi)| pi));
    }
    Ok((db.save(sub), bill))
}

fn build_invoice(sub: &Value, items: &[Value], reason: &str, checkout: Option<&Value>) -> Reply {
    let start = &sub["current_period_start"];
    let end = &sub["current_period_end"];
    let trial = sub["status"] == "trialing";
    let mut lines = Vec::new();
    let mut total = 0_i64;
    for (index, entry) in items.iter().enumerate() {
        let price = &entry["price"];
        let amount = num(&price["unit_amount"])
            .checked_mul(num(&entry["quantity"]))
            .filter(|&value| value >= 0)
            .ok_or_else(|| invalid("Invalid subscription amount"))?;
        total = total
            .checked_add(amount)
            .ok_or_else(|| invalid("Invalid invoice amount"))?;
        let tax = checkout.map_or(0, |session| {
            num(&session["line_items"]["data"][index]["amount_tax"])
        });
        lines.push(json!({
            "object":"line_item", "id":id("il"),"invoice":sub["latest_invoice"],
            "amount":if trial && price["recurring"].is_object() {0}else{amount},"quantity":entry["quantity"],"currency":price["currency"],
            "description":price["product"]["name"],"period":{"start":start,"end":end},
            "taxes":[{"amount":tax,"tax_behavior":"exclusive"}],
            "parent":{"type":"subscription_item_details","subscription_item_details":{"subscription":sub["id"],"subscription_item":entry["id"]}}
        }));
    }
    let mut tax = 0;
    if let Some(session) = checkout {
        total = num(&session["amount_total"]);
        tax = num(&session["total_details"]["amount_tax"]);
    } else if trial {
        total = 0;
    }
    let mut bill = json!({
        "id":sub["latest_invoice"], "object":"invoice", "created":start, "billing_reason":reason,
        "currency":sub["currency"], "total":total,"amount_due":total,"amount_paid":0,"amount_remaining":total,
        "total_taxes":[{"amount":tax}],"customer":sub["customer"],"default_payment_method":sub["default_payment_method"],
        "parent":{"type":"subscription_details","subscription_details":{"subscription":sub["id"],"metadata":sub["metadata"]}},
        "status":"open", "lines":list(lines), "payments":list(vec![]),"livemode":false
    });
    if let Some(session) = checkout {
        bill["shipping_cost"] = session["shipping_cost"].clone();
    }
    Ok(bill)
}

fn bill_due(db: &mut Store, key: &str, p: &Value, events: &mut Events) -> Reply {
    let mut sub = subscription(db, key).map_err(|_| invalid("Unknown subscription"))?;
    if sub["status"] == "canceled" {
        return Err(invalid("Subscription is canceled"));
    }
    let at = match p.get("now") {
        Some(t) => t.as_u64().ok_or_else(|| invalid("Expected Unix seconds"))?,
        None => now(),
    };
    let start = sub["current_period_end"]
        .as_u64()
        .ok_or_else(|| invalid("Missing period end"))?;
    if at < start {
        return Err(invalid("Subscription is not due"));
    }
    let period = (key.to_owned(), start);
    if db.billed_periods.contains(&period) {
        return Err(invalid("Period already billed"));
    }

    // Evaluate a scheduled skip at the boundary, even when catching up a late cycle.
    if sub["pause_collection"]["resumes_at"]
        .as_u64()
        .is_some_and(|resume| resume <= start)
    {
        sub["pause_collection"] = Value::Null;
    }
    let items = sub["items"]["data"]
        .as_array_mut()
        .filter(|v| !v.is_empty())
        .ok_or_else(|| invalid("Missing subscription items"))?;
    let end = period_end(start, &items[0]["price"]["recurring"], &Value::Null)?;
    for item in items {
        item["current_period_start"] = json!(start);
        item["current_period_end"] = json!(end);
    }
    sub["status"] = json!("active");
    sub["trial_end"] = Value::Null;
    sub["current_period_start"] = json!(start);
    sub["current_period_end"] = json!(end);
    sub["latest_invoice"] = json!(id("in"));
    let mut bill = build_invoice(
        &sub,
        sub["items"]["data"].as_array().unwrap(),
        "subscription_cycle",
        None,
    )?;
    if sub["pause_collection"]["behavior"] == "void" {
        bill["status"] = json!("void");
        bill["amount_remaining"] = json!(0);
        bill = db.save(bill);
    } else {
        bill = pay_invoice(db, bill, events)?;
    }
    db.billed_periods.insert(period);
    events.push(("customer.subscription.updated", db.save(sub)));
    Ok(bill)
}

pub fn checkout(db: &mut Store, session: &Value, pi: &Value) -> Result<(Value, Value), Error> {
    let mut params = session["subscription_data"].clone();
    if params.is_null() {
        params = json!({});
    } else if !params.is_object() {
        return Err(invalid("Invalid subscription data"));
    }
    if params["metadata"].is_null() {
        params["metadata"] = session["metadata"].clone();
    }
    params["customer"] = session["customer"].clone();
    params["items"] = session["line_items"]["data"].clone();
    params["default_payment_method"] = pi["payment_method"].clone();
    params["discounts"] = session["discounts"].clone();
    params["automatic_tax"] = session["automatic_tax"].clone();
    create(db, &params, Some((session, pi)))
}

fn update(db: &mut Store, mut sub: Value, p: &Value) -> Result<Value, Error> {
    if sub["status"] == "canceled" {
        return Err(invalid("Subscription is canceled"));
    }
    for field in [
        "cancel_at_period_end",
        "pause_collection",
        "discounts",
        "default_payment_method",
        "automatic_tax",
    ] {
        if let Some(value) = p.get(field) {
            sub[field] = if value == "" {
                Value::Null
            } else {
                value.clone()
            };
        }
    }
    if let Some(metadata) = p["metadata"].as_object() {
        for (key, value) in metadata {
            sub["metadata"][key] = value.clone();
        }
    }
    if let Some(end) = p["trial_end"].as_u64() {
        sub["trial_end"] = json!(end);
        sub["current_period_end"] = json!(end);
        sub["status"] = json!("trialing");
        for entry in sub["items"]["data"].as_array_mut().unwrap() {
            entry["current_period_end"] = json!(end);
        }
    }
    if let Some(changes) = p["items"].as_array() {
        let mut entries = std::mem::take(sub["items"]["data"].as_array_mut().unwrap());
        for change in changes {
            if change["id"].is_null() {
                entries.push(item(db, change, &sub)?);
                continue;
            }
            let index = entries
                .iter()
                .position(|e| e["id"] == change["id"])
                .ok_or_else(missing)?;
            if change["deleted"] == true {
                entries.remove(index);
                continue;
            }
            let entry = &mut entries[index];
            if !change["quantity"].is_null() {
                entry["quantity"] = json!(num(&change["quantity"]));
            }
            if change["price_data"].is_object() {
                entry["price"] = price_of(db, change)?;
            }
        }
        sub["items"] = list(entries);
    }
    Ok(db.save(sub))
}

pub fn route(db: &mut Store, method: &str, path: &[&str], p: &Value, events: &mut Events) -> Reply {
    match (method, path) {
        ("POST", ["fakestripe", "subscriptions", key, "bill-due"]) => bill_due(db, key, p, events),
        ("POST", ["subscriptions"]) => Ok(create(db, p, None)?.0),
        ("GET", ["subscriptions", key]) => subscription(db, key),
        ("POST", ["subscriptions", key]) => {
            let sub = update(db, subscription(db, key)?, p)?;
            events.push(("customer.subscription.updated", sub.clone()));
            Ok(sub)
        }
        ("DELETE", ["subscriptions", key]) => {
            let mut sub = subscription(db, key)?;
            if sub["status"] == "canceled" {
                return Err(invalid("Subscription is already canceled"));
            }
            sub["status"] = json!("canceled");
            sub["canceled_at"] = json!(now());
            events.push(("customer.subscription.deleted", sub.clone()));
            Ok(db.save(sub))
        }
        ("GET", ["subscription_items"]) => {
            Ok(subscription(db, p["subscription"].as_str().unwrap_or_default())?["items"].clone())
        }
        ("GET", ["invoices", key]) => invoice(db, key),
        ("POST", ["invoices", key, "pay"]) => pay_invoice(db, invoice(db, key)?, events),
        ("GET", ["invoices", key, "lines"]) => Ok(invoice(db, key)?["lines"].clone()),
        ("GET", ["invoice_payments"]) => {
            let bill = invoice(db, p["invoice"].as_str().unwrap_or_default())?;
            if p["status"].is_null() || p["status"] == "paid" {
                Ok(bill["payments"].clone())
            } else {
                Ok(list(vec![]))
            }
        }
        _ => Err(missing()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn route(db: &mut Store, method: &str, path: &[&str], p: &Value) -> Reply {
        super::route(db, method, path, p, &mut vec![])
    }

    fn params() -> Value {
        json!({"customer":"cus_fakestripe_example","items":[{
            "quantity":2,"price_data":{"currency":"usd","product":"prod_fakestripe_example",
            "unit_amount":125,"recurring":{"interval":"week","interval_count":2}}
        }],"collection_method":"send_invoice"})
    }

    #[test]
    fn pay_invoice_once_and_retrieve_intent() {
        let db = &mut Store::default();
        let sub = route(db, "POST", &["subscriptions"], &params()).unwrap();
        assert_eq!(
            num(&sub["current_period_end"]) - num(&sub["created"]),
            14 * 86400
        );
        let key = sub["latest_invoice"].as_str().unwrap();
        let read = route(db, "GET", &["invoices", key], &Value::Null).unwrap();
        assert_eq!(read["status"], "open");
        assert_eq!(read["amount_due"], 250);
        assert_eq!(
            read["parent"]["subscription_details"]["subscription"],
            sub["id"]
        );
        let lines = route(db, "GET", &["invoices", key, "lines"], &Value::Null).unwrap();
        assert_eq!(lines["data"][0]["amount"], 250);
        let mut events = vec![];
        for _ in 0..2 {
            let paid = super::route(
                db,
                "POST",
                &["invoices", key, "pay"],
                &Value::Null,
                &mut events,
            )
            .unwrap();
            assert_eq!(events, vec![("invoice.paid", paid.clone())]);
            assert_eq!(paid["amount_paid"], 250);
            assert_eq!(paid["status"], "paid");
        }
        let payments = route(
            db,
            "GET",
            &["invoice_payments"],
            &json!({"invoice":key,"status":"paid"}),
        )
        .unwrap();
        let intent = payments["data"][0]["payment"]["payment_intent"]
            .as_str()
            .unwrap();
        assert_eq!(db.get(intent).unwrap()["amount_received"], 250);
        assert_eq!(
            db.objects
                .values()
                .filter(|v| v["object"] == "payment_intent")
                .count(),
            1
        );
    }

    #[test]
    fn trial_and_subscription_mutations() {
        let db = &mut Store::default();
        let mut p = params();
        p["trial_end"] = json!(now() + 86400);
        let sub = route(db, "POST", &["subscriptions"], &p).unwrap();
        let key = sub["id"].as_str().unwrap();
        assert_eq!(sub["current_period_end"], p["trial_end"]);
        assert_eq!(sub["status"], "trialing");
        let si = &sub["items"]["data"][0]["id"];
        let changes =
            json!({"items":[{"id":si,"quantity":4}],"pause_collection":{"behavior":"void"}});
        let updated = route(db, "POST", &["subscriptions", key], &changes).unwrap();
        assert_eq!(updated["pause_collection"]["behavior"], "void");
        let items = route(
            db,
            "GET",
            &["subscription_items"],
            &json!({"subscription":key}),
        )
        .unwrap();
        assert_eq!(items["data"][0]["quantity"], 4);
        assert_eq!(items["data"][0]["id"], *si);
        route(db, "DELETE", &["subscriptions", key], &Value::Null).unwrap();
        let read = route(db, "GET", &["subscriptions", key], &Value::Null).unwrap();
        assert_eq!(read["status"], "canceled");
        assert!(route(db, "POST", &["subscriptions", key], &changes).is_err());
    }
}
