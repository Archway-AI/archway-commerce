use super::*;

pub fn rate(address: &Value) -> i64 {
    let code = |field: &str| {
        address[field]
            .as_str()
            .unwrap_or_default()
            .to_ascii_uppercase()
    };
    match (code("country").as_str(), code("state").as_str()) {
        ("US", "TX") => 825,
        ("US", "CO") => 490,
        ("CA", "ON") => 1300,
        ("GB", _) => 2000,
        _ => 0,
    }
}

// Round half up in minor units. Widen the intermediate product for flat reversals.
fn fraction(value: i64, numerator: i64, denominator: i64) -> i64 {
    ((i128::from(value) * i128::from(numerator) + i128::from(denominator / 2))
        / i128::from(denominator)) as i64
}

pub fn amount(minor: i64, basis_points: i64, inclusive: bool) -> i64 {
    fraction(
        minor,
        basis_points,
        if inclusive {
            10000 + basis_points
        } else {
            10000
        },
    )
}

fn inclusive(line: &Value) -> bool {
    line["tax_behavior"] == "inclusive"
}

fn gross(line: &Value) -> i64 {
    num(&line["amount"])
        + if inclusive(line) {
            0
        } else {
            num(&line["amount_tax"])
        }
}

fn total(mut record: Value, lines: Vec<Value>, shipping: Value) -> Value {
    let mut exclusive = 0;
    let mut included = 0;
    let mut sum = 0;
    for line in lines.iter().chain([&shipping]) {
        sum += gross(line);
        if inclusive(line) {
            included += num(&line["amount_tax"]);
        } else {
            exclusive += num(&line["amount_tax"]);
        }
    }
    record["line_items"] = list(lines);
    record["shipping_cost"] = shipping;
    record["amount_total"] = json!(sum);
    record["tax_amount_exclusive"] = json!(exclusive);
    record["tax_amount_inclusive"] = json!(included);
    record
}

fn calculate(params: &Value) -> Result<Value, Error> {
    let bps = rate(&params["customer_details"]["address"]);
    let quote = |line: &Value| {
        let minor = num(&line["amount"]);
        if !(0..=999_999_999_999).contains(&minor) {
            return Err(invalid("Invalid tax line amount"));
        }
        Ok(json!({
            "amount": minor, "amount_tax": amount(minor, bps, inclusive(line)),
            "tax_behavior": if inclusive(line) { "inclusive" } else { "exclusive" },
            "tax_code": line["tax_code"].as_str().unwrap_or("txcd_99999999"),
        }))
    };
    let mut lines = Vec::new();
    for line in params["line_items"]
        .as_array()
        .ok_or_else(|| invalid("Missing tax lines"))?
    {
        let mut item = quote(line)?;
        item["id"] = json!(id("taxcalc_li"));
        item["object"] = json!("tax.calculation_line_item");
        item["reference"] = line["reference"].clone();
        item["quantity"] = json!(num(&line["quantity"]).max(1));
        lines.push(item);
    }
    let shipping = if params["shipping_cost"].is_null() {
        Value::Null
    } else {
        quote(&params["shipping_cost"])?
    };
    let calculation = json!({
        "object":"tax.calculation", "id": id("taxcalc"), "currency": params["currency"],
        "customer_details":params["customer_details"],"ship_from_details":params["ship_from_details"],
        "tax_date":params["tax_date"].as_u64().unwrap_or_else(now),"expires_at": now()+86400,
        "livemode":false
    });
    Ok(total(calculation, lines, shipping))
}

fn sale(mut calculation: Value, reference: &Value) -> Result<Value, Error> {
    if calculation["object"] != "tax.calculation" {
        return Err(missing());
    }
    calculation["object"] = json!("tax.transaction");
    calculation["id"] = json!(id("taxtxn"));
    calculation["type"] = json!("transaction");
    calculation["reference"] = reference.clone();
    calculation["created"] = json!(now());
    for line in calculation["line_items"]["data"].as_array_mut().unwrap() {
        line["id"] = json!(id("taxtxn_li"));
        line["object"] = json!("tax.transaction_line_item");
    }
    Ok(calculation)
}

fn reversal(mut sale: Value, params: &Value) -> Result<Value, Error> {
    if sale["type"] != "transaction" || sale["object"] != "tax.transaction" {
        return Err(missing());
    }
    let originals = sale["line_items"]["data"].as_array().unwrap();
    let mut lines = Vec::new();
    let mut shipping = Value::Null;
    if let Some(requested) = params["line_items"].as_array() {
        for input in requested {
            let original = originals
                .iter()
                .find(|l| l["id"] == input["original_line_item"])
                .ok_or_else(missing)?;
            let mut item = original.clone();
            for key in ["amount", "amount_tax"] {
                let value = num(&input[key]);
                if !(-num(&original[key])..=0).contains(&value) {
                    return Err(invalid("Reversal exceeds original line"));
                }
                item[key] = json!(value);
            }
            item["reference"] = input["reference"].clone();
            lines.push(item);
        }
    } else {
        let available = num(&sale["amount_total"]);
        let refund = if params["mode"] == "full" {
            available
        } else {
            num(&params["flat_amount"]).saturating_neg()
        };
        if !(1..=available).contains(&refund) {
            return Err(invalid("Invalid flat reversal amount"));
        }
        // Allocate from cumulative weights so the rounded amounts always sum to the requested refund.
        let mut running = 0;
        let mut allocated = 0;
        let mut prorate = |line: &Value| {
            let mut item = line.clone();
            let original = gross(line);
            running += original;
            let next = fraction(running, refund, available);
            let part = next - allocated;
            allocated = next;
            let tax = fraction(num(&line["amount_tax"]), part, original.max(1));
            item["amount"] = json!(if inclusive(line) { -part } else { tax - part });
            item["amount_tax"] = json!(-tax);
            item
        };
        lines.extend(originals.iter().map(&mut prorate));
        if !sale["shipping_cost"].is_null() {
            shipping = prorate(&sale["shipping_cost"]);
        }
    }
    for line in &mut lines {
        line["reversal"] = json!({"original_line_item":line["id"]});
        line["id"] = json!(id("taxtxn_li"));
    }
    sale["reversal"] = json!({"original_transaction":sale["id"]});
    sale["id"] = json!(id("taxtxn"));
    sale["created"] = json!(now());
    sale["type"] = json!("reversal");
    sale["reference"] = params["reference"].clone();
    Ok(total(sale, lines, shipping))
}

pub fn route(db: &mut Store, method: &str, path: &[&str], p: &Value) -> Result<Value, Error> {
    let record = match (method, path) {
        ("POST", ["tax", "calculations"]) => calculate(p)?,
        ("POST", ["tax", "transactions", "create_from_calculation"]) => sale(
            db.get(p["calculation"].as_str().unwrap_or_default())?,
            &p["reference"],
        )?,
        ("POST", ["tax", "transactions", "create_reversal"]) => {
            let key = p["original_transaction"].as_str().ok_or_else(missing)?;
            let original = db.get(key)?;
            let limit = num(&original["amount_total"]);
            let record = reversal(original, p)?;
            let reversed = db.tax_reversed.entry(key.to_owned()).or_default();
            *reversed = reversed
                .checked_sub(num(&record["amount_total"]))
                .filter(|&total| total <= limit)
                .ok_or_else(|| invalid("Reversals exceed original transaction"))?;
            record
        }
        ("GET", ["tax", "transactions", key]) if key.starts_with("taxtxn_") => return db.get(key),
        ("GET", ["tax", kind, key, "line_items"]) => {
            let record = db.get(key)?;
            if !matches!(
                (*kind, record["object"].as_str()),
                ("calculations", Some("tax.calculation"))
                    | ("transactions", Some("tax.transaction"))
            ) {
                return Err(missing());
            }
            return Ok(record["line_items"].clone());
        }
        _ => return Err(missing()),
    };
    Ok(db.save(record))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn jurisdiction_and_rounding() {
        for (country, state, tax) in [
            ("US", "TX", 825),
            ("US", "CO", 490),
            ("CA", "ON", 1300),
            ("GB", "", 2000),
            ("US", "OR", 0),
        ] {
            let bps = rate(&json!({"country":country,"state":state}));
            assert_eq!(amount(10000, bps, false), tax);
            assert_eq!(amount(10000 + tax, bps, true), tax);
        }
        assert_eq!(amount(200, 825, false), 17);
    }

    #[test]
    fn partial_reversals_share_a_limit_per_sale() {
        let mut db = Store::default();
        let quote = calculate(&json!({"line_items":[{"amount":100}]})).unwrap();
        let first = db.save(sale(quote.clone(), &json!("first")).unwrap());
        let second = db.save(sale(quote, &json!("second")).unwrap());
        let mut reverse = |tx: &Value, amount: i64, key: &str| {
            db.dispatch(
                "POST",
                "/v1/tax/transactions/create_reversal",
                Some(key),
                &json!({"original_transaction":tx["id"],"flat_amount":amount}),
            )
            .0
        };
        let partial = reverse(&first, -60, "partial").unwrap();
        assert_eq!(reverse(&first, -60, "partial").unwrap(), partial);
        assert_eq!(reverse(&first, -41, "over").unwrap_err().0, 400);
        assert!(reverse(&first, -40, "rest").is_ok());
        assert!(reverse(&first, -1, "extra").is_err());
        assert!(reverse(&second, -100, "other").is_ok());
    }

    #[test]
    fn sales_and_reversals_reconcile() {
        let quote = calculate(&json!({
            "currency":"usd","customer_details":{"address":{"country":"US","state":"TX"}},
            "line_items":[{"amount":10000,"reference":"a"},{"amount":10825,"reference":"b","tax_behavior":"inclusive"}],
            "shipping_cost":{"amount":1000}
        })).unwrap();
        assert_eq!(quote["amount_total"], 22733);
        assert_eq!(quote["tax_amount_exclusive"], 908);
        assert_eq!(quote["tax_amount_inclusive"], 825);
        let tx = sale(quote, &json!("sale")).unwrap();
        let full = reversal(tx.clone(), &json!({"mode":"full"})).unwrap();
        assert_eq!(full["amount_total"], -22733);
        assert_eq!(full["shipping_cost"]["amount_tax"], -83);
        assert_eq!(full["reversal"]["original_transaction"], tx["id"]);
        for flat in [-1, -99, -10237] {
            let partial = reversal(tx.clone(), &json!({"flat_amount":flat})).unwrap();
            assert_eq!(partial["amount_total"], flat);
        }
        let line = &tx["line_items"]["data"][0];
        let partial = reversal(
            tx.clone(),
            &json!({"line_items":[{
                "original_line_item":line["id"],"amount":-200,"amount_tax":-17,"reference":"a"
            }]}),
        )
        .unwrap();
        assert_eq!(partial["amount_total"], -217);
        assert_eq!(partial["line_items"]["data"][0]["reference"], "a");
        assert!(reversal(tx, &json!({"flat_amount":-22734})).is_err());
    }
}
