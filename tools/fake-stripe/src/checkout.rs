use super::*;

fn lines(db: &mut Store, p: &Value) -> Result<Vec<Value>, Error> {
    let mut result = vec![];
    for input in p["line_items"]
        .as_array()
        .ok_or_else(|| invalid("Expected line items"))?
    {
        let data = &input["price_data"];
        let mut price = resource("price", "price", data);
        let product = if let Some(pid) = data["product"].as_str() {
            db.get(pid)?
        } else {
            db.save(resource("prod", "product", &data["product_data"]))
        };
        let qty = num(&input["quantity"]).max(1);
        let subtotal = num(&data["unit_amount"])
            .checked_mul(qty)
            .filter(|v| (0..=999_999_999_999).contains(v))
            .ok_or_else(|| invalid("Invalid amount"))?;
        let subtotal = if num(&p["subscription_data"]["trial_period_days"]) > 0
            && data["recurring"].is_object()
        {
            0
        } else {
            subtotal
        };
        price["product"] = product;
        result.push(json!({"object":"item","id":id("li"),"quantity":qty,"amount_subtotal":subtotal,
            "description":price["product"]["name"],"currency":data["currency"],"metadata":input["metadata"],"price":price}));
    }
    Ok(result)
}

fn create(db: &mut Store, p: &Value) -> Reply {
    let mut s = resource("cs", "checkout.session", p);
    let sid = s["id"].as_str().unwrap().to_owned();
    s["client_secret"] = json!(format!("{sid}_secret_fakestripe"));
    s["status"] = json!("open");
    s["payment_status"] = json!("unpaid");
    s["line_items"] = list(lines(db, p)?);
    if p["currency"].is_null() {
        s["currency"] = s["line_items"]["data"][0]["currency"].clone();
    }
    let mut options = vec![];
    for o in p["shipping_options"].as_array().into_iter().flatten() {
        let rate = resource("shr", "shipping_rate", &o["shipping_rate_data"]);
        options
            .push(json!({"shipping_rate":rate,"shipping_amount":rate["fixed_amount"]["amount"]}));
    }
    s["shipping_options"] = json!(options);
    s["customer_details"] = json!({"email":p["customer_email"]});
    let subtotal: i64 = s["line_items"]["data"]
        .as_array()
        .unwrap()
        .iter()
        .map(|v| num(&v["amount_subtotal"]))
        .sum();
    s["amount_subtotal"] = json!(subtotal);
    let mut discount = 0_i64;
    for entry in p["discounts"].as_array().into_iter().flatten() {
        let key = entry["coupon"].as_str().ok_or_else(missing)?;
        let c = db.get(db.coupon_ids.get(key).map_or(key, String::as_str))?;
        if c["object"] != "coupon" {
            return Err(missing());
        }
        let percent = num(&c["percent_off"]).clamp(0, 100);
        let proportional = (i128::from(subtotal) * i128::from(percent) / 100) as i64;
        discount = discount
            .checked_add(num(&c["amount_off"]).clamp(0, subtotal))
            .and_then(|v| v.checked_add(proportional))
            .ok_or_else(|| invalid("Discount overflow"))?;
    }
    s["total_details"] = json!({"amount_discount":discount.min(subtotal)});
    totals(&mut s, &Value::Null)?;
    Ok(db.save(s))
}

fn totals(s: &mut Value, option: &Value) -> Result<(), Error> {
    let bps = if s["automatic_tax"]["enabled"] == true {
        tax::rate(&s["shipping_details"]["address"])
    } else {
        0
    };
    let mut remaining = num(&s["total_details"]["amount_discount"]);
    let mut base = num(&s["amount_subtotal"]);
    let mut total = 0;
    let mut taxes = 0;
    for line in s["line_items"]["data"].as_array_mut().unwrap() {
        let subtotal = num(&line["amount_subtotal"]);
        // Allocate a coupon proportionally, carrying any remaining cents to later lines.
        let discount = if base == 0 {
            0
        } else {
            ((i128::from(remaining) * i128::from(subtotal) + i128::from(base / 2))
                / i128::from(base)) as i64
        };
        base -= subtotal;
        remaining -= discount;
        let net = subtotal - discount;
        let inclusive = line["price"]["tax_behavior"] == "inclusive";
        let tax = tax::amount(net, bps, inclusive);
        let gross = if inclusive { net } else { net + tax };
        line["amount_discount"] = json!(discount);
        line["amount_tax"] = json!(tax);
        line["amount_total"] = json!(gross);
        total += gross;
        taxes += tax;
    }
    let selected = option
        .as_str()
        .or_else(|| s["shipping_cost"]["shipping_rate"].as_str());
    let choices = s["shipping_options"].as_array().unwrap();
    let choice = if let Some(key) = selected {
        Some(
            choices
                .iter()
                .find(|o| o["shipping_rate"]["id"] == key)
                .ok_or_else(|| invalid("Unknown shipping option"))?,
        )
    } else {
        choices.first()
    };
    let mut shipping = 0;
    if let Some(o) = choice {
        shipping = num(&o["shipping_amount"]);
        if !(0..=999_999_999_999).contains(&shipping) {
            return Err(invalid("Invalid shipping amount"));
        }
        let inclusive = o["shipping_rate"]["tax_behavior"] == "inclusive";
        let tax = tax::amount(shipping, bps, inclusive);
        let gross = if inclusive { shipping } else { shipping + tax };
        s["shipping_cost"] = json!({"amount_subtotal":shipping,"amount_total":gross,"amount_tax":tax,"shipping_rate":o["shipping_rate"]["id"]});
        total += gross;
        taxes += tax;
    }
    s["total_details"]["amount_shipping"] = json!(shipping);
    s["total_details"]["amount_tax"] = json!(taxes);
    s["amount_total"] = json!(total);
    Ok(())
}

fn card(p: &Value) -> String {
    p["cardNumber"]
        .as_str()
        .unwrap_or_default()
        .replace([' ', '-'], "")
}
pub fn timeout_card(p: &Value) -> bool {
    let n = card(p);
    n.starts_with("4000") && n.ends_with("9995")
}

fn completion(session: &Value) -> (&'static str, Value) {
    // Stripe omits line items in events. Commerce retrieves them through the list endpoint.
    let mut completed = session.clone();
    completed.as_object_mut().unwrap().remove("line_items");
    ("checkout.session.completed", completed)
}

fn confirm(db: &mut Store, mut s: Value, p: &Value, events: &mut Events) -> Reply {
    let number = card(p);
    if number.starts_with("4000") && number.ends_with("0002") {
        return Err(Error(
            StatusCode::PAYMENT_REQUIRED,
            json!({"error":{"type":"card_error","code":"card_declined","decline_code":"generic_decline","message":"Your card was declined."}}),
        ));
    }
    if !number.starts_with("4242") && !timeout_card(p) {
        return Err(invalid("Unknown simulator card"));
    }
    let details = &s["customer_details"];
    if !s["metadata"].is_object() {
        return Err(invalid("Invalid session metadata"));
    }
    let mut customer = if s["customer"].is_null() {
        resource("cus", "customer", details)
    } else {
        let customer = db.get(
            s["customer"]
                .as_str()
                .ok_or_else(|| invalid("Invalid customer"))?,
        )?;
        if customer["object"] != "customer" {
            return Err(invalid("Invalid customer"));
        }
        customer
    };
    customer["shipping"] = s["shipping_details"].clone();
    let pm = resource(
        "pm",
        "payment_method",
        &json!({"customer":customer["id"],"type":"card","card":{"brand":"visa","last4":"4242","exp_month":12,"exp_year":2099},"billing_details":details}),
    );
    customer["invoice_settings"] = json!({"default_payment_method":pm["id"]});
    s["customer"] = customer["id"].clone();
    // Stage the new objects until subscription and invoice validation succeeds.
    let mut pending = Store::default();
    let pi = payment_intent(
        &mut pending,
        &json!({"confirm":true,"amount":s["amount_total"],"currency":s["currency"],"metadata":s["payment_intent_data"]["metadata"],"customer":s["customer"],"payment_method":pm["id"]}),
    );
    s["status"] = json!("complete");
    s["payment_status"] = json!("paid");
    if s["mode"] == "subscription" {
        let (sub, invoice) = subscriptions::checkout(&mut pending, &s, &pi)?;
        s["subscription"] = sub["id"].clone();
        s["invoice"] = invoice["id"].clone();
        events.push(completion(&s));
        events.push(("payment_method.attached", pm.clone()));
        events.push(("customer.subscription.created", sub));
        events.push(("invoice.paid", invoice));
    } else {
        s["payment_intent"] = pi["id"].clone();
        events.push(("payment_intent.succeeded", pi));
        events.push(completion(&s));
    }
    db.save(customer);
    db.save(pm);
    db.objects.extend(pending.objects);
    Ok(db.save(s))
}

fn expand(db: &Store, mut s: &mut Value, path: &str) {
    for field in path.split('.').take(4) {
        if !matches!(
            field,
            "customer"
                | "payment_intent"
                | "payment_method"
                | "latest_charge"
                | "invoice"
                | "subscription"
                | "latest_invoice"
                | "default_payment_method"
        ) {
            return;
        }
        if let Some(key) = s[field].as_str()
            && let Ok(object) = db.get(key)
        {
            s[field] = object;
        }
        if !s[field].is_object() {
            return;
        }
        s = &mut s[field];
    }
}

pub fn route(db: &mut Store, method: &str, path: &[&str], p: &Value, events: &mut Events) -> Reply {
    let session = |sid: &str| {
        let s = db.get(sid)?;
        if s["object"] == "checkout.session" {
            Ok(s)
        } else {
            Err(missing())
        }
    };
    match (method, path) {
        ("POST", ["checkout", "sessions"]) => create(db, p),
        ("GET", ["checkout", "sessions"]) => Ok(list(
            db.objects
                .values()
                .filter(|v| v["object"] == "checkout.session" && matches_filter(v, p))
                .cloned()
                .collect(),
        )),
        ("GET", ["checkout", "sessions", sid, "line_items"]) => {
            Ok(session(sid)?["line_items"].clone())
        }
        ("GET", ["checkout", "sessions", sid]) => {
            let mut s = session(sid)?;
            for name in p["expand"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
            {
                expand(db, &mut s, name);
            }
            Ok(s)
        }
        ("POST", ["checkout", "sessions", sid, "expire"]) => {
            let mut s = session(sid)?;
            if s["status"] != "open" {
                return Err(invalid("Session is not open"));
            }
            s["status"] = json!("expired");
            Ok(db.save(s))
        }
        (
            "POST",
            [
                "fakestripe",
                "sessions",
                sid,
                action @ ("confirm" | "update"),
            ],
        ) => {
            let mut s = session(sid)?;
            if s["status"] == "complete" {
                return Ok(s);
            }
            if s["status"] != "open" {
                return Err(invalid("Session is not open"));
            }
            for key in ["email", "phone"] {
                if p[key].is_string() {
                    s["customer_details"][key] = p[key].clone();
                }
            }
            if p["shipping"].is_object() {
                s["shipping_details"] = p["shipping"].clone();
                s["collected_information"] = json!({"shipping_details":p["shipping"]});
                s["customer_details"]["name"] = p["shipping"]["name"].clone();
                s["customer_details"]["address"] = p["shipping"]["address"].clone();
            }
            totals(&mut s, &p["shippingOptionId"])?;
            if *action == "update" || p["cardNumber"].is_null() {
                Ok(db.save(s))
            } else {
                confirm(db, s, p, events)
            }
        }
        _ => Err(missing()),
    }
}
