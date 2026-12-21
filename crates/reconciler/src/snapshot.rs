//! The snapshot (input), version 1, parsed at the boundary into typed sets.
//!
//! Everything past `parse` trusts these types: currencies are valid codes, merchants are non-empty, amounts are
//! non-negative integers, and every id names one record.

use serde::de::IgnoredAny;
use serde::{Deserialize, Serialize, Serializer};
use std::collections::{BTreeMap, BTreeSet};
use std::fmt;

/// Why a snapshot was refused. The binary prints it on stderr and exits 3.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BadSnapshot(pub String);

impl fmt::Display for BadSnapshot {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "bad snapshot: {}", self.0)
    }
}

impl std::error::Error for BadSnapshot {}

/// An ISO 4217 code: exactly three ASCII uppercase letters.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Deserialize)]
#[serde(try_from = "String")]
pub struct Currency(String);

impl TryFrom<String> for Currency {
    type Error = String;
    fn try_from(s: String) -> Result<Self, String> {
        if s.len() == 3 && s.bytes().all(|b| b.is_ascii_uppercase()) {
            Ok(Currency(s))
        } else {
            Err(format!("currency {s:?} is not three uppercase letters"))
        }
    }
}

impl Currency {
    pub fn as_str(&self) -> &str {
        &self.0
    }

    /// Commerce and Stripe count these in different minor units, so their amounts are never compared: Stripe counts ISK and UGX in
    /// hundredths and MGA in whole units, and BHD, JOD, KWD, OMR and TND in thousandths, which Commerce stores in hundredths.
    pub fn units_differ(&self) -> bool {
        matches!(self.as_str(), "ISK" | "UGX" | "MGA" | "BHD" | "JOD" | "KWD" | "OMR" | "TND")
    }

    /// Digits after the decimal point when a person reads an amount.
    pub fn exponent(&self) -> u32 {
        const ZERO: [&str; 17] =
            ["BIF", "CLP", "DJF", "GNF", "ISK", "JPY", "KMF", "KRW", "PYG", "RWF", "UGX", "UYI", "VND", "VUV", "XAF", "XOF", "XPF"];
        if ZERO.contains(&self.as_str()) { 0 } else { 2 }
    }
}

impl Serialize for Currency {
    fn serialize<S: Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        s.serialize_str(&self.0)
    }
}

/// A merchant (organization) id: any non-empty string.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Deserialize)]
#[serde(try_from = "String")]
pub struct Merchant(String);

impl TryFrom<String> for Merchant {
    type Error = &'static str;
    fn try_from(s: String) -> Result<Self, &'static str> {
        if s.is_empty() { Err("merchant is empty") } else { Ok(Merchant(s)) }
    }
}

impl Merchant {
    pub fn as_str(&self) -> &str {
        &self.0
    }
}

impl Serialize for Merchant {
    fn serialize<S: Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        s.serialize_str(&self.0)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Source {
    StoredEvent,
    ProviderExport,
}

/// Declared from most to least settled: one payment intent's charges take the first status any of them has.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum PaymentStatus {
    Succeeded,
    Pending,
    Failed,
    Canceled,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ProviderRefundStatus {
    Succeeded,
    Pending,
    Failed,
    Canceled,
    RequiresAction,
}

/// Status of a Commerce payment transaction or refund.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum CommerceStatus {
    Pending,
    Succeeded,
    Failed,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum TransactionKind {
    Authorization,
    Capture,
    Sale,
    Void,
    Refund,
    Dispute,
    Manual,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum TransactionProvider {
    Stripe,
    GiftCard,
    Manual,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Tender {
    Stripe,
    GiftCard,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ProviderPayment {
    pub id: String,
    pub merchant: Merchant,
    pub currency: Currency,
    pub captured_minor: u64,
    pub status: PaymentStatus,
    pub source: Source,
    /// Unix seconds. Required in a listing that states a period.
    #[serde(default)]
    pub created: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ProviderRefund {
    pub id: String,
    pub merchant: Merchant,
    pub payment_id: String,
    pub currency: Currency,
    pub amount_minor: u64,
    pub status: ProviderRefundStatus,
    pub source: Source,
    /// Unix seconds. Required in a listing that states a period.
    #[serde(default)]
    pub created: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Order {
    pub id: String,
    pub merchant: Merchant,
    pub number: u64,
    pub currency: Currency,
    pub total_minor: u64,
    /// Not compared in v1: captured and refunded totals on the order are an internal Commerce invariant, not provider agreement.
    pub captured_minor: u64,
    /// Not compared in v1, for the same reason as `captured_minor`.
    pub refunded_minor: u64,
    pub payment_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PaymentTransaction {
    pub id: String,
    pub merchant: Merchant,
    pub order_id: String,
    pub kind: TransactionKind,
    pub status: CommerceStatus,
    pub provider: TransactionProvider,
    pub amount_minor: u64,
    pub currency: Currency,
    pub provider_object_id: String,
    pub payment_id: Option<String>,
    /// Unix seconds. Required when the provider listing states a period.
    #[serde(default)]
    pub created: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CommerceRefund {
    pub id: String,
    pub merchant: Merchant,
    pub order_id: String,
    pub amount_minor: u64,
    pub status: CommerceStatus,
    pub provider_refund_id: Option<String>,
    pub payment_id: Option<String>,
    pub tender: Tender,
    /// Unix seconds. Required when the provider listing states a period.
    #[serde(default)]
    pub created: Option<u64>,
}

/// The time a provider listing covers, in Unix seconds: `start <= created < end`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Period {
    pub start: u64,
    pub end: u64,
}

impl Period {
    pub fn contains(&self, created: Option<u64>) -> bool {
        created.is_some_and(|c| self.start <= c && c < self.end)
    }
}

/// One provider record after the two sources were merged. Only a record in Stripe's own listing is compared: Commerce's stored copy
/// of a webhook is what Commerce booked from, so agreeing with it proves nothing.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Sourced<T> {
    /// In the provider export. `disagreeing_stored_event` is Commerce's stored copy when it says something else.
    Listed { record: T, disagreeing_stored_event: Option<T> },
    /// Only in Commerce's stored copy of a webhook: never compared.
    StoredEventOnly(T),
}

impl<T> Sourced<T> {
    pub fn record(&self) -> &T {
        match self {
            Sourced::Listed { record, .. } | Sourced::StoredEventOnly(record) => record,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum UnattributedSet {
    Payments,
    Refunds,
}

/// A charge or refund in Stripe's listing that moved money and whose shop could not be told, so it is in neither `payments` nor `refunds`.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Unattributed {
    pub set: UnattributedSet,
    pub id: String,
    /// For a charge, the payment it belongs to.
    #[serde(default)]
    pub payment_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProviderSet {
    /// The shops the listing covers. A shop it does not name is not comparable.
    pub merchants: BTreeSet<Merchant>,
    /// The time the listing covers. None: all time.
    pub period: Option<Period>,
    pub payments: BTreeMap<String, Sourced<ProviderPayment>>,
    pub refunds: BTreeMap<String, Sourced<ProviderRefund>>,
    pub unattributed: BTreeSet<Unattributed>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CommerceSet {
    pub merchants: BTreeSet<Merchant>,
    pub orders: BTreeMap<String, Order>,
    pub payment_transactions: BTreeMap<String, PaymentTransaction>,
    pub refunds: BTreeMap<String, CommerceRefund>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Snapshot {
    pub provider: Option<ProviderSet>,
    pub commerce: Option<CommerceSet>,
    /// Money ledger entries are reserved (draft PR #136). Their presence is reported; they are not compared.
    pub ledger_present: bool,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct RawSnapshot {
    format: String,
    version: u64,
    provider: Option<RawProvider>,
    commerce: Option<RawCommerce>,
    ledger: Option<IgnoredAny>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct RawProvider {
    name: ProviderName,
    merchants: Vec<Merchant>,
    #[serde(default)]
    period: Option<Period>,
    payments: Vec<ProviderPayment>,
    refunds: Vec<ProviderRefund>,
    #[serde(default)]
    unattributed: Vec<Unattributed>,
}

#[derive(Deserialize)]
#[serde(rename_all = "snake_case")]
enum ProviderName {
    Stripe,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct RawCommerce {
    merchants: Vec<Merchant>,
    orders: Vec<Order>,
    payment_transactions: Vec<PaymentTransaction>,
    refunds: Vec<CommerceRefund>,
}

pub const SNAPSHOT_FORMAT: &str = "archway-reconciler-snapshot";

/// Parse snapshot JSON into typed sets. Any malformed, unknown or self-contradicting input is a `BadSnapshot`.
pub fn parse(input: &[u8]) -> Result<Snapshot, BadSnapshot> {
    let raw: RawSnapshot = serde_json::from_slice(input).map_err(|e| BadSnapshot(e.to_string()))?;
    if raw.format != SNAPSHOT_FORMAT {
        return Err(BadSnapshot(format!("format {:?} is not {SNAPSHOT_FORMAT:?}", raw.format)));
    }
    if raw.version != 1 {
        return Err(BadSnapshot(format!("version {} is not supported (expected 1)", raw.version)));
    }
    let provider = match raw.provider {
        None => None,
        Some(p) => {
            let ProviderName::Stripe = p.name;
            if let Some(period) = p.period {
                if period.start >= period.end {
                    return Err(BadSnapshot(format!("the listing period starts at {} and ends at {}", period.start, period.end)));
                }
                let listed = p.payments.iter().filter(|r| r.source == Source::ProviderExport).map(|r| (&r.id, r.created));
                let listed = listed.chain(p.refunds.iter().filter(|r| r.source == Source::ProviderExport).map(|r| (&r.id, r.created)));
                require_created("provider record", listed)?;
            }
            Some(ProviderSet {
                merchants: p.merchants.into_iter().collect(),
                period: p.period,
                payments: merge_sources(p.payments, |r| (&r.id, r.source), |stored, listed| ProviderPayment { source: listed.source, created: listed.created, ..stored.clone() }, |id, records| combine_payments(id, records, p.period))?,
                refunds: merge_sources(p.refunds, |r| (&r.id, r.source), |stored, listed| ProviderRefund { source: listed.source, created: listed.created, ..stored.clone() }, |id, _| {
                    Err(BadSnapshot(format!("two different provider refund records from one source share id {id:?}")))
                })?,
                unattributed: p.unattributed.into_iter().collect(),
            })
        }
    };
    let commerce = match raw.commerce {
        None => None,
        Some(c) => {
            if provider.as_ref().is_some_and(|p| p.period.is_some()) {
                let rows = c.payment_transactions.iter().map(|r| (&r.id, r.created)).chain(c.refunds.iter().map(|r| (&r.id, r.created)));
                require_created("commerce record", rows)?;
            }
            Some(CommerceSet {
                merchants: c.merchants.into_iter().collect(),
                orders: by_id("order", c.orders, |r| &r.id)?,
                payment_transactions: by_id("payment transaction", c.payment_transactions, |r| &r.id)?,
                refunds: by_id("commerce refund", c.refunds, |r| &r.id)?,
            })
        }
    };
    Ok(Snapshot { provider, commerce, ledger_present: raw.ledger.is_some() })
}

/// A listing that states a period can only place a record in it by its time.
fn require_created<'a>(what: &str, mut records: impl Iterator<Item = (&'a String, Option<u64>)>) -> Result<(), BadSnapshot> {
    match records.find(|(_, created)| created.is_none()) {
        Some((id, _)) => Err(BadSnapshot(format!("the listing states a period, but {what} {id:?} has no created time"))),
        None => Ok(()),
    }
}

/// One payment intent's charges (a declined attempt and its paid retry, or several captures) as one payment: the checked sum of the
/// succeeded captures, the most settled status, the earliest time, or a succeeded capture's time outside the period when there is one:
/// the sum then holds money the period does not. They must name one merchant and one currency.
fn combine_payments(id: &str, records: Vec<ProviderPayment>, period: Option<Period>) -> Result<ProviderPayment, BadSnapshot> {
    let first = records[0].clone();
    if records.iter().any(|r| r.merchant != first.merchant || r.currency != first.currency) {
        return Err(BadSnapshot(format!("provider payment records with id {id:?} name different merchants or currencies")));
    }
    let succeeded = records.iter().filter(|r| r.status == PaymentStatus::Succeeded);
    let captured_minor = succeeded
        .map(|r| r.captured_minor)
        .try_fold(0u64, u64::checked_add)
        .ok_or_else(|| BadSnapshot(format!("the captures of provider payment {id:?} overflow")))?;
    let status = records.iter().map(|r| r.status).min().expect("at least one record");
    let outside = records.iter().filter(|r| r.status == PaymentStatus::Succeeded && period.is_some_and(|p| !p.contains(r.created))).filter_map(|r| r.created).min();
    let created = outside.or_else(|| records.iter().filter_map(|r| r.created).min());
    Ok(ProviderPayment { captured_minor, status, created, ..first })
}

/// Identical duplicates collapse; two different records with one id are a bad snapshot.
fn by_id<T: PartialEq>(what: &str, records: Vec<T>, id: impl Fn(&T) -> &String) -> Result<BTreeMap<String, T>, BadSnapshot> {
    let mut out = BTreeMap::new();
    for r in records {
        let key = id(&r).clone();
        match out.get(&key) {
            Some(existing) if *existing != r => return Err(BadSnapshot(format!("two different {what} records share id {key:?}"))),
            Some(_) => {}
            None => {
                out.insert(key, r);
            }
        }
    }
    Ok(out)
}

/// Per source, identical records collapse and different records with one id go through `combine`. Across sources, a stored event
/// equal to the export apart from `source` and `created` collapses into it; one that differs is kept beside it.
fn merge_sources<T: PartialEq + Clone>(
    records: Vec<T>,
    key: impl Fn(&T) -> (&String, Source),
    as_listed: impl Fn(&T, &T) -> T,
    combine: impl Fn(&str, Vec<T>) -> Result<T, BadSnapshot>,
) -> Result<BTreeMap<String, Sourced<T>>, BadSnapshot> {
    let mut per_source: BTreeMap<(String, Source), Vec<T>> = BTreeMap::new();
    for r in records {
        let (id, source) = key(&r);
        let distinct = per_source.entry((id.clone(), source)).or_default();
        if !distinct.contains(&r) {
            distinct.push(r);
        }
    }
    let mut stored: BTreeMap<String, T> = BTreeMap::new();
    let mut listed: BTreeMap<String, T> = BTreeMap::new();
    for ((id, source), mut distinct) in per_source {
        let one = if distinct.len() == 1 { distinct.remove(0) } else { combine(&id, distinct)? };
        match source {
            Source::StoredEvent => stored.insert(id, one),
            Source::ProviderExport => listed.insert(id, one),
        };
    }
    let mut out: BTreeMap<String, Sourced<T>> = BTreeMap::new();
    for (id, record) in listed {
        let disagreeing_stored_event = stored.remove(&id).filter(|s| as_listed(s, &record) != record);
        out.insert(id, Sourced::Listed { record, disagreeing_stored_event });
    }
    for (id, record) in stored {
        out.insert(id, Sourced::StoredEventOnly(record));
    }
    Ok(out)
}
