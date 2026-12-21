use super::*;
use hmac::{Hmac, KeyInit, Mac};
use sha2::Sha256;

#[derive(Clone)]
pub struct Sink {
    client: reqwest::Client,
    url: reqwest::Url,
    secret: String,
}

pub fn signature(secret: &str, t: u64, body: &str) -> String {
    let mut mac = Hmac::<Sha256>::new_from_slice(secret.as_bytes()).unwrap();
    mac.update(format!("{t}.{body}").as_bytes());
    let digest = Bytes::copy_from_slice(&mac.finalize().into_bytes());
    format!("t={t},v1={digest:x}")
}

impl Sink {
    pub fn configured() -> Option<Self> {
        let url = env::var("FAKE_STRIPE_WEBHOOK_URL").ok()?;
        let secret =
            env::var("FAKE_STRIPE_WEBHOOK_SECRET").expect("Set FAKE_STRIPE_WEBHOOK_SECRET");
        assert!(!secret.is_empty(), "Missing webhook secret");
        Some(Self::new(&url, secret))
    }
    pub fn new(url: &str, secret: String) -> Self {
        let url = reqwest::Url::parse(url).expect("Invalid webhook URL");
        assert!(
            matches!(url.scheme(), "http" | "https"),
            "Expected HTTP(S) webhook URL"
        );
        let client = reqwest::Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(Duration::from_secs(10))
            .build()
            .unwrap();
        Self {
            client,
            url,
            secret,
        }
    }
    pub async fn deliver(&self, events: Events) {
        for (kind, object) in events {
            let duplicate = kind == "checkout.session.completed"
                && object["customer_details"]["email"]
                    .as_str()
                    .is_some_and(|s| s.starts_with("fakestripe-dup-webhook@"));
            let body = json!({
                "id": id("evt"), "type": kind, "created": now(), "object": "event",
                "livemode": false, "data": {"object": object}
            })
            .to_string();
            let send = || async {
                let response = self
                    .client
                    .post(self.url.clone())
                    .header("Content-Type", "application/json")
                    .header("Stripe-Signature", signature(&self.secret, now(), &body))
                    .body(body.clone())
                    .send()
                    .await;
                match response {
                    Ok(r) if r.status().is_success() => {
                        let _ = r.bytes().await;
                    }
                    Ok(r) => eprintln!("{kind} delivery returned {}", r.status()),
                    Err(_) => eprintln!("{kind} delivery failed"),
                }
            };
            if duplicate {
                tokio::join!(send(), async {
                    sleep(Duration::from_millis(50)).await;
                    send().await;
                });
            } else {
                send().await;
            }
        }
    }
}
