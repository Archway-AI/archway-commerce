//! Local, in-memory Stripe simulator. One short critical section commits each
//! mutation, its idempotent reply and its event batch. No I/O under the lock.
use axum::{
    Json, Router,
    body::Bytes,
    extract::State,
    http::{HeaderMap, Method, StatusCode, Uri},
    response::{IntoResponse, Response},
};
use serde_json::{Value, json};
use std::{
    collections::{HashMap, HashSet},
    env,
    sync::{
        Arc, Mutex,
        atomic::{AtomicU64, Ordering},
    },
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tokio::time::sleep;

mod checkout;
mod subscriptions;
mod tax;
#[cfg(test)]
mod tests;
mod webhook;
mod wire;

fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_secs()
}

fn id(prefix: &str) -> String {
    static NEXT: AtomicU64 = AtomicU64::new(0);
    format!(
        "{prefix}_fakestripe_{:016x}{:016x}",
        NEXT.fetch_add(1, Ordering::Relaxed),
        fastrand::u64(..)
    )
}

fn num(v: &Value) -> i64 {
    v.as_i64()
        .or_else(|| v.as_str()?.parse().ok())
        .unwrap_or_default()
}

fn list(rows: Vec<Value>) -> Value {
    json!({"object":"list","data":rows,"has_more":false})
}

#[derive(Debug, Clone)]
struct Error(StatusCode, Value);
fn invalid(msg: &str) -> Error {
    Error(
        StatusCode::BAD_REQUEST,
        json!({"error":{"type":"invalid_request_error","message":msg}}),
    )
}
fn missing() -> Error {
    Error(
        StatusCode::NOT_FOUND,
        json!({"error":{"type":"invalid_request_error","code":"resource_missing","message":"No such resource"}}),
    )
}

type Reply = Result<Value, Error>;
type Events = Vec<(&'static str, Value)>;

#[derive(Default)]
struct Store {
    objects: HashMap<String, Value>,
    tax_reversed: HashMap<String, i64>,
    billed_periods: HashSet<(String, u64)>,
    coupon_ids: HashMap<String, String>,
    replies: HashMap<(String, String), Reply>,
}
impl Store {
    fn get(&self, key: &str) -> Reply {
        self.objects.get(key).cloned().ok_or_else(missing)
    }
    fn save(&mut self, v: Value) -> Value {
        self.objects
            .insert(v["id"].as_str().unwrap().to_owned(), v.clone());
        v
    }
    fn dispatch(
        &mut self,
        method: &str,
        path: &str,
        key: Option<&str>,
        p: &Value,
    ) -> (Reply, Events) {
        let cache = key
            .filter(|_| matches!(method, "POST" | "DELETE"))
            .map(|k| (format!("{method} {path}"), k.to_owned()));
        if let Some(reply) = cache.as_ref().and_then(|k| self.replies.get(k)) {
            return (reply.clone(), vec![]);
        }
        let mut events = vec![];
        let parts: Vec<_> = path.strip_prefix("/v1/").unwrap_or("").split('/').collect();
        let result = route(self, method, &parts, p, &mut events);
        if let Some(k) = cache {
            self.replies.insert(k, result.clone());
        }
        (result, events)
    }
}

fn resource(prefix: &str, kind: &str, p: &Value) -> Value {
    let mut v = if p.is_object() { p.clone() } else { json!({}) };
    v["id"] = json!(id(prefix));
    v["object"] = json!(kind);
    v["created"] = json!(now());
    v["livemode"] = json!(false);
    if v["metadata"].is_null() {
        v["metadata"] = json!({});
    }
    v
}

fn payment_intent(db: &mut Store, p: &Value) -> Value {
    let mut pi = resource("pi", "payment_intent", p);
    pi.as_object_mut().unwrap().remove("payment_method_data");
    pi["client_secret"] = json!(format!("{}_secret_fakestripe", pi["id"].as_str().unwrap()));
    if p["confirm"] == true {
        pi["status"] = json!("succeeded");
        pi["amount_received"] = pi["amount"].clone();
        if pi["payment_method"].is_null() {
            pi["payment_method"] = db.save(resource(
                "pm",
                "payment_method",
                &json!({"type":"card","customer":p["customer"]}),
            ))["id"]
                .clone();
        }
        let mut ch = resource(
            "ch",
            "charge",
            &json!({"amount":pi["amount"],"currency":pi["currency"],"payment_intent":pi["id"],"metadata":pi["metadata"],"customer":pi["customer"],"payment_method":pi["payment_method"],"amount_refunded":0,"refunded":false,"status":"succeeded","captured":true,"paid":true}),
        );
        ch["amount_captured"] = pi["amount"].clone();
        pi["latest_charge"] = db.save(ch)["id"].clone();
    } else {
        pi["status"] = json!(if p["payment_method"].is_null() {
            "requires_payment_method"
        } else {
            "requires_confirmation"
        });
        pi["amount_received"] = json!(0);
    }
    db.save(pi)
}

fn refund(db: &mut Store, p: &Value, events: &mut Events) -> Reply {
    let charge = if let Some(pi) = p["payment_intent"].as_str() {
        db.get(pi)?["latest_charge"].clone()
    } else {
        p["charge"].clone()
    };
    let mut ch = db.get(charge.as_str().ok_or_else(missing)?)?;
    if ch["object"] != "charge" {
        return Err(missing());
    }
    let left = num(&ch["amount"]) - num(&ch["amount_refunded"]);
    let amount = p["amount"].as_i64().unwrap_or(left);
    if amount <= 0 || amount > left {
        return Err(invalid("Invalid refund amount"));
    }
    let mut re = resource("re", "refund", p);
    re["status"] = json!("succeeded");
    re["amount"] = json!(amount);
    re["payment_intent"] = ch["payment_intent"].clone();
    re["charge"] = charge;
    re["currency"] = ch["currency"].clone();
    ch["amount_refunded"] = json!(num(&ch["amount_refunded"]) + amount);
    ch["refunded"] = json!(amount == left);
    events.push(("charge.refunded", db.save(ch)));
    Ok(db.save(re))
}

fn route(db: &mut Store, method: &str, path: &[&str], p: &Value, events: &mut Events) -> Reply {
    match (method, path) {
        (_, ["tax", ..]) => tax::route(db, method, path, p),
        (
            _,
            ["fakestripe", "subscriptions", ..]
            | [
                "subscriptions" | "subscription_items" | "invoices" | "invoice_payments",
                ..,
            ],
        ) => subscriptions::route(db, method, path, p, events),
        (_, ["checkout" | "fakestripe", ..]) => checkout::route(db, method, path, p, events),
        ("POST", ["coupons"]) => {
            let coupon = resource("cpn", "coupon", p);
            if let Some(alias) = p["id"].as_str() {
                if db.coupon_ids.contains_key(alias) {
                    return Err(invalid("Coupon already exists"));
                }
                db.coupon_ids
                    .insert(alias.to_owned(), coupon["id"].as_str().unwrap().to_owned());
            }
            Ok(db.save(coupon))
        }
        ("DELETE", ["coupons", cid]) => {
            let cid = db
                .coupon_ids
                .remove(*cid)
                .unwrap_or_else(|| cid.to_string());
            if !cid.starts_with("cpn_fakestripe_") {
                return Err(missing());
            }
            db.objects.remove(&cid).ok_or_else(missing)?;
            db.coupon_ids.retain(|_, v| v != &cid);
            Ok(json!({"id":cid,"object":"coupon","deleted":true}))
        }
        ("POST", ["products"]) => Ok(db.save(resource("prod", "product", p))),
        ("POST", ["payment_intents"]) => Ok(payment_intent(db, p)),
        ("POST", ["payment_intents", pid, "cancel"]) => {
            let mut pi = db.get(pid)?;
            if pi["object"] != "payment_intent" {
                return Err(missing());
            }
            if pi["status"] == "succeeded" {
                return Err(invalid("Payment already succeeded"));
            }
            pi["status"] = json!("canceled");
            Ok(db.save(pi))
        }
        ("GET", ["payment_intents", "search"]) => {
            let query = p["query"].as_str().unwrap_or_default();
            let attempt = query
                .strip_prefix("metadata['attempt_id']:'")
                .and_then(|s| s.strip_suffix('\''))
                .ok_or_else(|| invalid("Unsupported query"))?;
            let mut result = list(
                db.objects
                    .values()
                    .filter(|v| {
                        v["object"] == "payment_intent" && v["metadata"]["attempt_id"] == attempt
                    })
                    .cloned()
                    .collect(),
            );
            result["object"] = json!("search_result");
            Ok(result)
        }
        (
            "GET",
            [
                kind @ ("customers" | "payment_methods" | "payment_intents"),
                key,
            ],
        ) => {
            let v = db.get(key)?;
            if v["object"] == kind.trim_end_matches('s') {
                Ok(v)
            } else {
                Err(missing())
            }
        }
        ("POST", ["refunds"]) => refund(db, p, events),
        ("GET", [kind @ ("refunds" | "charges" | "disputes")]) => Ok(list(
            db.objects
                .values()
                .filter(|v| v["object"] == kind.trim_end_matches('s') && matches_filter(v, p))
                .cloned()
                .collect(),
        )),
        _ => Err(missing()),
    }
}

fn matches_filter(v: &Value, p: &Value) -> bool {
    [
        "status",
        "customer",
        "payment_intent",
        "charge",
        "subscription",
    ]
    .into_iter()
    .all(|k| p[k].is_null() || p[k] == v[k])
        && num(&v["created"]) >= num(&p["created"]["gte"])
        && (p["created"]["lte"].is_null() || num(&v["created"]) <= num(&p["created"]["lte"]))
}

#[derive(Default)]
struct App {
    store: Mutex<Store>,
    webhook: Option<webhook::Sink>,
    timeout_ms: u64,
    latency: (u64, u64),
}

fn latency((p50, p95): (u64, u64)) -> Duration {
    if p50 == 0 {
        return Duration::ZERO;
    }
    // Box-Muller normal, with the 95th percentile 1.64485 standard deviations above the median.
    let z = (-2.0 * (1.0 - fastrand::f64()).ln()).sqrt()
        * (std::f64::consts::TAU * fastrand::f64()).cos();
    let sigma = (p95 as f64 / p50 as f64).ln() / 1.64485362695147;
    Duration::from_secs_f64(p50 as f64 * (sigma * z).exp() / 1000.0)
}

async fn serve(
    State(app): State<Arc<App>>,
    method: Method,
    uri: Uri,
    h: HeaderMap,
    body: Bytes,
) -> Response {
    if method == Method::GET && uri.path() == "/health" {
        return Json(json!({"ok":true,"simulator":"fakestripe"})).into_response();
    }
    let p = match wire::params(&h, uri.query(), &body) {
        Ok(p) => p,
        Err(Error(status, error)) => return (status, Json(error)).into_response(),
    };
    if app.latency.0 > 0 {
        sleep(latency(app.latency)).await;
    }
    let key = h.get("idempotency-key").and_then(|v| v.to_str().ok());
    let (reply, events) = app
        .store
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .dispatch(method.as_str(), uri.path(), key, &p);
    if let Some(sink) = &app.webhook
        && !events.is_empty()
    {
        let sink = sink.clone();
        tokio::spawn(async move {
            sink.deliver(events).await;
        });
    }
    // Commit before delaying the response. A retry after a lost response
    // observes the same paid session and cannot generate another charge.
    if checkout::timeout_card(&p) {
        sleep(Duration::from_millis(app.timeout_ms)).await;
    }
    match reply {
        Ok(v) => Json(v).into_response(),
        Err(Error(status, error)) => (status, Json(error)).into_response(),
    }
}

fn millis(name: &str, default: u64) -> u64 {
    env::var(name).map_or(default, |s| s.parse().expect("Expected milliseconds"))
}

#[tokio::main]
async fn main() {
    let latency = (
        millis("FAKE_STRIPE_LATENCY_P50_MS", 40),
        millis("FAKE_STRIPE_LATENCY_P95_MS", 120),
    );
    assert!(latency.1 >= latency.0, "p95 must be at least p50");
    let state = App {
        latency,
        timeout_ms: millis("FAKE_STRIPE_TIMEOUT_MS", 12000),
        webhook: webhook::Sink::configured(),
        ..Default::default()
    };
    let app = Router::new().fallback(serve).with_state(Arc::new(state));
    let addr = env::var("FAKE_STRIPE_ADDR").unwrap_or_else(|_| "127.0.0.1:4242".to_owned());
    let listener = tokio::net::TcpListener::bind(addr).await.unwrap();
    println!("http://{}", listener.local_addr().unwrap());
    axum::serve(listener, app).await.unwrap();
}
