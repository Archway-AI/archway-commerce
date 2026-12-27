//! Plain data in and out of the engine. Money is an integer count of minor units and travels as a decimal string,
//! so a JavaScript caller never rounds it through a double. Timestamps are Unix seconds. Nothing here reads a clock.

use serde::de::{self, Visitor};
use serde::{Deserialize, Deserializer, Serialize, Serializer};
use std::fmt;

/// A count of minor units (cents). Parsed from a decimal string or a JSON integer; written as a decimal string.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, PartialOrd, Ord)]
pub struct Minor(pub i64);

impl Serialize for Minor {
    fn serialize<S: Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        s.collect_str(&self.0)
    }
}

impl<'de> Deserialize<'de> for Minor {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        struct V;
        impl Visitor<'_> for V {
            type Value = Minor;
            fn expecting(&self, f: &mut fmt::Formatter) -> fmt::Result {
                f.write_str("an integer count of minor units, as a number or a decimal string")
            }
            fn visit_i64<E: de::Error>(self, v: i64) -> Result<Minor, E> {
                Ok(Minor(v))
            }
            fn visit_u64<E: de::Error>(self, v: u64) -> Result<Minor, E> {
                i64::try_from(v).map(Minor).map_err(|_| E::custom("amount is out of range"))
            }
            fn visit_str<E: de::Error>(self, v: &str) -> Result<Minor, E> {
                v.parse::<i64>().map(Minor).map_err(|_| E::custom("amount is not an integer"))
            }
        }
        d.deserialize_any(V)
    }
}

fn yes() -> bool {
    true
}

// ---- request ------------------------------------------------------------------------------------------------------

/// Native callers own their IDs. The JSON entry points can borrow product and collection IDs until pricing finishes.
#[derive(Clone, Debug, Deserialize)]
pub struct Request<Id = String> {
    pub currency: String,
    /// Unix seconds. Sale windows and discount windows are judged against it.
    pub now: i64,
    pub lines: Vec<Line<Id>>,
    /// Discount codes the shopper entered, in order.
    #[serde(default)]
    pub codes: Vec<String>,
    /// Every discount that could apply: the codes' definitions and the automatic ones. Definitions of codes nobody entered are ignored.
    #[serde(default)]
    pub discounts: Vec<Discount<Id>>,
    #[serde(default)]
    pub customer: Customer,
    #[serde(default)]
    pub destination: Option<Destination>,
    /// `None`: shipping is not priced (the response has no shipping).
    #[serde(default)]
    pub shipping: Option<ShippingConfig>,
    #[serde(default)]
    pub tax: TaxInput,
    /// Gift cards on the cart, in the order the shopper entered them. Each pays what it can of the total, after tax and shipping.
    #[serde(default)]
    pub gift_cards: Vec<GiftCard>,
}

/// A gift card with money on it. The engine only spends the balance it is told about; it never reads or changes the card itself.
#[derive(Clone, Debug, Deserialize)]
pub struct GiftCard {
    pub id: String,
    pub balance_minor: Minor,
}

#[derive(Clone, Debug, Deserialize)]
pub struct Line<Id = String> {
    pub id: String,
    pub quantity: i64,
    /// The list price of one unit.
    pub unit_minor: Minor,
    #[serde(default)]
    pub compare_at_minor: Option<Minor>,
    #[serde(default)]
    pub product_id: Id,
    #[serde(default)]
    pub collection_ids: Vec<Id>,
    #[serde(default = "yes")]
    pub requires_shipping: bool,
    #[serde(default)]
    pub weight_grams: i64,
    /// Scheduled sale prices of this line's variant.
    #[serde(default)]
    pub scheduled: Vec<ScheduledPrice>,
    /// The line sells a gift card. As on Shopify, no discount applies to it and no gift card pays for it: it is sold at its face value, in money.
    #[serde(default)]
    pub gift_card: bool,
    /// When false, built-in order-level and line-level discounts exclude this line (defaults to true when omitted).
    #[serde(default = "yes")]
    pub discountable: bool,
}

#[derive(Clone, Debug, Deserialize)]
pub struct ScheduledPrice {
    pub price_minor: Minor,
    pub starts_at: i64,
    #[serde(default)]
    pub ends_at: Option<i64>,
}

#[derive(Clone, Debug, Default, Deserialize)]
pub struct Customer {
    #[serde(default)]
    pub id: Option<String>,
    /// Ids of the discounts this customer has already used on an earlier order.
    #[serde(default)]
    pub used_discount_ids: Vec<String>,
}

#[derive(Clone, Debug, Deserialize)]
pub struct Destination {
    pub country: String,
    /// A province or state code, with or without the country prefix ("CA" or "US-CA").
    #[serde(default)]
    pub region: Option<String>,
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum Method {
    Code,
    Automatic,
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum Kind {
    Percentage,
    FixedAmount,
    BuyXGetY,
    FreeShipping,
}

/// Shopify's combination classes. Product discounts work on lines, order discounts on the whole order, shipping discounts on shipping.
#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq, PartialOrd, Ord)]
#[serde(rename_all = "snake_case")]
pub enum Class {
    Product,
    Order,
    Shipping,
}

#[derive(Clone, Copy, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum Scope {
    #[default]
    All,
    Products,
    Collections,
}

#[derive(Clone, Copy, Debug, Default, Deserialize)]
pub struct Combines {
    #[serde(default)]
    pub product: bool,
    #[serde(default)]
    pub order: bool,
    #[serde(default)]
    pub shipping: bool,
}

impl Combines {
    pub fn with(&self, class: Class) -> bool {
        match class {
            Class::Product => self.product,
            Class::Order => self.order,
            Class::Shipping => self.shipping,
        }
    }
}

#[derive(Clone, Debug, Deserialize)]
pub struct Discount<Id = String> {
    pub id: String,
    #[serde(default)]
    pub title: String,
    pub method: Method,
    #[serde(default)]
    pub code: Option<String>,
    pub kind: Kind,
    pub class: Class,
    #[serde(default)]
    pub combines_with: Combines,
    /// Percentage discounts, and the discounted share of the "get" items of a buy X get Y discount: 1 to 10000.
    #[serde(default)]
    pub basis_points: i64,
    #[serde(default)]
    pub amount_minor: Option<Minor>,
    #[serde(default)]
    pub currency: Option<String>,
    #[serde(default)]
    pub applies_to: Scope,
    #[serde(default)]
    pub product_ids: Vec<Id>,
    #[serde(default)]
    pub collection_ids: Vec<Id>,
    /// Empty: every customer.
    #[serde(default)]
    pub customer_ids: Vec<String>,
    #[serde(default)]
    pub minimum_subtotal_minor: Option<Minor>,
    #[serde(default)]
    pub minimum_quantity: i64,
    #[serde(default)]
    pub once_per_customer: bool,
    #[serde(default)]
    pub usage_limit: Option<i64>,
    #[serde(default)]
    pub used_count: i64,
    #[serde(default = "yes")]
    pub active: bool,
    #[serde(default)]
    pub starts_at: Option<i64>,
    #[serde(default)]
    pub ends_at: Option<i64>,
    /// Buy X get Y: the quantity the shopper buys, the quantity they get, and which items those are.
    #[serde(default)]
    pub buy_quantity: i64,
    #[serde(default)]
    pub get_quantity: i64,
    #[serde(default)]
    pub get_applies_to: Scope,
    #[serde(default)]
    pub get_product_ids: Vec<Id>,
    #[serde(default)]
    pub get_collection_ids: Vec<Id>,
    /// Free shipping: only rates up to this amount are free. `None`: every rate.
    #[serde(default)]
    pub max_shipping_minor: Option<Minor>,
    /// The destination countries the discount covers (ISO 3166 alpha-2, any case). Absent, `null` or empty: every destination.
    #[serde(default)]
    pub countries: Option<Vec<String>>,
}

#[derive(Clone, Debug, Default, Deserialize)]
pub struct ShippingConfig {
    #[serde(default)]
    pub zones: Vec<Zone>,
    /// Local pickup rates: offered whatever the destination.
    #[serde(default)]
    pub pickup: Vec<Rate>,
    /// Used when no zone is configured: one flat rate for every destination.
    #[serde(default)]
    pub fallback_flat_minor: Minor,
    /// Prefer this rate only if it is still offered at the final subtotal.
    #[serde(default)]
    pub selected_id: Option<String>,
    /// Applied after zone matching, including synthetic flat rates and pickup.
    #[serde(default)]
    pub hidden_ids: std::collections::BTreeSet<String>,
}

#[derive(Clone, Debug, Deserialize)]
pub struct Zone {
    pub id: String,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub position: i64,
    /// ISO country codes, or "*" for the rest of the world.
    pub countries: Vec<String>,
    /// ISO 3166-2 codes ("US-CA"). Empty: the zone covers its whole countries.
    #[serde(default)]
    pub regions: Vec<String>,
    #[serde(default)]
    pub rates: Vec<Rate>,
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum RateKind {
    Flat,
    Weight,
    Price,
    Pickup,
}

#[derive(Clone, Debug, Deserialize)]
pub struct Rate {
    pub id: String,
    pub name: String,
    pub kind: RateKind,
    pub amount_minor: Minor,
    #[serde(default)]
    pub position: i64,
    #[serde(default)]
    pub min_weight_grams: Option<i64>,
    #[serde(default)]
    pub max_weight_grams: Option<i64>,
    #[serde(default)]
    pub min_subtotal_minor: Option<Minor>,
    #[serde(default)]
    pub max_subtotal_minor: Option<Minor>,
    /// The rate is free when the order, after discounts, comes to at least this much.
    #[serde(default)]
    pub free_over_minor: Option<Minor>,
}

#[derive(Clone, Copy, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum TaxMode {
    /// Tax is zero and recorded as zero.
    #[default]
    None,
    /// Stripe Tax computes the tax; the engine accepts the amount Stripe reports.
    Stripe,
}

#[derive(Clone, Debug, Default, Deserialize)]
pub struct TaxInput {
    #[serde(default)]
    pub mode: TaxMode,
    /// The tax Stripe computed, once it is known (at order time). Before that the tax is pending.
    #[serde(default)]
    pub stripe: Option<StripeTax>,
    /// The unit prices and shipping rates already hold the tax (a tax-inclusive market): the tax is reported as included, not added.
    #[serde(default)]
    pub inclusive: bool,
}

#[derive(Clone, Debug, Deserialize)]
pub struct StripeTax {
    pub amount_minor: Minor,
    #[serde(default)]
    pub lines: Vec<TaxLine>,
    /// The part of `amount_minor` charged on shipping. The rest is the tax on the items.
    #[serde(default)]
    pub shipping_amount_minor: Minor,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct TaxLine {
    pub title: String,
    pub amount_minor: Minor,
    #[serde(default)]
    pub basis_points: Option<i64>,
}

// ---- response -----------------------------------------------------------------------------------------------------

#[derive(Debug, Serialize)]
#[serde(untagged)]
pub enum Output {
    Ok(Box<Response>),
    Err { error: ErrorBody },
}

#[derive(Debug, Serialize)]
pub struct ErrorBody {
    pub code: &'static str,
    pub message: String,
}

#[derive(Debug, Serialize)]
pub struct Response {
    pub engine_version: &'static str,
    pub currency: String,
    pub subtotal_minor: Minor,
    /// Discounts on items. Shipping discounts are in `shipping_discount_minor`.
    pub discount_minor: Minor,
    pub shipping_minor: Minor,
    pub shipping_discount_minor: Minor,
    /// Tax-inclusive only: the subtotal without the tax inside the items, so `subtotal_net_minor - discount_minor + shipping_net_minor + tax_minor`
    /// is the total. The discount stays on the prices shown, which hold the tax.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub subtotal_net_minor: Option<Minor>,
    /// Tax-inclusive only: shipping without the tax inside it.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub shipping_net_minor: Option<Minor>,
    /// Added on top of the items and shipping, or, when `tax.inclusive`, the part of them that is tax.
    pub tax_minor: Minor,
    /// Items after discounts, shipping and tax, before any gift card. Gift cards pay it; they do not change it.
    pub total_minor: Minor,
    /// What the gift cards take off `total_minor`: never more than it, so `payable_minor` is never below zero.
    pub gift_card_minor: Minor,
    /// What is left to pay after the gift cards: `total_minor - gift_card_minor`.
    pub payable_minor: Minor,
    pub gift_cards: Vec<GiftCardResult>,
    pub lines: Vec<LineResult>,
    pub discounts: Vec<DiscountResult>,
    pub shipping: ShippingResult,
    pub tax: TaxResult,
}

#[derive(Debug, Serialize)]
pub struct GiftCardResult {
    pub id: String,
    /// What this card pays of the total.
    pub applied_minor: Minor,
    /// What is left on the card after that.
    pub balance_after_minor: Minor,
}

#[derive(Debug, Serialize)]
pub struct LineResult {
    pub id: String,
    pub quantity: i64,
    /// The unit price charged: the sale price while a scheduled price is in force, else the list price.
    pub unit_minor: Minor,
    pub list_minor: Minor,
    pub compare_at_minor: Option<Minor>,
    pub sale_applied: bool,
    pub subtotal_minor: Minor,
    pub total_minor: Minor,
    pub allocations: Vec<Allocation>,
}

#[derive(Debug, Serialize)]
pub struct Allocation {
    pub discount_id: String,
    pub amount_minor: Minor,
}

#[derive(Debug, Serialize)]
pub struct DiscountResult {
    pub id: Option<String>,
    /// The code as the shopper typed it. `None` for an automatic discount.
    pub code: Option<String>,
    pub title: String,
    pub method: Option<Method>,
    pub kind: Option<Kind>,
    pub class: Option<Class>,
    pub applicable: bool,
    pub reason: Option<&'static str>,
    /// Taken off items.
    pub amount_minor: Minor,
    /// Taken off shipping.
    pub shipping_amount_minor: Minor,
    pub basis_points: Option<i64>,
    pub value_amount_minor: Option<Minor>,
}

#[derive(Debug, Serialize)]
pub struct ShippingResult {
    /// Some line ships.
    pub required: bool,
    /// Shipping was priced for a destination and at least one rate fits it. Always true when nothing ships.
    pub covered: bool,
    pub selected_id: Option<String>,
    pub options: Vec<ShippingOption>,
}

#[derive(Debug, Serialize)]
pub struct ShippingOption {
    pub id: String,
    pub title: String,
    pub kind: RateKind,
    /// Before shipping discounts.
    pub amount_minor: Minor,
    pub discounted_minor: Minor,
    pub free: bool,
}

#[derive(Debug, Serialize)]
pub struct TaxResult {
    pub mode: TaxMode,
    /// Stripe Tax is on and has not reported the tax yet: the total leaves it out, unless the prices include it.
    pub pending: bool,
    /// The prices include the tax: `tax_minor` is part of the total, not added to it.
    #[serde(skip_serializing_if = "is_false")]
    pub inclusive: bool,
    pub lines: Vec<TaxLine>,
}

fn is_false(value: &bool) -> bool {
    !value
}
