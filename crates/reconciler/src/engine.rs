//! The comparison. Pure: a typed snapshot in, a report out.
//!
//! `agree` means Stripe's own listing confirmed Commerce's money: every shop of the Commerce set is covered by the listing,
//! something was compared, and every compared key matched. Absence of evidence is never agreement:
//! - a record held only in Commerce's stored copy of a Stripe webhook (`stored_event`) is not comparable;
//! - a shop the listing does not cover is not comparable, and so is a covered shop where nothing was compared;
//! - a key with a record outside the listing's period is not comparable;
//! - a listed record whose shop could not be told is not comparable for every covered shop, and so is Commerce's record of it;
//! - a record Commerce holds and the listing lacks is a difference;
//! - a stored event that differs from the listing is a difference only when its key also differs between the listing and Commerce.
//!
//! Captures are keyed by Stripe payment id and refunds by Stripe refund id, both matched across merchants so that a merchant
//! mismatch is found. Orders are looked up by merchant and payment id. Order `captured_minor` and `refunded_minor` are not
//! compared in v1: they are an internal Commerce invariant, not agreement with the provider. Disputes are not compared in v1.

use crate::report::*;
use crate::snapshot::*;
use serde::Serialize;
use std::collections::{BTreeMap, BTreeSet};

/// An amount with its currency. Amounts of two currencies are never added or subtracted.
#[derive(Debug, Clone, PartialEq, Eq)]
struct Amount {
    minor: u64,
    currency: Currency,
}

/// What was found for one key, with the facts its correction needs beyond `Evidence`.
enum Finding {
    ProviderSourcesDisagree,
    MerchantDiffers { provider_merchant: Merchant, commerce_merchant: Merchant },
    CaptureCurrencyDiffers,
    CaptureDuplicated { transaction_ids: Vec<String>, extra_minor: u64 },
    CaptureAmountDiffers,
    CaptureMissingInCommerce,
    PaymentWithoutOrder,
    CaptureMissingAtProvider,
    CaptureStatusDiffers { provider_status: String },
    RefundCurrencyDiffers,
    RefundStatusDiffers { provider_status: String, commerce_status: String },
    RefundAmountDiffers,
    RefundMissingInCommerce { order_id: Option<String> },
    RefundMissingAtProvider,
    RefundPaymentDiffers { provider_payment_id: String, commerce_payment_id: String },
}

/// The facts every difference carries.
struct Evidence {
    key: String,
    merchant: Merchant,
    currency: Currency,
    operation: Operation,
    records: Vec<RecordRef>,
    /// Succeeded provider money for the key, if any.
    provider: Option<Amount>,
    /// Succeeded Commerce money for the key, if any.
    commerce: Option<Amount>,
    /// Commerce's stored copy of the provider record, when it disagrees with the listing.
    stored_event: Option<Amount>,
}

/// The one table from a finding to its code, correction text and action.
fn correction(finding: Finding, ev: &Evidence) -> (DifferenceCode, String, Action) {
    let p = show(&ev.provider);
    let c = show(&ev.commerce);
    let key = ev.key.clone();
    let p_minor = ev.provider.as_ref().map_or(0, |a| a.minor);
    let c_minor = ev.commerce.as_ref().map_or(0, |a| a.minor);
    let currencies = || (ev.provider.as_ref().map_or(ev.currency.clone(), |a| a.currency.clone()), ev.commerce.as_ref().map_or(ev.currency.clone(), |a| a.currency.clone()));
    use DifferenceCode as D;
    match finding {
        Finding::ProviderSourcesDisagree => (
            D::ProviderSourcesDisagree,
            format!("Stripe's stored event and Stripe's export disagree about this record. The export ({p}) was used for comparison. Check the record at Stripe."),
            Action::ReviewProviderSources { key },
        ),
        Finding::MerchantDiffers { provider_merchant, commerce_merchant } => (
            D::MerchantDiffers,
            "Stripe and Commerce assign this money to different merchants. Find out which merchant owns it before changing either record.".into(),
            Action::ReviewMerchant { key, provider_merchant, commerce_merchant },
        ),
        Finding::CaptureCurrencyDiffers => {
            let (provider_currency, commerce_currency) = currencies();
            (
                D::CaptureCurrencyDiffers,
                format!("Stripe captured {p} but Commerce recorded {c}. Check which currency was charged."),
                Action::ReviewCurrency { key, provider_currency, commerce_currency },
            )
        }
        Finding::CaptureDuplicated { transaction_ids, extra_minor } => (
            D::CaptureDuplicated,
            format!("Commerce recorded this capture {} times but Stripe captured {p} once. Review the extra {} in Commerce.", transaction_ids.len(), show(&Some(Amount { minor: extra_minor, currency: ev.currency.clone() }))),
            Action::ReviewDuplicateCapture { payment_id: key, transaction_ids, extra_minor },
        ),
        Finding::CaptureAmountDiffers => (
            D::CaptureAmountDiffers,
            format!("Stripe captured {p} but Commerce recorded {c}. Check the payment at Stripe and correct Commerce."),
            Action::ReviewCaptureAmount { payment_id: key, provider_minor: p_minor, commerce_minor: c_minor },
        ),
        Finding::CaptureMissingInCommerce => (
            D::CaptureMissingInCommerce,
            format!("Stripe captured {p} for an order, but Commerce has no capture for it. Check the payment at Stripe and record the capture in Commerce."),
            Action::ReviewCaptureAmount { payment_id: key, provider_minor: p_minor, commerce_minor: c_minor },
        ),
        Finding::PaymentWithoutOrder => (
            D::PaymentWithoutOrder,
            format!("Stripe captured {p}, but no Commerce order uses this payment. Match it to an order or refund it."),
            Action::MatchOrRefundPayment { payment_id: key, amount_minor: p_minor, currency: ev.currency.clone() },
        ),
        Finding::CaptureMissingAtProvider => (
            D::CaptureMissingAtProvider,
            format!("Commerce recorded a capture of {c} that Stripe does not show. Check the payment at Stripe."),
            Action::ReviewCaptureAmount { payment_id: key, provider_minor: p_minor, commerce_minor: c_minor },
        ),
        Finding::CaptureStatusDiffers { provider_status } => (
            D::CaptureStatusDiffers,
            format!("Commerce recorded a capture of {c}, but Stripe shows the payment as {provider_status}. Check the payment at Stripe."),
            Action::ReviewCaptureStatus { payment_id: key },
        ),
        Finding::RefundCurrencyDiffers => {
            let (provider_currency, commerce_currency) = currencies();
            (
                D::RefundCurrencyDiffers,
                format!("Stripe refunded {p} but Commerce recorded {c}. Check which currency was refunded."),
                Action::ReviewCurrency { key, provider_currency, commerce_currency },
            )
        }
        Finding::RefundStatusDiffers { provider_status, commerce_status } => (
            D::RefundStatusDiffers,
            format!("Stripe shows this refund as {provider_status} and Commerce shows it as {commerce_status}. Check the refund at Stripe and update Commerce."),
            Action::ReviewRefundStatus { refund_id: key, provider_status, commerce_status },
        ),
        Finding::RefundAmountDiffers => (
            D::RefundAmountDiffers,
            format!("Stripe refunded {p} but Commerce recorded {c}. Check the refund at Stripe."),
            Action::CheckRefundAtProvider { refund_id: key },
        ),
        Finding::RefundMissingInCommerce { order_id } => (
            D::RefundMissingInCommerce,
            format!("Stripe refunded {p}, but Commerce has no record of this refund. Book the refund in Commerce."),
            Action::BookProviderRefund { order_id, refund_id: key, amount_minor: p_minor, currency: ev.currency.clone() },
        ),
        Finding::RefundPaymentDiffers { provider_payment_id, commerce_payment_id } => (
            D::RefundPaymentDiffers,
            format!("Stripe made this refund of {p} from a different payment than the one Commerce booked it against. Check the refund at Stripe and correct the payment in Commerce."),
            Action::ReviewRefundPayment { refund_id: key, provider_payment_id, commerce_payment_id },
        ),
        Finding::RefundMissingAtProvider => (
            D::RefundMissingAtProvider,
            format!("Commerce recorded a refund of {c} that Stripe does not show. Check the refund at Stripe."),
            Action::CheckRefundAtProvider { refund_id: key },
        ),
    }
}

/// "25.00 CAD" from minor units and the currency's display exponent. Integer arithmetic only.
fn format_minor(minor: i128, currency: &Currency) -> String {
    let exp = currency.exponent();
    let sign = if minor < 0 { "-" } else { "" };
    let abs = minor.unsigned_abs();
    if exp == 0 {
        return format!("{sign}{abs} {}", currency.as_str());
    }
    let unit = 10u128.pow(exp);
    format!("{sign}{}.{:0width$} {}", abs / unit, abs % unit, currency.as_str(), width = exp as usize)
}

fn show(a: &Option<Amount>) -> String {
    match a {
        Some(a) => format_minor(i128::from(a.minor), &a.currency),
        None => "nothing".into(),
    }
}

fn impact_preview(ev: &Evidence, notice: &str) -> ImpactPreview {
    let op = match ev.operation {
        Operation::Capture => "Capture",
        Operation::Refund => "Refund",
    };
    let (label, other) = match &ev.stored_event {
        Some(stored) => ("Stored event", Some(stored.clone())),
        None => ("Commerce", ev.commerce.clone()),
    };
    let delta = match (&ev.provider, &other) {
        (Some(p), Some(c)) if p.currency == c.currency => {
            let d = i128::from(c.minor) - i128::from(p.minor);
            let s = format_minor(d, &c.currency);
            Some(if d >= 0 { format!("+{s}") } else { s })
        }
        _ => None,
    };
    let agree = ev.provider.is_some() && ev.provider == other;
    ImpactPreview {
        scope_label: format!("{op} · {}", ev.currency.as_str()),
        metrics: vec![
            Metric { label: "Stripe", value: show(&ev.provider), delta: None, tone: None },
            Metric { label, value: show(&other), delta, tone: Some(if agree { Tone::Neutral } else { Tone::Danger }) },
        ],
        exceptions_count: ev.records.len(),
        exceptions_label: "records disagree",
        notice: notice.to_owned(),
    }
}

fn status_name<T: Serialize>(status: &T) -> String {
    serde_json::to_value(status).ok().and_then(|v| v.as_str().map(str::to_owned)).unwrap_or_default()
}

fn payment_ref(p: &ProviderPayment) -> RecordRef {
    RecordRef {
        side: Side::Provider,
        set: RecordSet::Payments,
        id: p.id.clone(),
        merchant: p.merchant.clone(),
        currency: p.currency.clone(),
        amount_minor: p.captured_minor,
        status: Some(status_name(&p.status)),
    }
}

fn provider_refund_ref(r: &ProviderRefund) -> RecordRef {
    RecordRef {
        side: Side::Provider,
        set: RecordSet::Refunds,
        id: r.id.clone(),
        merchant: r.merchant.clone(),
        currency: r.currency.clone(),
        amount_minor: r.amount_minor,
        status: Some(status_name(&r.status)),
    }
}

fn order_ref(o: &Order) -> RecordRef {
    RecordRef {
        side: Side::Commerce,
        set: RecordSet::Orders,
        id: o.id.clone(),
        merchant: o.merchant.clone(),
        currency: o.currency.clone(),
        amount_minor: o.total_minor,
        status: None,
    }
}

fn transaction_ref(t: &PaymentTransaction) -> RecordRef {
    RecordRef {
        side: Side::Commerce,
        set: RecordSet::PaymentTransactions,
        id: t.id.clone(),
        merchant: t.merchant.clone(),
        currency: t.currency.clone(),
        amount_minor: t.amount_minor,
        status: Some(status_name(&t.status)),
    }
}

/// A Commerce refund with the currency of its order.
struct PricedRefund<'a> {
    refund: &'a CommerceRefund,
    currency: &'a Currency,
}

fn commerce_refund_ref(r: &PricedRefund) -> RecordRef {
    RecordRef {
        side: Side::Commerce,
        set: RecordSet::Refunds,
        id: r.refund.id.clone(),
        merchant: r.refund.merchant.clone(),
        currency: r.currency.clone(),
        amount_minor: r.refund.amount_minor,
        status: Some(status_name(&r.refund.status)),
    }
}

/// Commerce rows for one provider id, checked to share one merchant and currency, with the checked sum of the money they count.
struct Group<'a> {
    refs: Vec<RecordRef>,
    merchant: &'a Merchant,
    currency: &'a Currency,
    /// None when no row counts.
    sum: Option<u64>,
}

fn group<'a>(rows: Vec<(RecordRef, &'a Merchant, &'a Currency, Option<u64>)>) -> Result<Group<'a>, (NotComparableReason, Vec<RecordRef>)> {
    let (merchant, currency) = (rows[0].1, rows[0].2);
    let uniform = rows.iter().all(|r| r.1 == merchant && r.2 == currency);
    let mut sum: Option<u64> = None;
    let mut overflow = false;
    for amount in rows.iter().filter_map(|r| r.3) {
        match sum.unwrap_or(0).checked_add(amount) {
            Some(s) => sum = Some(s),
            None => overflow = true,
        }
    }
    let refs = rows.into_iter().map(|r| r.0).collect();
    match (uniform, overflow) {
        (false, _) => Err((NotComparableReason::CommerceRowsDisagree, refs)),
        (true, true) => Err((NotComparableReason::AmountOverflow, refs)),
        (true, false) => Ok(Group { refs, merchant, currency, sum }),
    }
}

/// Checked per-side sums. `None` once a sum overflowed.
struct Tally {
    provider: Option<u64>,
    commerce: Option<u64>,
    differences: u64,
}

#[derive(Default)]
struct Run {
    differences: Vec<Difference>,
    not_comparable: BTreeSet<NotComparable>,
    skipped: BTreeMap<(Side, RecordSet, SkipReason), u64>,
    totals: BTreeMap<(Merchant, Currency, Operation), Tally>,
    stored_event_disagreements: BTreeSet<RecordRef>,
}

impl Run {
    fn tally(&mut self, merchant: &Merchant, currency: &Currency, operation: Operation) -> &mut Tally {
        self.totals
            .entry((merchant.clone(), currency.clone(), operation))
            .or_insert(Tally { provider: Some(0), commerce: Some(0), differences: 0 })
    }

    fn money(&mut self, side: Side, merchant: &Merchant, currency: &Currency, operation: Operation, minor: u64) {
        let t = self.tally(merchant, currency, operation);
        let sum = match side {
            Side::Provider => &mut t.provider,
            Side::Commerce => &mut t.commerce,
        };
        *sum = sum.and_then(|s| s.checked_add(minor));
    }

    fn skip(&mut self, side: Side, set: RecordSet, reason: SkipReason) {
        let n = self.skipped.entry((side, set, reason)).or_insert(0);
        *n = n.saturating_add(1);
    }

    fn not_comparable(&mut self, reason: NotComparableReason, r: &RecordRef) {
        self.not_comparable.insert(NotComparable { reason, side: r.side, set: r.set, id: r.id.clone(), merchant: r.merchant.clone() });
    }

    /// A reason that holds for a whole shop.
    fn shop_not_comparable(&mut self, reason: NotComparableReason, merchant: &Merchant) {
        self.not_comparable.insert(NotComparable { reason, side: Side::Commerce, set: RecordSet::Merchants, id: merchant.as_str().to_owned(), merchant: merchant.clone() });
    }

    fn differ(&mut self, finding: Finding, mut ev: Evidence) {
        ev.records.sort_by(|a, b| (a.side, &a.id).cmp(&(b.side, &b.id)).then_with(|| a.cmp(b)));
        let (code, text, action) = correction(finding, &ev);
        let impact_preview = impact_preview(&ev, &text);
        let t = self.tally(&ev.merchant, &ev.currency, ev.operation);
        t.differences = t.differences.saturating_add(1);
        self.differences.push(Difference {
            code,
            merchant: ev.merchant,
            currency: ev.currency,
            operation: ev.operation,
            key: ev.key,
            records: ev.records,
            provider_minor: ev.provider.map(|a| a.minor),
            commerce_minor: ev.commerce.map(|a| a.minor),
            correction: Correction { text, action },
            impact_preview,
        });
    }
}

/// Compare the two sets in a snapshot.
pub fn reconcile(snapshot: &Snapshot) -> Report {
    let mut run = Run::default();
    match (&snapshot.provider, &snapshot.commerce) {
        (Some(p), Some(c)) => compare(&mut run, p, c),
        (p, c) => {
            for s in p.iter().flat_map(|p| p.payments.values()) {
                run.not_comparable(NotComparableReason::CommerceSetMissing, &payment_ref(s.record()));
            }
            for s in p.iter().flat_map(|p| p.refunds.values()) {
                run.not_comparable(NotComparableReason::CommerceSetMissing, &provider_refund_ref(s.record()));
            }
            if let Some(c) = c {
                let missing = NotComparableReason::ProviderSetMissing;
                for o in c.orders.values() {
                    run.not_comparable(missing, &order_ref(o));
                }
                for t in c.payment_transactions.values() {
                    run.not_comparable(missing, &transaction_ref(t));
                }
                for r in c.refunds.values() {
                    let at = NotComparable { reason: missing, side: Side::Commerce, set: RecordSet::Refunds, id: r.id.clone(), merchant: r.merchant.clone() };
                    run.not_comparable.insert(at);
                }
            }
        }
    }
    finish(run, snapshot)
}

fn finish(run: Run, snapshot: &Snapshot) -> Report {
    let Run { mut differences, not_comparable, skipped, totals, stored_event_disagreements } = run;
    differences.sort_by(|a, b| (&a.merchant, &a.currency, a.operation, a.code, &a.key).cmp(&(&b.merchant, &b.currency, b.operation, b.code, &b.key)));
    let both = snapshot.provider.is_some() && snapshot.commerce.is_some();
    let result = if !differences.is_empty() && both {
        Outcome::Differences
    } else if both && not_comparable.is_empty() && !totals.is_empty() {
        Outcome::Agree
    } else {
        Outcome::Incomplete
    };
    Report {
        format: REPORT_FORMAT,
        version: 1,
        result,
        totals: totals
            .into_iter()
            .map(|((merchant, currency, operation), t)| {
                let overflow = t.provider.is_none() || t.commerce.is_none();
                let (provider_minor, commerce_minor) = if overflow { (None, None) } else { (t.provider, t.commerce) };
                Total { merchant, currency, operation, provider_minor, commerce_minor, differences: t.differences, overflow }
            })
            .collect(),
        differences,
        not_comparable: not_comparable.into_iter().collect(),
        skipped: skipped.into_iter().map(|((side, set, reason), count)| Skipped { side, set, reason, count }).collect(),
        stored_event_disagreements: stored_event_disagreements.into_iter().collect(),
        ledger: if snapshot.ledger_present { LedgerState::PresentNotCompared } else { LedgerState::Absent },
    }
}


/// Prefixes of ids Commerce writes for money Stripe never held, under provider `stripe`.
const IMPORTED_FROM_SHOPIFY: &str = "shopify:";
const MARKED_PAID_BY_HAND: &str = "manual:";

fn transaction_skip(t: &PaymentTransaction) -> Option<SkipReason> {
    if t.provider_object_id.starts_with(IMPORTED_FROM_SHOPIFY) {
        return Some(SkipReason::ImportedFromShopify);
    }
    if t.provider_object_id.starts_with(MARKED_PAID_BY_HAND) {
        return Some(SkipReason::MarkedPaidOutsideStripe);
    }
    if t.provider != TransactionProvider::Stripe {
        return Some(SkipReason::NotProviderMoney);
    }
    match t.kind {
        TransactionKind::Sale | TransactionKind::Capture => (t.status != CommerceStatus::Succeeded).then_some(SkipReason::CaptureNotSucceeded),
        TransactionKind::Refund => Some(SkipReason::RefundComparedFromRefunds),
        TransactionKind::Void => Some(SkipReason::VoidNotCompared),
        TransactionKind::Authorization => Some(SkipReason::AuthorizationNotCompared),
        TransactionKind::Dispute => Some(SkipReason::DisputeNotComparedInV1),
        TransactionKind::Manual => Some(SkipReason::ManualNotCompared),
    }
}

/// A refund's status in Commerce's three states: whether its money moved, may still move, or never will.
fn settled(status: ProviderRefundStatus) -> CommerceStatus {
    match status {
        ProviderRefundStatus::Succeeded => CommerceStatus::Succeeded,
        ProviderRefundStatus::Pending | ProviderRefundStatus::RequiresAction => CommerceStatus::Pending,
        ProviderRefundStatus::Failed | ProviderRefundStatus::Canceled => CommerceStatus::Failed,
    }
}

/// Orders by merchant and payment id: an order of one shop never answers for another shop's payment.
type OrdersByPayment<'a> = BTreeMap<(&'a Merchant, &'a str), Vec<&'a Order>>;

fn compare(run: &mut Run, p: &ProviderSet, c: &CommerceSet) {
    use NotComparableReason as N;

    for m in c.merchants.difference(&p.merchants) {
        run.shop_not_comparable(N::MerchantNotCovered, m);
    }

    for m in c.merchants.intersection(&p.merchants) {
        for u in &p.unattributed {
            let set = match u.set {
                UnattributedSet::Payments => RecordSet::Payments,
                UnattributedSet::Refunds => RecordSet::Refunds,
            };
            run.not_comparable.insert(NotComparable { reason: N::ShopNotNamed, side: Side::Provider, set, id: u.id.clone(), merchant: m.clone() });
        }
    }
    // Every id Commerce may know an unplaced record by: Stripe lists that money, so Commerce's record of it is not missing there.
    let (mut unplaced_charges, mut unplaced_refunds) = (BTreeSet::new(), BTreeSet::new());
    for u in &p.unattributed {
        match u.set {
            UnattributedSet::Payments => unplaced_charges.extend([Some(u.id.as_str()), u.payment_id.as_deref()].into_iter().flatten()),
            UnattributedSet::Refunds => unplaced_refunds.extend([u.id.as_str()]),
        }
    }
    // An order answers only for rows of its own shop.
    let order_of = |id: &str, merchant: &Merchant| c.orders.get(id).filter(|o| o.merchant == *merchant);

    let mut orders_by_payment: OrdersByPayment = BTreeMap::new();
    for o in c.orders.values() {
        if o.currency.units_differ() {
            run.not_comparable(N::CurrencyUnitsDiffer, &order_ref(o));
        } else if let Some(pid) = &o.payment_id {
            orders_by_payment.entry((&o.merchant, pid)).or_default().push(o);
        }
    }

    let mut captures: BTreeMap<&str, Vec<&PaymentTransaction>> = BTreeMap::new();
    for t in c.payment_transactions.values() {
        if let Some(reason) = transaction_skip(t) {
            run.skip(Side::Commerce, RecordSet::PaymentTransactions, reason);
        } else if order_of(&t.order_id, &t.merchant).is_none() {
            run.not_comparable(N::OrderNotInSnapshot, &transaction_ref(t));
        } else if t.currency.units_differ() {
            run.not_comparable(N::CurrencyUnitsDiffer, &transaction_ref(t));
        } else if let Some(pid) = &t.payment_id {
            captures.entry(pid).or_default().push(t);
        } else {
            run.not_comparable(N::CommercePaymentIdMissing, &transaction_ref(t));
        }
    }

    let mut refunds: BTreeMap<&str, Vec<PricedRefund>> = BTreeMap::new();
    for r in c.refunds.values() {
        let nc = |run: &mut Run, reason| {
            run.not_comparable.insert(NotComparable { reason, side: Side::Commerce, set: RecordSet::Refunds, id: r.id.clone(), merchant: r.merchant.clone() });
        };
        if r.provider_refund_id.as_deref().is_some_and(|id| id.starts_with(IMPORTED_FROM_SHOPIFY)) {
            run.skip(Side::Commerce, RecordSet::Refunds, SkipReason::ImportedFromShopify);
            continue;
        }
        if r.tender == Tender::GiftCard {
            run.skip(Side::Commerce, RecordSet::Refunds, SkipReason::NotProviderMoney);
            continue;
        }
        let Some(rid) = &r.provider_refund_id else {
            if r.status == CommerceStatus::Pending {
                run.skip(Side::Commerce, RecordSet::Refunds, SkipReason::RefundNotSentYet);
            } else {
                nc(run, N::CommerceRefundIdMissing);
            }
            continue;
        };
        match order_of(&r.order_id, &r.merchant) {
            None => nc(run, N::OrderNotInSnapshot),
            Some(o) if o.currency.units_differ() => nc(run, N::CurrencyUnitsDiffer),
            Some(o) => refunds.entry(rid).or_default().push(PricedRefund { refund: r, currency: &o.currency }),
        }
    }

    let mut stored_disagreements: Vec<(RecordRef, Evidence)> = Vec::new();

    let mut payments: BTreeMap<&str, &ProviderPayment> = BTreeMap::new();
    for s in p.payments.values() {
        let (pay, stored) = match s {
            Sourced::StoredEventOnly(r) => {
                run.not_comparable(N::StoredEventOnly, &payment_ref(r));
                continue;
            }
            Sourced::Listed { record, disagreeing_stored_event } => (record, disagreeing_stored_event),
        };
        if !p.merchants.contains(&pay.merchant) {
            run.not_comparable(N::MerchantNotCovered, &payment_ref(pay));
            continue;
        }
        if pay.currency.units_differ() {
            run.not_comparable(N::CurrencyUnitsDiffer, &payment_ref(pay));
            continue;
        }
        if let Some(stored) = stored {
            let ev = Evidence {
                key: pay.id.clone(),
                merchant: pay.merchant.clone(),
                currency: pay.currency.clone(),
                operation: Operation::Capture,
                records: vec![payment_ref(stored), payment_ref(pay)],
                provider: Some(Amount { minor: pay.captured_minor, currency: pay.currency.clone() }),
                commerce: None,
                stored_event: Some(Amount { minor: stored.captured_minor, currency: stored.currency.clone() }),
            };
            stored_disagreements.push((payment_ref(stored), ev));
        }
        payments.insert(&pay.id, pay);
    }

    let mut provider_refunds: BTreeMap<&str, &ProviderRefund> = BTreeMap::new();
    for s in p.refunds.values() {
        let (re, stored) = match s {
            Sourced::StoredEventOnly(r) => {
                run.not_comparable(N::StoredEventOnly, &provider_refund_ref(r));
                continue;
            }
            Sourced::Listed { record, disagreeing_stored_event } => (record, disagreeing_stored_event),
        };
        if !p.merchants.contains(&re.merchant) {
            run.not_comparable(N::MerchantNotCovered, &provider_refund_ref(re));
            continue;
        }
        if re.currency.units_differ() {
            run.not_comparable(N::CurrencyUnitsDiffer, &provider_refund_ref(re));
            continue;
        }
        if let Some(stored) = stored {
            let ev = Evidence {
                key: re.id.clone(),
                merchant: re.merchant.clone(),
                currency: re.currency.clone(),
                operation: Operation::Refund,
                records: vec![provider_refund_ref(stored), provider_refund_ref(re)],
                provider: Some(Amount { minor: re.amount_minor, currency: re.currency.clone() }),
                commerce: None,
                stored_event: Some(Amount { minor: stored.amount_minor, currency: stored.currency.clone() }),
            };
            stored_disagreements.push((provider_refund_ref(stored), ev));
        }
        provider_refunds.insert(&re.id, re);
    }

    // Commerce shows money captured on an order with no transaction behind it and no Stripe payment to compare it with.
    let paid: BTreeSet<(&Merchant, &str)> = c
        .payment_transactions
        .values()
        .filter(|t| t.status == CommerceStatus::Succeeded && matches!(t.kind, TransactionKind::Sale | TransactionKind::Capture | TransactionKind::Manual))
        .map(|t| (&t.merchant, t.order_id.as_str()))
        .collect();
    for o in c.orders.values() {
        // A listed capture with no Commerce row is already a difference.
        let listed = |pid: &String| payments.get(pid.as_str()).is_some_and(|pay| pay.merchant == o.merchant && pay.status == PaymentStatus::Succeeded && pay.captured_minor > 0);
        if o.captured_minor > 0 && !o.currency.units_differ() && !paid.contains(&(&o.merchant, o.id.as_str())) && !o.payment_id.as_ref().is_some_and(listed) {
            run.not_comparable(N::OrderWithoutTransaction, &order_ref(o));
        }
    }

    compare_captures(run, p, c, &payments, captures, &orders_by_payment, &unplaced_charges);
    compare_refunds(run, p, c, &provider_refunds, refunds, &orders_by_payment, (&unplaced_charges, &unplaced_refunds));

    for (stored, ev) in stored_disagreements {
        if run.differences.iter().any(|d| d.operation == ev.operation && d.key == ev.key) {
            run.differ(Finding::ProviderSourcesDisagree, ev);
        } else {
            run.stored_event_disagreements.insert(stored);
        }
    }

    for m in c.merchants.intersection(&p.merchants) {
        if !run.totals.keys().any(|(merchant, _, _)| merchant == m) {
            run.shop_not_comparable(N::NothingCompared, m);
        }
    }
}

/// True when the listing states a period and one of these times is outside it.
fn outside(p: &ProviderSet, mut created: impl Iterator<Item = Option<u64>>) -> bool {
    p.period.is_some_and(|period| created.any(|c| !period.contains(c)))
}

fn compare_captures(
    run: &mut Run,
    p: &ProviderSet,
    c: &CommerceSet,
    payments: &BTreeMap<&str, &ProviderPayment>,
    mut captures: BTreeMap<&str, Vec<&PaymentTransaction>>,
    orders_by_payment: &OrdersByPayment,
    unplaced_charges: &BTreeSet<&str>,
) {
    let keys: BTreeSet<&str> = payments.keys().chain(captures.keys()).copied().collect();
    for key in keys {
        let pay = payments.get(key).copied();
        let rows = captures.remove(key);
        if outside(p, pay.map(|p| p.created).into_iter().chain(rows.iter().flatten().map(|t| t.created))) {
            for r in pay.map(payment_ref).into_iter().chain(rows.iter().flatten().map(|t| transaction_ref(t))) {
                run.not_comparable(NotComparableReason::OutsideListingPeriod, &r);
            }
            continue;
        }
        // Part or all of this payment is a charge that names no shop, so neither a missing nor a differing amount can be told.
        let unplaced = |t: &&PaymentTransaction| unplaced_charges.contains(key) || unplaced_charges.contains(t.provider_object_id.as_str());
        if rows.iter().flatten().any(unplaced) {
            for r in pay.map(payment_ref).into_iter().chain(rows.iter().flatten().map(|t| transaction_ref(t))) {
                run.not_comparable(NotComparableReason::ShopNotNamed, &r);
            }
            continue;
        }
        let rows = rows.map(|rows| {
            let amounts: Vec<u64> = rows.iter().map(|t| t.amount_minor).collect();
            (amounts, group(rows.into_iter().map(|t| (transaction_ref(t), &t.merchant, &t.currency, Some(t.amount_minor))).collect()))
        });
        let succeeded = pay.filter(|p| p.status == PaymentStatus::Succeeded);
        let provider = succeeded.map(|p| Amount { minor: p.captured_minor, currency: p.currency.clone() });
        match (pay, rows) {
            (_, Some((_, Err((reason, refs))))) => {
                for r in refs.iter().chain(pay.map(payment_ref).as_ref()) {
                    run.not_comparable(reason, r);
                }
            }
            (Some(pay), Some((amounts, Ok(g)))) => {
                let sum = g.sum.unwrap_or(0);
                if let Some(s) = succeeded {
                    run.money(Side::Provider, &s.merchant, &s.currency, Operation::Capture, s.captured_minor);
                }
                run.money(Side::Commerce, g.merchant, g.currency, Operation::Capture, sum);
                let finding = if pay.merchant != *g.merchant {
                    Some(Finding::MerchantDiffers { provider_merchant: pay.merchant.clone(), commerce_merchant: g.merchant.clone() })
                } else if pay.currency != *g.currency {
                    Some(Finding::CaptureCurrencyDiffers)
                } else if succeeded.is_none() {
                    Some(Finding::CaptureStatusDiffers { provider_status: status_name(&pay.status) })
                } else if amounts.len() >= 2 && amounts.iter().all(|a| *a == pay.captured_minor) {
                    let transaction_ids = g.refs.iter().map(|r| r.id.clone()).collect();
                    Some(Finding::CaptureDuplicated { transaction_ids, extra_minor: sum.saturating_sub(pay.captured_minor) })
                } else if sum != pay.captured_minor {
                    Some(Finding::CaptureAmountDiffers)
                } else {
                    None
                };
                if let Some(finding) = finding {
                    let mut records = g.refs;
                    records.push(payment_ref(pay));
                    let ev = Evidence {
                        key: key.to_owned(),
                        merchant: g.merchant.clone(),
                        currency: g.currency.clone(),
                        operation: Operation::Capture,
                        records,
                        provider,
                        commerce: Some(Amount { minor: sum, currency: g.currency.clone() }),
                        stored_event: None,
                    };
                    run.differ(finding, ev);
                }
            }
            (Some(pay), None) => {
                if succeeded.is_none() {
                    continue;
                }
                if pay.captured_minor == 0 {
                    run.skip(Side::Provider, RecordSet::Payments, SkipReason::NothingCaptured);
                    continue;
                }
                let orders = orders_by_payment.get(&(&pay.merchant, key));
                let finding = if orders.is_some() {
                    Finding::CaptureMissingInCommerce
                } else if c.merchants.contains(&pay.merchant) {
                    Finding::PaymentWithoutOrder
                } else {
                    run.not_comparable(NotComparableReason::MerchantNotCovered, &payment_ref(pay));
                    continue;
                };
                run.money(Side::Provider, &pay.merchant, &pay.currency, Operation::Capture, pay.captured_minor);
                let mut records: Vec<RecordRef> = orders.into_iter().flatten().map(|o| order_ref(o)).collect();
                records.push(payment_ref(pay));
                let ev = Evidence {
                    key: key.to_owned(),
                    merchant: pay.merchant.clone(),
                    currency: pay.currency.clone(),
                    operation: Operation::Capture,
                    records,
                    provider,
                    commerce: None,
                    stored_event: None,
                };
                run.differ(finding, ev);
            }
            (None, Some((_, Ok(g)))) => {
                if !p.merchants.contains(g.merchant) {
                    for r in &g.refs {
                        run.not_comparable(NotComparableReason::MerchantNotCovered, r);
                    }
                    continue;
                }
                let sum = g.sum.unwrap_or(0);
                run.money(Side::Commerce, g.merchant, g.currency, Operation::Capture, sum);
                let ev = Evidence {
                    key: key.to_owned(),
                    merchant: g.merchant.clone(),
                    currency: g.currency.clone(),
                    operation: Operation::Capture,
                    records: g.refs,
                    provider: None,
                    commerce: Some(Amount { minor: sum, currency: g.currency.clone() }),
                    stored_event: None,
                };
                run.differ(Finding::CaptureMissingAtProvider, ev);
            }
            (None, None) => {}
        }
    }
}

/// The Commerce rows of one Stripe refund: their status (succeeded if any row succeeded, else pending if any is, else failed),
/// the payment intents they name, and the group of the rows at that status.
struct RefundRows<'a> {
    status: CommerceStatus,
    payment_ids: Vec<&'a str>,
    grouped: Result<Group<'a>, (NotComparableReason, Vec<RecordRef>)>,
}

fn refund_rows<'a>(rows: &[PricedRefund<'a>]) -> RefundRows<'a> {
    let has = |s| rows.iter().any(|r| r.refund.status == s);
    let status = [CommerceStatus::Succeeded, CommerceStatus::Pending].into_iter().find(|s| has(*s)).unwrap_or(CommerceStatus::Failed);
    // A Commerce payment id that is not a payment intent (a checkout session id of an edit's payment link) cannot be checked.
    let payment_ids = rows.iter().filter_map(|r| r.refund.payment_id.as_deref()).filter(|id| id.starts_with("pi_")).collect();
    let grouped = group(
        rows.iter()
            .map(|r| {
                let counted = (r.refund.status == status).then_some(r.refund.amount_minor);
                (commerce_refund_ref(r), &r.refund.merchant, r.currency, counted)
            })
            .collect(),
    );
    RefundRows { status, payment_ids, grouped }
}

fn compare_refunds(
    run: &mut Run,
    p: &ProviderSet,
    c: &CommerceSet,
    provider_refunds: &BTreeMap<&str, &ProviderRefund>,
    mut refunds: BTreeMap<&str, Vec<PricedRefund>>,
    orders_by_payment: &OrdersByPayment,
    (unplaced_charges, unplaced_refunds): (&BTreeSet<&str>, &BTreeSet<&str>),
) {
    let keys: BTreeSet<&str> = provider_refunds.keys().chain(refunds.keys()).copied().collect();
    for key in keys {
        let re = provider_refunds.get(key).copied();
        let rows = refunds.remove(key);
        if outside(p, re.map(|r| r.created).into_iter().chain(rows.iter().flatten().map(|r| r.refund.created))) {
            for r in re.map(provider_refund_ref).into_iter().chain(rows.iter().flatten().map(commerce_refund_ref)) {
                run.not_comparable(NotComparableReason::OutsideListingPeriod, &r);
            }
            continue;
        }
        let unplaced = unplaced_refunds.contains(key) || rows.iter().flatten().any(|r| r.refund.payment_id.as_deref().is_some_and(|id| unplaced_charges.contains(id)));
        let rows = rows.as_deref().map(refund_rows);
        // Money that moved or may still move, as each side holds it. A failed or canceled refund holds none.
        let provider = re.filter(|r| settled(r.status) != CommerceStatus::Failed).map(|r| Amount { minor: r.amount_minor, currency: r.currency.clone() });
        let commerce = |status: CommerceStatus, g: &Group| (status != CommerceStatus::Failed).then(|| Amount { minor: g.sum.unwrap_or(0), currency: g.currency.clone() });
        match (re, rows) {
            (_, Some(RefundRows { grouped: Err((reason, refs)), .. })) => {
                for r in refs.iter().chain(re.map(provider_refund_ref).as_ref()) {
                    run.not_comparable(reason, r);
                }
            }
            (Some(re), Some(RefundRows { status, payment_ids, grouped: Ok(g) })) => {
                if re.status == ProviderRefundStatus::Succeeded {
                    run.money(Side::Provider, &re.merchant, &re.currency, Operation::Refund, re.amount_minor);
                }
                if status == CommerceStatus::Succeeded {
                    run.money(Side::Commerce, g.merchant, g.currency, Operation::Refund, g.sum.unwrap_or(0));
                }
                let other_payment = payment_ids.iter().find(|id| **id != re.payment_id);
                let finding = if re.merchant != *g.merchant {
                    Some(Finding::MerchantDiffers { provider_merchant: re.merchant.clone(), commerce_merchant: g.merchant.clone() })
                } else if re.currency != *g.currency {
                    Some(Finding::RefundCurrencyDiffers)
                } else if let Some(other) = other_payment {
                    Some(Finding::RefundPaymentDiffers { provider_payment_id: re.payment_id.clone(), commerce_payment_id: (*other).to_owned() })
                } else if settled(re.status) != status {
                    Some(Finding::RefundStatusDiffers { provider_status: status_name(&re.status), commerce_status: status_name(&status) })
                } else if status != CommerceStatus::Failed && g.sum != Some(re.amount_minor) {
                    Some(Finding::RefundAmountDiffers)
                } else {
                    None
                };
                if let Some(finding) = finding {
                    let commerce = commerce(status, &g);
                    let mut records = g.refs;
                    records.push(provider_refund_ref(re));
                    let ev = Evidence {
                        key: key.to_owned(),
                        merchant: g.merchant.clone(),
                        currency: g.currency.clone(),
                        operation: Operation::Refund,
                        records,
                        provider,
                        commerce,
                        stored_event: None,
                    };
                    run.differ(finding, ev);
                }
            }
            (Some(re), None) => {
                if settled(re.status) == CommerceStatus::Failed {
                    run.skip(Side::Provider, RecordSet::Refunds, SkipReason::RefundNeverPaid);
                    continue;
                }
                if !c.merchants.contains(&re.merchant) {
                    run.not_comparable(NotComparableReason::MerchantNotCovered, &provider_refund_ref(re));
                    continue;
                }
                if re.status == ProviderRefundStatus::Succeeded {
                    run.money(Side::Provider, &re.merchant, &re.currency, Operation::Refund, re.amount_minor);
                }
                let order_id = orders_by_payment.get(&(&re.merchant, re.payment_id.as_str())).and_then(|os| os.first()).map(|o| o.id.clone());
                let ev = Evidence {
                    key: key.to_owned(),
                    merchant: re.merchant.clone(),
                    currency: re.currency.clone(),
                    operation: Operation::Refund,
                    records: vec![provider_refund_ref(re)],
                    provider,
                    commerce: None,
                    stored_event: None,
                };
                run.differ(Finding::RefundMissingInCommerce { order_id }, ev);
            }
            (None, Some(RefundRows { status, grouped: Ok(g), .. })) => {
                if status == CommerceStatus::Failed {
                    for _ in &g.refs {
                        run.skip(Side::Commerce, RecordSet::Refunds, SkipReason::RefundNeverPaid);
                    }
                    continue;
                }
                if !p.merchants.contains(g.merchant) {
                    for r in &g.refs {
                        run.not_comparable(NotComparableReason::MerchantNotCovered, r);
                    }
                    continue;
                }
                if unplaced {
                    for r in &g.refs {
                        run.not_comparable(NotComparableReason::ShopNotNamed, r);
                    }
                    continue;
                }
                if status == CommerceStatus::Succeeded {
                    run.money(Side::Commerce, g.merchant, g.currency, Operation::Refund, g.sum.unwrap_or(0));
                }
                let commerce = commerce(status, &g);
                let ev = Evidence {
                    key: key.to_owned(),
                    merchant: g.merchant.clone(),
                    currency: g.currency.clone(),
                    operation: Operation::Refund,
                    records: g.refs,
                    provider: None,
                    commerce,
                    stored_event: None,
                };
                run.differ(Finding::RefundMissingAtProvider, ev);
            }
            (None, None) => {}
        }
    }
}
