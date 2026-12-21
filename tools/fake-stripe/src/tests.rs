use super::*;

fn session(db: &mut Store, mode: &str) -> String {
    let p = json!({"mode":mode,"line_items":[{"quantity":2,"price_data":{"currency":"usd","unit_amount":500,"product_data":{"name":"Sample"}}}],"automatic_tax":{"enabled":true},"shipping_options":[{"shipping_rate_data":{"fixed_amount":{"amount":100}}},{"shipping_rate_data":{"fixed_amount":{"amount":200}}}]});
    let s = db
        .dispatch("POST", "/v1/checkout/sessions", None, &p)
        .0
        .unwrap();
    assert_eq!(s["amount_total"], 1100);
    assert_eq!(s["currency"], "usd");
    let sid = s["id"].as_str().unwrap();
    assert_eq!(s["client_secret"], format!("{sid}_secret_fakestripe"));
    sid.to_owned()
}

#[test]
fn form_arrays_and_opaque_metadata() {
    let data=b"line_items[0][quantity]=2&line_items[0][metadata][amount]=02&metadata[31]=true&expand[]=one&expand[]=two";
    let v = wire::params(&HeaderMap::new(), None, data).unwrap();
    assert_eq!(
        v,
        json!({"line_items":[{"quantity":2,"metadata":{"amount":"02"}}],"metadata":{"31":"true"},"expand":["one","two"]})
    );
    assert!(wire::params(&HeaderMap::new(), None, b"a[999999999]=oops").is_err());
}

#[test]
fn checkout_updates_decline_retry_and_expiration() {
    let mut db = Store::default();
    let sid = session(&mut db, "payment");
    let base = format!("/v1/fakestripe/sessions/{sid}");
    let rate = &db.get(&sid).unwrap()["shipping_options"][1]["shipping_rate"]["id"];
    let updates = json!({"shippingOptionId":rate,"email":"test@example.org","shipping":{"address":{"country":"US","state":"TX"}}});
    let s = db
        .dispatch("POST", &format!("{base}/update"), None, &updates)
        .0
        .unwrap();
    assert_eq!(s["amount_total"], 1300);
    let confirm = format!("{base}/confirm");
    let (error, events) = db.dispatch(
        "POST",
        &confirm,
        Some("a"),
        &json!({"cardNumber":"4000000000000002"}),
    );
    let Error(status, e) = error.unwrap_err();
    assert!(events.is_empty());
    assert_eq!(status, 402);
    assert_eq!(e["error"]["code"], "card_declined");
    assert_eq!(e["error"]["decline_code"], "generic_decline");
    assert!(
        db.dispatch("POST", &confirm, Some("a"), &json!({"cardNumber":"4242"}))
            .0
            .is_err()
    );
    let (reply, events) = db.dispatch(
        "POST",
        &confirm,
        Some("b"),
        &json!({"cardNumber":"4242424242424242"}),
    );
    let paid = reply.unwrap();
    assert_eq!(paid["customer_details"]["email"], "test@example.org");
    assert_eq!(paid["payment_status"], "paid");
    assert_eq!(events[0].0, "payment_intent.succeeded");
    assert_eq!(events[1].0, "checkout.session.completed");
    assert!(
        db.dispatch("POST", &confirm, None, &json!({"cardNumber":"4242"}))
            .1
            .is_empty()
    );
    let s = db
        .dispatch(
            "GET",
            &format!("/v1/checkout/sessions/{sid}"),
            None,
            &json!({"expand":["payment_intent.latest_charge"]}),
        )
        .0
        .unwrap();
    assert_eq!(s["payment_intent"]["latest_charge"]["amount"], 1300);
    let sid = session(&mut db, "payment");
    db.dispatch(
        "POST",
        &format!("/v1/checkout/sessions/{sid}/expire"),
        None,
        &json!({}),
    )
    .0
    .unwrap();
    assert!(
        db.dispatch(
            "POST",
            &format!("/v1/fakestripe/sessions/{sid}/confirm"),
            None,
            &json!({"cardNumber":"4242"})
        )
        .0
        .is_err()
    );
}

#[test]
fn concurrent_idempotency_is_scoped_to_endpoint() {
    let db = Mutex::new(Store::default());
    let gate = std::sync::Barrier::new(4);
    std::thread::scope(|scope| {
        let threads: Vec<_> = (0..4)
            .map(|_| {
                scope.spawn(|| {
                    gate.wait();
                    db.lock()
                        .unwrap()
                        .dispatch(
                            "POST",
                            "/v1/payment_intents",
                            Some("one"),
                            &json!({"amount":250,"confirm":true}),
                        )
                        .0
                        .unwrap()
                })
            })
            .collect();
        let replies: Vec<_> = threads.into_iter().map(|t| t.join().unwrap()).collect();
        assert!(replies.iter().all(|r| *r == replies[0]));
        let mut db = db.lock().unwrap();
        assert_eq!(
            db.objects
                .values()
                .filter(|v| v["object"] == "charge")
                .count(),
            1
        );
        let (re, events) = db.dispatch(
            "POST",
            "/v1/refunds",
            Some("one"),
            &json!({"payment_intent":replies[0]["id"]}),
        );
        assert_eq!(re.unwrap()["amount"], 250);
        assert_eq!(events[0].0, "charge.refunded");
        assert_eq!(events[0].1["refunded"], true);
        assert!(
            db.dispatch("POST", "/v1/refunds", Some("one"), &json!({}))
                .1
                .is_empty()
        );
    });
}

#[tokio::test]
async fn timeout_commits_before_response_and_retries_once() {
    let app = Arc::new(App {
        timeout_ms: 20,
        ..Default::default()
    });
    let sid = session(&mut app.store.lock().unwrap(), "payment");
    let uri: Uri = format!("/v1/fakestripe/sessions/{sid}/confirm")
        .parse()
        .unwrap();
    let start = std::time::Instant::now();
    let response = serve(
        State(app.clone()),
        Method::POST,
        uri,
        HeaderMap::new(),
        Bytes::from_static(b"cardNumber=4000000000009995"),
    )
    .await;
    assert_eq!(response.status(), 200);
    assert!(start.elapsed() >= Duration::from_millis(20));
    let mut db = app.store.lock().unwrap();
    assert_eq!(db.get(&sid).unwrap()["status"], "complete");
    assert!(
        db.dispatch(
            "POST",
            &format!("/v1/fakestripe/sessions/{sid}/confirm"),
            None,
            &json!({"cardNumber":"4242"})
        )
        .1
        .is_empty()
    );
}

#[test]
fn signature_known_vector() {
    assert_eq!(
        webhook::signature("secret", 123, "{}"),
        "t=123,v1=4468c5e304ca107335ae2982d764fdf304214175c7dc3ad06921848d275abb92"
    );
}

#[test]
fn discount_overflow_is_a_bad_request() {
    let mut db = Store::default();
    db.dispatch(
        "POST",
        "/v1/coupons",
        None,
        &json!({"id":"all","percent_off":100}),
    )
    .0
    .unwrap();
    let line = json!({"price_data":{"unit_amount":999_999_999_999_i64}});
    let params = json!({
        "line_items":vec![line; 3100],
        "discounts":vec![json!({"coupon":"all"}); 3100]
    });
    let (reply, events) = db.dispatch("POST", "/v1/checkout/sessions", None, &params);
    assert_eq!(reply.unwrap_err().0, 400);
    assert!(events.is_empty());
}

#[test]
fn failed_subscription_confirm_leaves_store_unchanged() {
    let mut db = Store::default();
    let sid = session(&mut db, "subscription");
    let valid = db.get(&sid).unwrap();
    for patch in [
        json!({"metadata":"invalid"}),
        json!({"subscription_data":{"metadata":false}}),
        json!({"subscription_data":false}),
        json!({"customer":sid}),
        json!({"customer":"cus_missing"}),
        json!({"line_items":{"data":[]}}),
    ] {
        let mut bad = valid.clone();
        bad.as_object_mut()
            .unwrap()
            .extend(patch.as_object().unwrap().clone());
        db.save(bad);
        let before = db.objects.clone();
        let (result, events) = db.dispatch(
            "POST",
            &format!("/v1/fakestripe/sessions/{sid}/confirm"),
            None,
            &json!({"cardNumber":"4242"}),
        );
        assert!(result.is_err());
        assert!(events.is_empty());
        assert_eq!(db.objects, before);
    }
}

#[tokio::test]
async fn subscription_delivers_duplicate_signed_completion() {
    let mut db = Store::default();
    let sid = session(&mut db, "subscription");
    let (_, events) = db.dispatch(
        "POST",
        &format!("/v1/fakestripe/sessions/{sid}/confirm"),
        None,
        &json!({"cardNumber":"4242","email":"fakestripe-dup-webhook@example.org"}),
    );
    let seen = Arc::new(Mutex::new(vec![]));
    let received = seen.clone();
    let router = Router::new().fallback(move |h: HeaderMap, body: String| async move {
        received.lock().unwrap().push((h, body));
    });
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let sink = webhook::Sink::new(
        &format!("http://{}", listener.local_addr().unwrap()),
        "secret".to_owned(),
    );
    let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
    sink.deliver(events).await;
    server.abort();
    let rows = seen.lock().unwrap();
    let mut types = vec![];
    for (h, body) in rows.iter() {
        let event: Value = serde_json::from_str(body).unwrap();
        let header = h["Stripe-Signature"].to_str().unwrap();
        let t = header
            .strip_prefix("t=")
            .unwrap()
            .split(',')
            .next()
            .unwrap()
            .parse()
            .unwrap();
        assert_eq!(header, webhook::signature("secret", t, body));
        types.push(event["type"].as_str().unwrap().to_owned());
    }
    assert_eq!(
        types,
        [
            "checkout.session.completed",
            "checkout.session.completed",
            "payment_method.attached",
            "customer.subscription.created",
            "invoice.paid"
        ]
    );
    assert_eq!(rows[0].1, rows[1].1);
}

#[test]
fn custom_coupon_id_remains_deletable() {
    let mut db = Store::default();
    let coupon = db
        .dispatch(
            "POST",
            "/v1/coupons",
            None,
            &json!({"id":"ck-1","amount_off":100}),
        )
        .0
        .unwrap();
    let key = coupon["id"].as_str().unwrap();
    assert!(key.starts_with("cpn_fakestripe_"));
    let s=db.dispatch("POST","/v1/checkout/sessions",None,&json!({"line_items":[{"price_data":{"unit_amount":500}}],"discounts":[{"coupon":key}]})).0.unwrap();
    assert_eq!(s["amount_total"], 400);
    db.dispatch("DELETE", "/v1/coupons/ck-1", None, &json!({}))
        .0
        .unwrap();
    assert!(db.get(key).is_err());
}

#[test]
fn bill_due_at_trial_end_once_then_skip_resume_and_cancel() {
    let mut db = Store::default();
    let due = now() + 3600;
    let week = 7 * 86400;
    let sub = db.dispatch("POST", "/v1/subscriptions", None, &json!({
        "trial_end":due, "customer":"cus_example", "default_payment_method":"pm_example",
        "items":[{"quantity":2, "price_data":{"unit_amount":125, "currency":"usd", "recurring":{"interval":"week"}}}]
    })).0.unwrap();
    let key = sub["id"].as_str().unwrap();
    let update = format!("/v1/subscriptions/{key}");
    let cycle = format!("/v1/fakestripe/subscriptions/{key}/bill-due");
    for (path, body) in [
        ("/v1/fakestripe/subscriptions/missing/bill-due", json!({})),
        (cycle.as_str(), json!({})),
        (&cycle, json!({"now":due - 1})),
    ] {
        let (reply, events) = db.dispatch("POST", path, None, &body);
        assert_eq!(reply.unwrap_err().0, 400);
        assert!(events.is_empty());
    }
    let (reply, events) = db.dispatch("POST", &cycle, Some("cycle"), &json!({"now":due}));
    let paid = reply.unwrap();
    assert_eq!(paid["billing_reason"], "subscription_cycle");
    assert_eq!(paid["amount_paid"], 250);
    assert_eq!(
        paid["lines"]["data"][0]["period"],
        json!({"start":due,"end":due+week})
    );
    let active = db.get(key).unwrap();
    assert_eq!(active["items"]["data"][0]["current_period_end"], due + week);
    assert_eq!(active["latest_invoice"], paid["id"]);
    assert!(active["trial_end"].is_null());
    assert_eq!(active["status"], "active");
    assert_eq!(
        events,
        vec![
            ("invoice.paid", paid.clone()),
            ("customer.subscription.updated", active)
        ]
    );
    let (replay, events) = db.dispatch("POST", &cycle, Some("cycle"), &json!({"now":due}));
    assert_eq!(replay.unwrap(), paid);
    assert!(events.is_empty());
    let pause = json!({"pause_collection":{"behavior":"void","resumes_at":due+week+3600}});
    let (updated, events) = db.dispatch("POST", &update, None, &pause);
    assert_eq!(
        events,
        vec![("customer.subscription.updated", updated.unwrap())]
    );
    let (reply, events) = db.dispatch("POST", &cycle, None, &json!({"now":due+week}));
    let void = reply.unwrap();
    assert_eq!(void["status"], "void");
    assert_eq!(void["amount_paid"], 0);
    assert_eq!(void["payments"]["data"], json!([]));
    assert_eq!(
        events,
        vec![("customer.subscription.updated", db.get(key).unwrap())]
    );
    let pay = format!("/v1/invoices/{}/pay", void["id"].as_str().unwrap());
    assert!(db.dispatch("POST", &pay, None, &json!({})).0.is_err());
    let resumed = db
        .dispatch("POST", &cycle, None, &json!({"now":due+2*week}))
        .0
        .unwrap();
    assert_eq!(resumed["amount_paid"], 250);
    assert_ne!(resumed["id"], paid["id"]);
    let intent = |bill: &Value| {
        db.get(
            bill["payments"]["data"][0]["payment"]["payment_intent"]
                .as_str()
                .unwrap(),
        )
        .unwrap()
    };
    assert_ne!(intent(&paid)["id"], intent(&resumed)["id"]);
    assert_ne!(
        intent(&paid)["latest_charge"],
        intent(&resumed)["latest_charge"]
    );
    assert!(db.get(key).unwrap()["pause_collection"].is_null());

    // Rewinding via an update cannot rebill an already processed period.
    db.dispatch("POST", &update, None, &json!({"trial_end":due}))
        .0
        .unwrap();
    assert!(
        db.dispatch("POST", &cycle, None, &json!({"now":due}))
            .0
            .is_err()
    );
    db.dispatch("POST", &update, None, &json!({"trial_end":due+3*week}))
        .0
        .unwrap();
    let (canceled, events) = db.dispatch("DELETE", &update, None, &json!({}));
    assert_eq!(
        events,
        vec![("customer.subscription.deleted", canceled.unwrap())]
    );
    let (reply, events) = db.dispatch("POST", &cycle, None, &json!({"now":due+3*week}));
    assert_eq!(reply.unwrap_err().0, 400);
    assert!(events.is_empty());
    assert_eq!(
        db.objects
            .values()
            .filter(|v| v["object"] == "charge")
            .count(),
        2
    );
}
