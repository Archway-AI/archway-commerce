use super::*;

// Stripe encodes lists with [0], [1] and repeated [] fields. Keep metadata
// opaque even when a merchant's key happens to be "amount" or "enabled".
fn insert(v: &mut Value, parts: &[&str], value: Value, metadata: bool) -> Result<(), Error> {
    let Some((k, rest)) = parts.split_first() else {
        *v = value;
        return Ok(());
    };
    let malformed = || invalid("Malformed form field");
    if !metadata && (k.is_empty() || k.parse::<usize>().is_ok()) {
        if v.is_null() {
            *v = json!([]);
        }
        let arr = v.as_array_mut().ok_or_else(malformed)?;
        let index = k.parse().unwrap_or(arr.len());
        // Dense arrays only. Sparse attacker-selected indices could allocate
        // far more memory than the incoming body.
        if index > arr.len() {
            return Err(malformed());
        }
        if index == arr.len() {
            arr.push(Value::Null);
        }
        insert(&mut arr[index], rest, value, false)
    } else {
        if !v.is_object() && !v.is_null() {
            return Err(malformed());
        }
        insert(&mut v[*k], rest, value, metadata || *k == "metadata")
    }
}

fn form(p: &mut Value, data: &[u8]) -> Result<(), Error> {
    for (k, v) in form_urlencoded::parse(data) {
        let parts: Vec<_> = k.split('[').map(|s| s.trim_end_matches(']')).collect();
        if parts.len() > 16 {
            return Err(invalid("Form too deeply nested"));
        }
        let field = parts.last().copied().unwrap();
        let raw = || json!(v);
        let value = if parts.contains(&"metadata") {
            raw()
        } else {
            match field {
                "amount"
                | "amount_off"
                | "percent_off"
                | "amount_tax"
                | "flat_amount"
                | "quantity"
                | "unit_amount"
                | "interval_count"
                | "expires_at"
                | "tax_date"
                | "trial_period_days"
                | "trial_end"
                | "resumes_at"
                | "gte"
                | "lte"
                | "limit"
                | "billing_cycle_anchor"
                | "max_redemptions" => v.parse::<i64>().map_or_else(|_| raw(), |n| json!(n)),
                "enabled"
                | "confirm"
                | "cancel_at_period_end"
                | "deleted"
                | "off_session"
                | "allow_redirects"
                | "inclusive" => v.parse::<bool>().map_or_else(|_| raw(), |b| json!(b)),
                _ => raw(),
            }
        };
        insert(p, &parts, value, false)?;
    }
    Ok(())
}

pub fn params(h: &HeaderMap, query: Option<&str>, body: &[u8]) -> Reply {
    let mut p = json!({});
    if h.get("content-type")
        .is_some_and(|v| v.as_bytes().starts_with(b"application/json"))
    {
        p = serde_json::from_slice(body).map_err(|_| invalid("Invalid JSON"))?;
        if !p.is_object() {
            return Err(invalid("Expected object"));
        }
    } else {
        form(&mut p, body)?;
    }
    if let Some(q) = query {
        form(&mut p, q.as_bytes())?;
    }
    Ok(p)
}
