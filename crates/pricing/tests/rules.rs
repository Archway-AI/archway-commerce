mod common;
use common::*;
use serde_json::json;

fn legacy_lines() -> Vec<serde_json::Value> {
    vec![line("a", 2, 1001), line("b", 1, 499), line("free", 1, 0)]
}

#[test]
fn totals_reconcile_to_exact_minor_units_with_rounded_allocations() {
    let out = ok(&request(legacy_lines(), &["SAVE10"], vec![percent("SAVE10", 1000)]));
    assert_eq!(minor(&out["subtotal_minor"]), 2501);
    assert_eq!(minor(&out["discount_minor"]), 250);
    assert_eq!(minor(&out["total_minor"]), 2251);
    let totals: Vec<i64> = out["lines"].as_array().unwrap().iter().map(|l| minor(&l["total_minor"])).collect();
    assert_eq!(totals, [1802, 449, 0]);
}

#[test]
fn cumulative_shares_are_exact_at_the_allocation_width_boundary() {
    for whole in [i64::from(u32::MAX), 1 << 32, (1 << 32) + 1, i64::MAX] {
        let first = whole / 2;
        let lines = vec![line("a", 1, first), line("b", 1, whole - first)];
        let out = ok(&request(lines, &["SAVE"], vec![fixed("SAVE", whole - 1, "USD")]));
        // The first cumulative share rounds down, leaving the last cent on the first line.
        assert_eq!(minor(&out["lines"][0]["total_minor"]), 1);
        assert_eq!(minor(&out["lines"][1]["total_minor"]), 0);
        assert_eq!(minor(&out["discount_minor"]), whole - 1);
    }
}

#[test]
fn cart_wide_offers_share_only_discountable_lines_and_recheck_their_stage_minimums() {
    let mut product = percent("PRODUCT", 2500);
    product["class"] = json!("product");
    let mut order = fixed("ORDER", 150, "USD");
    order["minimum_subtotal_minor"] = json!("800");
    let lines = vec![gift_card_line("card", 1, 1000), non_discountable_line("other", 1, 2000), line("tee", 1, 1000)];
    let out = ok(&request(lines, &["PRODUCT", "ORDER", "SAVE"], vec![product, order, percent("SAVE", 1000)]));
    assert_eq!(out["discounts"][1]["reason"], "DISCOUNT_PURCHASE_NOT_IN_RANGE");
    assert_eq!(minor(&out["discounts"][2]["amount_minor"]), 75);
    assert_eq!(minor(&out["lines"][2]["total_minor"]), 675);
    assert_eq!(minor(&out["total_minor"]), 3675);
}

#[test]
fn a_scoped_offer_spends_the_cart_balance_but_does_not_lower_same_stage_minimums() {
    let mut scoped = fixed("B", 300, "USD");
    scoped["applies_to"] = json!("products");
    scoped["product_ids"] = json!(["p-a"]);
    let mut last = percent("C", 9000);
    last["minimum_subtotal_minor"] = json!("1000");
    last["minimum_quantity"] = json!(2);
    let lines = vec![line("a", 1, 400), line("b", 1, 600), gift_card_line("gift", 1, 500)];
    let out = ok(&request(lines, &["A", "B", "C"], vec![percent("A", 1000), scoped, last]));
    assert_eq!(minor(&out["discounts"][2]["amount_minor"]), 600);
    assert_eq!(minor(&out["total_minor"]), 500);
}

#[test]
fn stacked_discounts_never_pass_the_subtotal() {
    let out = ok(&request(legacy_lines(), &["SAVE10", "BIG"], vec![percent("SAVE10", 1000), fixed("BIG", 10_000, "USD")]));
    assert_eq!(minor(&out["total_minor"]), 0);
    assert_eq!(minor(&out["discount_minor"]), 2501);
}

#[test]
fn percentages_over_one_hundred_are_refused() {
    let out = run(&request(legacy_lines(), &["X"], vec![percent("X", 10_001)]));
    assert_eq!(out["error"]["code"], "INVALID_PERCENTAGE");
}

#[test]
fn a_code_below_its_minimum_subtotal_is_inapplicable() {
    let mut d = percent("SAVE10", 1000);
    d["minimum_subtotal_minor"] = json!("2502");
    let out = ok(&request(legacy_lines(), &["SAVE10"], vec![d]));
    assert_eq!(out["discounts"][0]["reason"], "DISCOUNT_PURCHASE_NOT_IN_RANGE");
    assert_eq!(minor(&out["total_minor"]), 2501);
}

#[test]
fn a_discount_that_rounds_to_nothing_is_not_applied() {
    let out = ok(&request(vec![line("a", 1, 49)], &["P"], vec![percent("P", 100)]));
    assert_eq!(out["discounts"][0]["applicable"], false);
    assert_eq!(minor(&out["discount_minor"]), 0);
}

#[test]
fn codes_repeat_in_any_case_once_and_unknown_codes_are_reported() {
    let out = ok(&request(legacy_lines(), &["nope", "save10", "SAVE10"], vec![percent("SAVE10", 1000)]));
    let d = out["discounts"].as_array().unwrap();
    assert_eq!(d.len(), 2);
    assert_eq!(d[0]["reason"], "DISCOUNT_NOT_FOUND");
    assert_eq!(d[1]["applicable"], true);
    assert_eq!(d[1]["code"], "save10");
}

#[test]
fn code_order_and_first_definition_survive_interleaved_automatic_offers() {
    let mut automatic = fixed("WINTER", 5, "USD");
    automatic["method"] = json!("automatic");
    automatic["id"] = json!("auto");
    let mut duplicate = fixed("WINTER", 999, "USD");
    duplicate["id"] = json!("duplicate");
    duplicate["code"] = json!("wINter");
    let offers = vec![automatic, fixed("WINTER", 12, "USD"), duplicate, fixed("ÉTÉ", 23, "USD")];
    let out = ok(&request(legacy_lines(), &["été", "missing", "Winter", "ÉTÉ", "WINTER"], offers));
    let results = out["discounts"].as_array().unwrap();
    assert_eq!(results.len(), 4);
    assert_eq!(results[0]["code"], "été");
    assert_eq!(minor(&results[0]["amount_minor"]), 23);
    assert_eq!(results[1]["reason"], "DISCOUNT_NOT_FOUND");
    assert_eq!(results[2]["code"], "Winter");
    assert_eq!(results[2]["id"], "d-WINTER");
    assert_eq!(minor(&results[2]["amount_minor"]), 12);
    assert_eq!(results[3]["id"], "auto");
    assert_eq!(minor(&out["discount_minor"]), 40);
}

#[test]
fn a_fixed_amount_in_another_currency_is_not_honoured() {
    let out = ok(&request(legacy_lines(), &["CAD5"], vec![fixed("CAD5", 500, "CAD")]));
    assert_eq!(out["discounts"][0]["reason"], "DISCOUNT_CODE_NOT_HONOURED");
}

#[test]
fn a_scheduled_price_applies_only_inside_its_window_and_never_raises_a_price() {
    let mut l = line("a", 2, 1000);
    l["scheduled"] = json!([
        { "price_minor": "800", "starts_at": 1_699_999_000, "ends_at": 1_700_001_000 },
        { "price_minor": "1500", "starts_at": 1_699_999_500 },
        { "price_minor": "100", "starts_at": 1_800_000_000 }
    ]);
    let out = ok(&request(vec![l], &[], vec![]));
    assert_eq!(minor(&out["lines"][0]["unit_minor"]), 1000, "the later window raises the price, so the list price stays");
    let mut l = line("a", 2, 1000);
    l["scheduled"] = json!([{ "price_minor": "800", "starts_at": 1_699_999_000, "ends_at": 1_700_001_000 }]);
    let out = ok(&request(vec![l], &[], vec![]));
    assert_eq!(minor(&out["lines"][0]["unit_minor"]), 800);
    assert_eq!(minor(&out["lines"][0]["compare_at_minor"]), 1000);
    assert_eq!(minor(&out["subtotal_minor"]), 1600);
    let mut l = line("a", 2, 1000);
    l["scheduled"] = json!([{ "price_minor": "800", "starts_at": 1_699_999_000, "ends_at": 1_700_000_000 }]);
    assert_eq!(minor(&ok(&request(vec![l], &[], vec![]))["subtotal_minor"]), 2000, "the end of a window is exclusive");
}

#[test]
fn a_product_discount_touches_only_its_eligible_lines() {
    let mut d = percent("TEE", 5000);
    d["class"] = json!("product");
    d["applies_to"] = json!("products");
    d["product_ids"] = json!(["p-a"]);
    let out = ok(&request(vec![line("a", 1, 1000), line("b", 1, 1000)], &["TEE"], vec![d]));
    assert_eq!(minor(&out["lines"][0]["total_minor"]), 500);
    assert_eq!(minor(&out["lines"][1]["total_minor"]), 1000);
}

#[test]
fn a_collection_discount_with_a_minimum_quantity() {
    let mut d = fixed("SET", 300, "USD");
    d["applies_to"] = json!("collections");
    d["collection_ids"] = json!(["c1"]);
    d["minimum_quantity"] = json!(3);
    let mut a = line("a", 2, 1000);
    a["collection_ids"] = json!(["c1"]);
    let out = ok(&request(vec![a.clone()], &["SET"], vec![d.clone()]));
    assert_eq!(out["discounts"][0]["reason"], "DISCOUNT_QUANTITY_NOT_IN_RANGE");
    a["quantity"] = json!(3);
    let out = ok(&request(vec![a], &["SET"], vec![d]));
    assert_eq!(minor(&out["discount_minor"]), 300);
}

#[test]
fn buy_one_get_one_free_gives_the_cheapest_unit() {
    let d = json!({ "id": "bogo", "method": "automatic", "title": "BOGO", "kind": "buy_x_get_y", "class": "product",
      "buy_quantity": 1, "get_quantity": 1, "basis_points": 10000, "combines_with": {} });
    let mut a = line("a", 3, 1000);
    a["product_id"] = json!("p");
    let out = ok(&request(vec![a], &[], vec![d.clone()]));
    assert_eq!(minor(&out["discount_minor"]), 1000, "three units: one group of two, one free");
    let out = ok(&request(vec![line("a", 2, 1000), line("b", 2, 300)], &[], vec![d]));
    assert_eq!(minor(&out["discount_minor"]), 600, "four units, two free: the two cheapest");
    assert_eq!(out["discounts"][0]["applicable"], true);
    assert!(out["discounts"][0]["code"].is_null());
}

#[test]
fn buy_x_get_y_across_different_items() {
    let d = json!({ "id": "x", "method": "automatic", "title": "Socks", "kind": "buy_x_get_y", "class": "product",
      "applies_to": "products", "product_ids": ["p-shoe"], "get_applies_to": "products", "get_product_ids": ["p-sock"],
      "buy_quantity": 2, "get_quantity": 1, "basis_points": 5000, "combines_with": {} });
    let out = ok(&request(vec![line("shoe", 1, 5000), line("sock", 2, 400)], &[], vec![d.clone()]));
    assert_eq!(out["discounts"][0]["reason"], "DISCOUNT_QUANTITY_NOT_IN_RANGE");
    let out = ok(&request(vec![line("shoe", 4, 5000), line("sock", 3, 400)], &[], vec![d]));
    assert_eq!(minor(&out["discount_minor"]), 400, "two sets earn two units at half price");
}

#[test]
fn discounts_that_do_not_combine_leave_the_better_one() {
    let mut a = percent("TEN", 1000);
    a["combines_with"] = json!({});
    let mut b = percent("TWENTY", 2000);
    b["combines_with"] = json!({});
    let out = ok(&request(vec![line("a", 1, 1000)], &["TEN", "TWENTY"], vec![a, b]));
    assert_eq!(out["discounts"][0]["reason"], "DISCOUNT_CODE_NOT_HONOURED");
    assert_eq!(out["discounts"][1]["applicable"], true);
    assert_eq!(minor(&out["discount_minor"]), 200);
}

#[test]
fn both_sides_must_allow_the_combination() {
    let mut product = percent("P", 1000);
    product["class"] = json!("product");
    product["combines_with"] = json!({ "order": true });
    let mut order = percent("O", 1000);
    order["combines_with"] = json!({});
    let out = ok(&request(vec![line("a", 1, 1000)], &["P", "O"], vec![product.clone(), order.clone()]));
    assert_eq!(out["discounts"].as_array().unwrap().iter().filter(|d| d["applicable"] == true).count(), 1);
    order["combines_with"] = json!({ "product": true });
    let out = ok(&request(vec![line("a", 1, 1000)], &["P", "O"], vec![product, order]));
    assert_eq!(minor(&out["discount_minor"]), 190, "product 10% first, then 10% of the original price capped by what is left");
}

#[test]
fn adding_a_discount_does_not_erase_an_earlier_class_conflict() {
    let mut first = fixed("FIRST", 300, "USD");
    first["class"] = json!("product");
    let mut second = fixed("SECOND", 200, "USD");
    let mut last = fixed("LAST", 100, "USD");
    for first_refuses in [true, false] {
        first["combines_with"]["order"] = json!(!first_refuses);
        second["class"] = if first_refuses { json!("product") } else { json!("order") };
        last["combines_with"]["product"] = json!(first_refuses);
        let out = ok(&request(vec![line("a", 1, 1000)], &["FIRST", "SECOND", "LAST"],
            vec![first.clone(), second.clone(), last.clone()]));
        assert_eq!(out["discounts"][2]["reason"], "DISCOUNT_CODE_NOT_HONOURED");
        assert_eq!(minor(&out["discount_minor"]), 500);
    }
}

#[test]
fn failed_order_minimums_keep_earlier_discounts_and_reopen_blocked_codes() {
    let mut product = percent("PRODUCT", 2000);
    product["class"] = json!("product");
    let mut a = fixed("A", 150, "USD");
    let mut b = fixed("B", 125, "USD");
    a["minimum_subtotal_minor"] = json!("900");
    b["minimum_subtotal_minor"] = json!("850");
    let mut fallback = fixed("FALLBACK", 100, "USD");
    for combines in [true, false] {
        // When FALLBACK cannot stack with orders it only becomes available once both A and B fail.
        fallback["combines_with"]["order"] = json!(combines);
        let out = ok(&request(vec![line("a", 1, 1000)], &["A", "B", "PRODUCT", "FALLBACK"],
            vec![a.clone(), b.clone(), product.clone(), fallback.clone()]));
        let discounts = &out["discounts"];
        assert_eq!(discounts[0]["reason"], "DISCOUNT_PURCHASE_NOT_IN_RANGE");
        assert_eq!(discounts[1]["reason"], "DISCOUNT_PURCHASE_NOT_IN_RANGE");
        assert_eq!(minor(&discounts[2]["amount_minor"]), 200);
        assert_eq!(minor(&discounts[3]["amount_minor"]), 100);
        assert_eq!(minor(&out["total_minor"]), 700);
    }
}

#[test]
fn usage_limits_windows_and_customers() {
    let mut d = percent("LIM", 1000);
    d["usage_limit"] = json!(5);
    d["used_count"] = json!(5);
    assert_eq!(ok(&request(vec![line("a", 1, 1000)], &["LIM"], vec![d]))["discounts"][0]["reason"], "DISCOUNT_USAGE_LIMIT_REACHED");
    let mut d = percent("OLD", 1000);
    d["ends_at"] = json!(1_699_999_999);
    assert_eq!(ok(&request(vec![line("a", 1, 1000)], &["OLD"], vec![d]))["discounts"][0]["reason"], "DISCOUNT_CURRENTLY_INACTIVE");
    let mut d = percent("ONCE", 1000);
    d["once_per_customer"] = json!(true);
    let mut r = request(vec![line("a", 1, 1000)], &["ONCE"], vec![d.clone()]);
    r["customer"] = json!({ "id": "c1", "used_discount_ids": ["d-ONCE"] });
    assert_eq!(ok(&r)["discounts"][0]["reason"], "DISCOUNT_CUSTOMER_USAGE_LIMIT_REACHED");
    d["customer_ids"] = json!(["c2"]);
    let mut r = request(vec![line("a", 1, 1000)], &["ONCE"], vec![d.clone()]);
    assert_eq!(ok(&r)["discounts"][0]["reason"], "DISCOUNT_ELIGIBLE_CUSTOMER_MISSING");
    r["customer"] = json!({ "id": "c1" });
    assert_eq!(ok(&r)["discounts"][0]["reason"], "DISCOUNT_CUSTOMER_NOT_ELIGIBLE");
    r["customer"] = json!({ "id": "c2" });
    assert_eq!(ok(&r)["discounts"][0]["applicable"], true);
}

fn zone(id: &str, countries: &[&str], regions: &[&str], rates: Vec<serde_json::Value>) -> serde_json::Value {
    json!({ "id": id, "countries": countries, "regions": regions, "rates": rates })
}
fn rate(id: &str, kind: &str, amount: i64) -> serde_json::Value {
    json!({ "id": id, "name": id, "kind": kind, "amount_minor": amount.to_string() })
}
fn shipped(lines: Vec<serde_json::Value>, config: serde_json::Value, country: &str, region: Option<&str>) -> serde_json::Value {
    let mut r = request(lines, &[], vec![]);
    r["shipping"] = config;
    r["destination"] = json!({ "country": country, "region": region });
    ok(&r)
}

#[test]
fn hidden_rates_cannot_reappear_as_fallback_pickup_or_a_less_specific_zone() {
    let price = |cfg| shipped(vec![line("a", 1, 1000)], cfg, "CA", None);
    let all = price(json!({ "fallback_flat_minor": "500", "pickup": [rate("store", "pickup", 0)],
        "hidden_ids": ["standard", "store"], "selected_id": "store" }));
    assert_eq!(all["shipping"]["covered"], false);
    assert_eq!(all["shipping"]["options"], json!([]));
    let zones = json!([
        zone("domestic", &["CA"], &[], vec![rate("local", "flat", 500)]),
        zone("world", &["*"], &[], vec![rate("other", "flat", 950)])
    ]);
    let out = price(json!({ "zones": zones, "selected_id": "local", "hidden_ids": ["local"] }));
    assert_eq!(out["shipping"]["covered"], false);
    assert_eq!(out["shipping"]["selected_id"], json!(null));
}

#[test]
fn without_zones_one_flat_rate_covers_every_destination() {
    let out = shipped(vec![line("a", 1, 1000)], json!({ "fallback_flat_minor": "500" }), "FR", None);
    assert_eq!(minor(&out["shipping_minor"]), 500);
    assert_eq!(minor(&out["total_minor"]), 1500);
    assert_eq!(out["shipping"]["selected_id"], "standard");
}

#[test]
fn the_most_specific_zone_wins_and_regions_are_matched() {
    let cfg = json!({ "zones": [
        zone("world", &["*"], &[], vec![rate("w", "flat", 2500)]),
        zone("us", &["US", "CA"], &[], vec![rate("n", "flat", 900)]),
        zone("ca-state", &["US"], &["US-CA"], vec![rate("c", "flat", 400)]),
    ]});
    let go = |country, region| minor(&shipped(vec![line("a", 1, 1000)], cfg.clone(), country, region)["shipping_minor"]);
    assert_eq!(go("DE", None), 2500);
    assert_eq!(go("US", Some("NY")), 900);
    assert_eq!(go("US", Some("CA")), 400);
    assert_eq!(go("US", Some("US-ca")), 400);
    assert_eq!(go("CA", Some("CA")), 900, "a region code is read inside its own country");
}

#[test]
fn the_same_regional_zone_prices_rival_offers_and_the_discounted_cart() {
    let ship = json!({ "id": "ship", "method": "code", "code": "SHIP", "kind": "free_shipping", "class": "shipping" });
    let mut r = request(vec![line("a", 1, 1100)], &["SAVE", "SHIP"], vec![fixed("SAVE", 200, "USD"), ship]);
    let mut small = rate("small", "price", 700);
    small["max_subtotal_minor"] = json!("999");
    let mut large = rate("large", "price", 100);
    large["min_subtotal_minor"] = json!("1000");
    r["destination"] = json!({ "country": "us", "region": "US-ca" });
    r["shipping"] = json!({ "zones": [
        zone("country", &["US"], &[], vec![rate("default", "flat", 950)]),
        zone("west", &["US"], &["or", "ca"], vec![small, large]),
    ]});

    let out = ok(&r);
    assert_eq!(minor(&out["discount_minor"]), 200, "the order discount beats waiving a 100 rate");
    assert_eq!(out["shipping"]["selected_id"], "small");
    assert_eq!(minor(&out["shipping_minor"]), 700, "the discounted subtotal is 900");

    r["shipping"]["zones"][1]["rates"][1]["amount_minor"] = json!("300");
    let out = ok(&r);
    assert_eq!(minor(&out["discount_minor"]), 0, "waiving a 300 rate beats the order discount");
    assert_eq!(out["shipping"]["selected_id"], "large");
    assert_eq!(minor(&out["shipping_discount_minor"]), 300);
}

#[test]
fn a_destination_no_zone_covers_has_no_rates() {
    let cfg = json!({ "zones": [zone("us", &["US"], &[], vec![rate("n", "flat", 900)])] });
    let out = shipped(vec![line("a", 1, 1000)], cfg, "DE", None);
    assert_eq!(out["shipping"]["covered"], false);
    assert_eq!(minor(&out["shipping_minor"]), 0);
}

#[test]
fn shipping_counts_gift_cards_and_excluded_lines_and_credits_the_first_covering_offer() {
    let ship = |id: &str, quantity: i64, cap: i64| json!({
        "id": id, "class": "shipping", "kind": "free_shipping", "method": "automatic",
        "minimum_subtotal_minor": "700", "minimum_quantity": quantity, "max_shipping_minor": cap.to_string(),
        "combines_with": { "order": true, "shipping": true }
    });
    let lines = vec![line("a", 1, 1000), gift_card_line("gift", 1, 300), non_discountable_line("other", 1, 400)];
    let offers = vec![percent("FREE", 10000), ship("a", 3, 900), ship("b", 2, 500), ship("c", 2, 700)];
    let mut r = request(lines, &["FREE"], offers);
    r["destination"] = json!({ "country": "US" });
    let rates = vec![rate("a", "flat", 500), rate("b", "flat", 700), rate("c", "flat", 800)];
    r["shipping"] = json!({ "zones": [zone("us", &["US"], &[], rates)] });
    let out = ok(&r);
    let rates = out["shipping"]["options"].as_array().unwrap();
    assert_eq!(rates.iter().map(|q| minor(&q["discounted_minor"])).collect::<Vec<_>>(), [0, 0, 800]);
    assert_eq!(out["discounts"][1]["reason"], "DISCOUNT_QUANTITY_NOT_IN_RANGE");
    assert_eq!(minor(&out["discounts"][2]["shipping_amount_minor"]), 500);
    assert_eq!(minor(&out["discounts"][3]["shipping_amount_minor"]), 0);
}

#[test]
fn weight_and_price_rates_and_free_over() {
    let mut light = rate("light", "weight", 300);
    light["max_weight_grams"] = json!(1000);
    let mut heavy = rate("heavy", "weight", 800);
    heavy["min_weight_grams"] = json!(1001);
    let mut cheap = rate("cheap", "price", 700);
    cheap["max_subtotal_minor"] = json!("4999");
    let mut free = rate("big", "price", 700);
    free["min_subtotal_minor"] = json!("5000");
    free["free_over_minor"] = json!("5000");
    let cfg = json!({ "zones": [zone("z", &["US"], &[], vec![light, heavy, cheap, free])] });
    let mut a = line("a", 2, 1000);
    a["weight_grams"] = json!(400);
    let out = shipped(vec![a.clone()], cfg.clone(), "US", None);
    let ids: Vec<&str> = out["shipping"]["options"].as_array().unwrap().iter().map(|o| o["id"].as_str().unwrap()).collect();
    assert_eq!(ids, ["cheap", "light"], "equal positions sort by id");
    assert_eq!(out["shipping"]["selected_id"], "light");
    a["weight_grams"] = json!(900);
    a["unit_minor"] = json!("3000");
    let out = shipped(vec![a], cfg, "US", None);
    let options = out["shipping"]["options"].as_array().unwrap();
    assert_eq!(options.iter().map(|o| o["id"].as_str().unwrap()).collect::<Vec<_>>(), ["big", "heavy"]);
    assert_eq!(out["shipping"]["selected_id"], "big");
    assert_eq!(options[0]["free"], true);
    assert_eq!(minor(&out["shipping_minor"]), 0);
}

#[test]
fn a_price_rate_looks_at_the_order_after_discounts() {
    let mut free = rate("free", "flat", 700);
    free["free_over_minor"] = json!("1000");
    let cfg = json!({ "zones": [zone("z", &["US"], &[], vec![free])] });
    let mut r = request(vec![line("a", 1, 1100)], &["TEN"], vec![percent("TEN", 1000)]);
    r["shipping"] = cfg;
    r["destination"] = json!({ "country": "US" });
    let out = ok(&r);
    assert_eq!(minor(&out["shipping_minor"]), 700, "1100 - 110 = 990 is under the 1000 threshold");
    r["codes"] = json!([]);
    assert_eq!(minor(&ok(&r)["shipping_minor"]), 0, "without the discount 1100 clears it");
}

#[test]
fn local_pickup_is_offered_without_a_zone_and_nothing_ships_when_nothing_needs_it() {
    let cfg = json!({ "zones": [zone("us", &["US"], &[], vec![rate("n", "flat", 900)])], "pickup": [rate("pick", "pickup", 0)] });
    let out = shipped(vec![line("a", 1, 1000)], cfg.clone(), "DE", None);
    assert_eq!(out["shipping"]["selected_id"], "pick", "pickup is the default only when nothing else is offered");
    let out = shipped(vec![line("a", 1, 1000)], cfg.clone(), "US", None);
    assert_eq!(out["shipping"]["selected_id"], "n", "a free pickup rate is not the default when a shipped rate is offered");
    assert_eq!(minor(&out["shipping_minor"]), 900);
    assert_eq!(out["shipping"]["covered"], true);
    let mut digital = line("a", 1, 1000);
    digital["requires_shipping"] = json!(false);
    let out = shipped(vec![digital], cfg, "US", None);
    assert_eq!(out["shipping"]["required"], false);
    assert_eq!(minor(&out["shipping_minor"]), 0);
}

#[test]
fn an_explicit_rate_controls_shipping_discounts_and_gift_card_tender_only_while_offered() {
    let d = json!({ "id": "fs", "method": "code", "code": "FREE", "kind": "free_shipping", "class": "shipping",
        "max_shipping_minor": "500", "combines_with": { "product": true, "order": true } });
    let mut r = request(vec![line("a", 1, 3000)], &["FREE"], vec![d]);
    r["destination"] = json!({ "country": "CA" });
    r["shipping"] = json!({
        "selected_id": "overnight",
        "zones": [zone("z", &["CA"], &[], vec![rate("ground", "flat", 500), rate("overnight", "flat", 1500)])],
        "pickup": [rate("store", "pickup", 0)]
    });
    r["gift_cards"] = json!([{ "id": "gift", "balance_minor": "4000" }]);
    let chosen = ok(&r);
    assert_eq!(chosen["shipping"]["selected_id"], "overnight");
    assert_eq!(minor(&chosen["shipping_minor"]), 1500);
    assert_eq!(minor(&chosen["shipping_discount_minor"]), 0);
    assert_eq!(minor(&chosen["payable_minor"]), 500);
    r["shipping"]["selected_id"] = json!("store");
    assert_eq!(ok(&r)["shipping"]["selected_id"], "store");
    r["shipping"]["selected_id"] = json!("overnight");
    r["shipping"]["zones"][0]["rates"][1]["min_subtotal_minor"] = json!("4000");
    let changed = ok(&r);
    assert_eq!(changed["shipping"]["selected_id"], "ground");
    assert_eq!(minor(&changed["shipping_discount_minor"]), 500);
    assert_eq!(minor(&changed["payable_minor"]), 0);
    r["destination"] = json!(null);
    assert_eq!(ok(&r)["shipping"]["selected_id"], "store");
    r["shipping"]["pickup"] = json!([]);
    assert_eq!(ok(&r)["shipping"]["covered"], false);
}

#[test]
fn capped_shipping_must_not_displace_a_coupon_when_the_selected_rate_is_too_expensive() {
    let ship = json!({ "id": "fs", "method": "code", "code": "SHIP", "kind": "free_shipping",
        "class": "shipping", "max_shipping_minor": "1000", "combines_with": {} });
    let mut r = request(vec![line("a", 1, 10000)], &["SHIP", "SAVE"], vec![ship, fixed("SAVE", 700, "USD")]);
    r["destination"] = json!({ "country": "US" });
    r["shipping"] = json!({ "selected_id": "rush",
        "zones": [zone("us", &["US"], &[], vec![rate("ground", "flat", 400), rate("rush", "flat", 2000)])] });
    let out = ok(&r);
    assert_eq!(minor(&out["discount_minor"]), 700);
    assert_eq!(out["discounts"][0]["applicable"], false);
    assert_eq!(minor(&out["total_minor"]), 11300);
    r["discounts"][0]["max_shipping_minor"] = json!("2000");
    let covered = ok(&r);
    assert_eq!(minor(&covered["discount_minor"]), 0);
    assert_eq!(minor(&covered["shipping_discount_minor"]), 2000);
    assert_eq!(minor(&covered["total_minor"]), 10000);
}

#[test]
fn shipping_eligibility_is_checked_after_the_order_discount_changes_the_rate() {
    let ship = json!({ "id": "fs", "method": "automatic", "kind": "free_shipping",
        "class": "shipping", "max_shipping_minor": "500", "combines_with": { "order": true } });
    let mut r = request(vec![line("a", 1, 10000)], &["SAVE"], vec![ship, fixed("SAVE", 700, "USD")]);
    r["destination"] = json!({ "country": "US" });
    let mut ground = rate("ground", "flat", 400);
    ground["free_over_minor"] = json!("9500");
    r["shipping"] = json!({ "selected_id": "ground", "zones": [zone("us", &["US"], &[], vec![ground])] });
    let out = ok(&r);
    assert_eq!(minor(&out["shipping_discount_minor"]), 400);
    assert_eq!(minor(&out["total_minor"]), 9300);
    r["shipping"]["zones"][0]["rates"][0]["amount_minor"] = json!("600");
    let expensive = ok(&r);
    assert_eq!(expensive["discounts"][1]["applicable"], false);
    assert_eq!(minor(&expensive["total_minor"]), 9900);
}

#[test]
fn free_shipping_discounts_respect_their_ceiling() {
    let d = json!({ "id": "fs", "method": "code", "code": "SHIPFREE", "kind": "free_shipping", "class": "shipping",
      "max_shipping_minor": "1000", "combines_with": { "product": true, "order": true } });
    let cfg = json!({ "zones": [zone("z", &["US"], &[], vec![rate("std", "flat", 900), rate("express", "flat", 2500)])] });
    let mut r = request(vec![line("a", 1, 3000)], &["SHIPFREE"], vec![d]);
    r["shipping"] = cfg;
    r["destination"] = json!({ "country": "US" });
    let out = ok(&r);
    let options = out["shipping"]["options"].as_array().unwrap();
    assert_eq!(options[0]["id"], "express");
    assert_eq!(minor(&options[0]["discounted_minor"]), 2500);
    assert_eq!(minor(&options[1]["discounted_minor"]), 0);
    assert_eq!(minor(&out["shipping_discount_minor"]), 900);
    assert_eq!(minor(&out["discounts"][0]["shipping_amount_minor"]), 900);
    assert_eq!(minor(&out["discount_minor"]), 0, "a shipping discount is not an item discount");
}

#[test]
fn free_shipping_needs_something_to_ship() {
    let d = json!({ "id": "fs", "method": "automatic", "title": "Free", "kind": "free_shipping", "class": "shipping", "combines_with": {} });
    let mut a = line("a", 1, 1000);
    a["requires_shipping"] = json!(false);
    assert_eq!(ok(&request(vec![a], &[], vec![d]))["discounts"][0]["reason"], "DISCOUNT_NO_ENTITLED_SHIPPING_LINES");
}

#[test]
fn tax_is_zero_unless_stripe_tax_reports_it() {
    let mut r = request(vec![line("a", 1, 1000)], &[], vec![]);
    assert_eq!(minor(&ok(&r)["tax_minor"]), 0);
    r["tax"] = json!({ "mode": "stripe" });
    let out = ok(&r);
    assert_eq!(out["tax"]["pending"], true);
    assert_eq!(minor(&out["total_minor"]), 1000);
    r["tax"] = json!({ "mode": "stripe", "stripe": { "amount_minor": 130, "lines": [{ "title": "GST", "amount_minor": "50" }, { "title": "PST", "amount_minor": "80" }] } });
    let out = ok(&r);
    assert_eq!(out["tax"]["pending"], false);
    assert_eq!(minor(&out["total_minor"]), 1130);
    r["tax"]["stripe"]["lines"][0]["amount_minor"] = json!("51");
    assert_eq!(run(&r)["error"]["code"], "TAX_MISMATCH");
}

#[test]
fn bad_input_is_an_error_not_a_trap() {
    assert_eq!(run(&json!({ "nope": 1 }))["error"]["code"], "INVALID_REQUEST");
    assert_eq!(run(&request(vec![line("a", -1, 100)], &[], vec![]))["error"]["code"], "NEGATIVE_AMOUNT");
    let big = request(vec![line("a", 2_147_483_647, 9_000_000_000_000_000_000)], &[], vec![]);
    assert_eq!(run(&big)["error"]["code"], "OVERFLOW");
}

// ---- gift cards -----------------------------------------------------------------------------------------------------

fn with_cards(mut req: serde_json::Value, cards: &[(&str, i64)]) -> serde_json::Value {
    req["gift_cards"] = json!(cards.iter().map(|(id, balance)| json!({ "id": id, "balance_minor": balance.to_string() })).collect::<Vec<_>>());
    req
}

#[test]
fn a_gift_card_pays_after_discounts_shipping_and_tax_and_leaves_the_total_alone() {
    // Items 2501 - 250 (10 percent) = 2251, shipping 500, tax 300: the total is 3051.
    let mut req = request(legacy_lines(), &["SAVE10"], vec![percent("SAVE10", 1000)]);
    req["shipping"] = json!({ "fallback_flat_minor": "500" });
    req["tax"] = json!({ "mode": "stripe", "stripe": { "amount_minor": "300" } });
    let before = ok(&req);
    assert_eq!(minor(&before["total_minor"]), 3051);
    assert_eq!(minor(&before["gift_card_minor"]), 0);
    assert_eq!(minor(&before["payable_minor"]), 3051);
    assert_eq!(before["gift_cards"], json!([]));

    let out = ok(&with_cards(req, &[("g1", 1000)]));
    assert_eq!(minor(&out["total_minor"]), 3051, "a card is a payment, so the total does not move");
    assert_eq!(minor(&out["gift_card_minor"]), 1000);
    assert_eq!(minor(&out["payable_minor"]), 2051);
    assert_eq!(minor(&out["gift_cards"][0]["applied_minor"]), 1000);
    assert_eq!(minor(&out["gift_cards"][0]["balance_after_minor"]), 0);
    assert_eq!(minor(&out["discount_minor"]), 250, "and neither does a discount");
}

#[test]
fn cards_pay_in_the_order_entered_and_never_more_than_is_due() {
    let req = request(vec![line("a", 1, 1000)], &[], vec![]);
    let out = ok(&with_cards(req, &[("small", 300), ("big", 5000), ("late", 700)]));
    let applied: Vec<i64> = out["gift_cards"].as_array().unwrap().iter().map(|c| minor(&c["applied_minor"])).collect();
    let left: Vec<i64> = out["gift_cards"].as_array().unwrap().iter().map(|c| minor(&c["balance_after_minor"])).collect();
    assert_eq!(applied, [300, 700, 0]);
    assert_eq!(left, [0, 4300, 700]);
    assert_eq!(minor(&out["gift_card_minor"]), 1000);
    assert_eq!(minor(&out["payable_minor"]), 0);
}

#[test]
fn a_card_on_an_empty_or_free_cart_pays_nothing_and_a_pending_tax_is_not_guessed() {
    let out = ok(&with_cards(request(vec![], &[], vec![]), &[("g", 500)]));
    assert_eq!((minor(&out["gift_card_minor"]), minor(&out["payable_minor"])), (0, 0));
    assert_eq!(minor(&out["gift_cards"][0]["balance_after_minor"]), 500);

    let mut req = request(vec![line("a", 1, 1000)], &[], vec![]);
    req["tax"] = json!({ "mode": "stripe" });
    let out = ok(&with_cards(req, &[("g", 5000)]));
    assert_eq!(out["tax"]["pending"], true);
    assert_eq!(minor(&out["gift_card_minor"]), 1000, "the card pays what is known; the tax comes on top when Stripe reports it");
}

fn gift_card_line(id: &str, quantity: i64, unit: i64) -> serde_json::Value {
    let mut l = line(id, quantity, unit);
    l["gift_card"] = json!(true);
    l["requires_shipping"] = json!(false);
    l
}

#[test]
fn a_discount_never_takes_anything_off_a_gift_card_line() {
    // Shopify sells a gift card at its face value: no code, no automatic discount and no product discount lowers its price.
    let out = ok(&request(vec![gift_card_line("card", 1, 10_000)], &["SAVE20"], vec![percent("SAVE20", 2000)]));
    assert_eq!(minor(&out["discount_minor"]), 0);
    assert_eq!(minor(&out["total_minor"]), 10_000);
    assert_eq!(out["discounts"][0]["applicable"], false);
    assert_eq!(out["discounts"][0]["reason"], "DISCOUNT_NO_ENTITLED_LINE_ITEMS");

    let mut on_product = percent("CARD50", 5000);
    on_product["class"] = json!("product");
    on_product["applies_to"] = json!("products");
    on_product["product_ids"] = json!(["p-card"]);
    on_product["method"] = json!("automatic");
    let out = ok(&request(vec![gift_card_line("card", 2, 2500)], &[], vec![on_product]));
    assert_eq!(minor(&out["discount_minor"]), 0);
    assert_eq!(out["lines"][0]["allocations"], json!([]));
}

#[test]
fn in_a_mixed_cart_the_discount_falls_on_the_other_lines_only() {
    // A 20 percent order discount on a 100.00 card and a 20.00 tee takes 4.00, all of it from the tee.
    let out = ok(&request(vec![gift_card_line("card", 1, 10_000), line("tee", 1, 2000)], &["SAVE20"], vec![percent("SAVE20", 2000)]));
    assert_eq!(minor(&out["discount_minor"]), 400);
    assert_eq!(out["lines"][0]["allocations"], json!([]));
    assert_eq!(minor(&out["lines"][0]["total_minor"]), 10_000);
    assert_eq!(minor(&out["lines"][1]["total_minor"]), 1600);
    // A minimum purchase counts what the discount can apply to: the card does not lift the tee over it.
    let mut d = percent("SAVE20", 2000);
    d["minimum_subtotal_minor"] = json!("5000");
    let out = ok(&request(vec![gift_card_line("card", 1, 10_000), line("tee", 1, 2000)], &["SAVE20"], vec![d]));
    assert_eq!(out["discounts"][0]["reason"], "DISCOUNT_PURCHASE_NOT_IN_RANGE");
}

#[test]
fn a_gift_card_does_not_pay_for_a_gift_card() {
    // Card 100.00 and tee 20.00, paid with a card holding 500.00: the card pays the tee only, and 100.00 is left to pay.
    let req = request(vec![gift_card_line("card", 1, 10_000), line("tee", 1, 2000)], &[], vec![]);
    let out = ok(&with_cards(req, &[("g", 50_000)]));
    assert_eq!(minor(&out["total_minor"]), 12_000);
    assert_eq!(minor(&out["gift_card_minor"]), 2000);
    assert_eq!(minor(&out["payable_minor"]), 10_000);
    assert_eq!(minor(&out["gift_cards"][0]["balance_after_minor"]), 48_000);
    // A cart of gift cards only: nothing for a card to pay.
    let out = ok(&with_cards(request(vec![gift_card_line("card", 1, 10_000)], &[], vec![]), &[("g", 50_000)]));
    assert_eq!((minor(&out["gift_card_minor"]), minor(&out["payable_minor"])), (0, 10_000));
}

#[test]
fn a_negative_balance_and_the_same_card_twice_are_refused() {
    let req = request(vec![line("a", 1, 1000)], &[], vec![]);
    assert_eq!(run(&with_cards(req.clone(), &[("g", -1)]))["error"]["code"], "NEGATIVE_AMOUNT");
    assert_eq!(run(&with_cards(req, &[("g", 100), ("g", 100)]))["error"]["code"], "DUPLICATE_GIFT_CARD");
}

fn non_discountable_line(id: &str, quantity: i64, unit: i64) -> serde_json::Value {
    let mut l = line(id, quantity, unit);
    l["discountable"] = json!(false);
    l
}

#[test]
fn non_discountable_lines_are_excluded_from_all_built_in_discounts() {
    // Order percentage code on only a non-discountable line: rejected as no entitled items.
    let out = ok(&request(vec![non_discountable_line("addon", 1, 4000)], &["SAVE20"], vec![percent("SAVE20", 2000)]));
    assert_eq!(minor(&out["discount_minor"]), 0);
    assert_eq!(minor(&out["total_minor"]), 4000);
    assert_eq!(out["discounts"][0]["applicable"], false);
    assert_eq!(out["discounts"][0]["reason"], "DISCOUNT_NO_ENTITLED_LINE_ITEMS");

    // Product automatic discount explicitly targeting the non-discountable product: still excluded.
    let mut on_product = percent("ADDON50", 5000);
    on_product["class"] = json!("product");
    on_product["applies_to"] = json!("products");
    on_product["product_ids"] = json!(["p-addon"]);
    on_product["method"] = json!("automatic");
    let out = ok(&request(vec![non_discountable_line("addon", 2, 2500)], &[], vec![on_product]));
    assert_eq!(minor(&out["discount_minor"]), 0);
    assert_eq!(out["lines"][0]["allocations"], json!([]));

    // Mixed cart with order percentage code: discount falls ONLY on the discountable line.
    let out = ok(&request(
        vec![non_discountable_line("addon", 1, 4000), line("book", 1, 2000)],
        &["SAVE20"],
        vec![percent("SAVE20", 2000)],
    ));
    assert_eq!(minor(&out["discount_minor"]), 400);
    assert_eq!(minor(&out["lines"][0]["total_minor"]), 4000);
    assert_eq!(out["lines"][0]["allocations"], json!([]));
    assert_eq!(minor(&out["lines"][1]["total_minor"]), 1600);

    // Mixed cart with fixed-amount code larger than the discountable line: capped to the discountable line only.
    let out = ok(&request(
        vec![non_discountable_line("addon", 1, 4000), line("book", 1, 2000)],
        &["OFF50"],
        vec![fixed("OFF50", 5000, "USD")],
    ));
    assert_eq!(minor(&out["discount_minor"]), 2000);
    assert_eq!(minor(&out["lines"][0]["total_minor"]), 4000);
    assert_eq!(minor(&out["lines"][1]["total_minor"]), 0);

    // Buy-X-Get-Y automatic discount: non-discountable line cannot qualify as buy or get unit.
    let bogo = json!({
        "id": "bogo", "method": "automatic", "title": "BOGO", "kind": "buy_x_get_y", "class": "product",
        "buy_quantity": 1, "get_quantity": 1, "basis_points": 10_000, "combines_with": {}
    });
    let out = ok(&request(vec![non_discountable_line("addon", 2, 1000), line("book", 1, 2000)], &[], vec![bogo]));
    assert_eq!(minor(&out["discount_minor"]), 0);

    // Minimum subtotal counts only eligible discountable lines.
    let mut min_code = percent("SAVE20", 2000);
    min_code["minimum_subtotal_minor"] = json!("5000");
    let out = ok(&request(
        vec![non_discountable_line("addon", 1, 4000), line("book", 1, 2000)],
        &["SAVE20"],
        vec![min_code],
    ));
    assert_eq!(out["discounts"][0]["reason"], "DISCOUNT_PURCHASE_NOT_IN_RANGE");

    // Unlike gift cards, a gift card tender MAY pay for a non-discountable regular product.
    let out = ok(&with_cards(
        request(vec![non_discountable_line("addon", 1, 4000)], &[], vec![]),
        &[("g", 5000)],
    ));
    assert_eq!(minor(&out["gift_card_minor"]), 4000);
    assert_eq!(minor(&out["payable_minor"]), 0);

    // Free shipping threshold alignment between judge() and apply_discounts():
    // a non-discountable physical product counts toward free-shipping subtotal/quantity minimums
    // while its own item price remains undiscounted.
    let fs = json!({
        "id": "fs", "method": "code", "code": "SHIP50", "kind": "free_shipping", "class": "shipping",
        "minimum_subtotal_minor": "5000", "minimum_quantity": 2,
        "combines_with": { "product": true, "order": true, "shipping": false }
    });
    let mut fs_req = request(
        vec![non_discountable_line("addon", 1, 4000), line("book", 1, 2000)],
        &["SHIP50"],
        vec![fs.clone()],
    );
    fs_req["shipping"] = json!({ "fallback_flat_minor": "900" });
    let out = ok(&fs_req);
    assert_eq!(out["discounts"][0]["applicable"], true);
    assert_eq!(minor(&out["shipping_discount_minor"]), 900);
    assert_eq!(minor(&out["shipping_minor"]), 0);
    assert_eq!(minor(&out["discount_minor"]), 0);

    // And when a combined order discount drops the post-discount cart total below the free-shipping threshold,
    // apply_discounts() still rejects free shipping cleanly.
    let mut order_off = percent("SAVE20", 2000);
    order_off["combines_with"] = json!({ "product": true, "order": true, "shipping": true });
    let mut fs_drop = json!({
        "id": "fs", "method": "code", "code": "SHIP58", "kind": "free_shipping", "class": "shipping",
        "minimum_subtotal_minor": "5800",
        "combines_with": { "product": true, "order": true, "shipping": false }
    });
    let mut drop_req = request(
        vec![non_discountable_line("addon", 1, 4000), line("book", 1, 2000)],
        &["SAVE20", "SHIP58"],
        vec![order_off, fs_drop.take()],
    );
    drop_req["shipping"] = json!({ "fallback_flat_minor": "900" });
    let out = ok(&drop_req);
    assert_eq!(minor(&out["discount_minor"]), 400); // 20% of 2000 only -> item_total 5600 < 5800
    assert_eq!(out["discounts"][1]["applicable"], false);
    assert_eq!(out["discounts"][1]["reason"], "DISCOUNT_PURCHASE_NOT_IN_RANGE");
    assert_eq!(minor(&out["shipping_discount_minor"]), 0);
}

#[test]
fn compact_cart_frames_errors_and_responses_larger_or_smaller_than_the_request() {
    let mut req = request(vec![line("a", 1, 500)], &[], vec![]);
    let small = serde_json::to_vec(&req).unwrap();
    req["extra"] = json!("x".repeat(4096));
    let large = serde_json::to_vec(&req).unwrap();
    let call = |input: &[u8]| {
        // Supply exactly the allocation the ABI takes ownership of, then free only the response.
        let ptr = pricing::alloc(input.len());
        unsafe {
            std::ptr::copy_nonoverlapping(input.as_ptr(), ptr, input.len());
            let response = pricing::price_cart(ptr, input.len());
            let size = response.cast::<u32>().read_unaligned().to_le() as usize;
            let body = std::slice::from_raw_parts(response.add(4), size).to_vec();
            pricing::dealloc(response, 4 + size);
            body
        }
    };
    let body = call(&small);
    assert!(body.len() > small.len() && body.len() < large.len());
    assert_eq!(serde_json::from_slice::<serde_json::Value>(&body).unwrap()[1], "USD");
    let error: serde_json::Value = serde_json::from_slice(&call(&[])).unwrap();
    assert_eq!(error["error"]["code"], "INVALID_REQUEST");
    assert_eq!(call(&large), body);
}
