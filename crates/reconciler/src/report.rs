//! The report (output), version 1. Every list is sorted, so one snapshot always gives the same bytes.

use crate::snapshot::{Currency, Merchant};
use serde::Serialize;

pub const REPORT_FORMAT: &str = "archway-reconciler-report";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Outcome {
    Agree,
    Differences,
    Incomplete,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Operation {
    Capture,
    Refund,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Side {
    Commerce,
    Provider,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum RecordSet {
    /// A shop as a whole, for a reason that holds for all its records.
    Merchants,
    Orders,
    PaymentTransactions,
    Payments,
    Refunds,
}

/// Variants are declared in alphabetical order so sorting by code matches sorting by its name.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum DifferenceCode {
    CaptureAmountDiffers,
    CaptureCurrencyDiffers,
    CaptureDuplicated,
    CaptureMissingAtProvider,
    CaptureMissingInCommerce,
    CaptureStatusDiffers,
    MerchantDiffers,
    PaymentWithoutOrder,
    ProviderSourcesDisagree,
    RefundAmountDiffers,
    RefundCurrencyDiffers,
    RefundMissingAtProvider,
    RefundMissingInCommerce,
    /// Stripe and Commerce hold the refund against different payment intents.
    RefundPaymentDiffers,
    RefundStatusDiffers,
}

/// Why a record could not be compared. Alphabetical, like `DifferenceCode`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum NotComparableReason {
    /// A checked sum of amounts for one key overflowed u64.
    AmountOverflow,
    CommercePaymentIdMissing,
    CommerceRefundIdMissing,
    /// Commerce rows for one provider id name different merchants or currencies, so they cannot be summed.
    CommerceRowsDisagree,
    CommerceSetMissing,
    CurrencyUnitsDiffer,
    /// The Stripe listing does not cover this shop, or the Commerce export does not cover this record's shop.
    MerchantNotCovered,
    /// The listing covers this shop, but no record of it was compared: a comparison of nothing is not agreement.
    NothingCompared,
    /// The record is at a moment, or belongs to an order, that the snapshot does not hold.
    OrderNotInSnapshot,
    /// Commerce shows money captured on an order with no succeeded sale, capture or manual payment, and Stripe lists no payment for it.
    OrderWithoutTransaction,
    /// A record of this key falls outside the period the Stripe listing covers.
    OutsideListingPeriod,
    ProviderSetMissing,
    /// Stripe lists this money but no shop could be told for it, so it may be any covered shop's. On the Commerce side: a record whose
    /// Stripe record is one of those.
    ShopNotNamed,
    /// Only Commerce's stored copy of a Stripe webhook holds this record; Stripe's own listing does not.
    StoredEventOnly,
}

/// Why a record is outside what v1 compares. Alphabetical.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum SkipReason {
    AuthorizationNotCompared,
    CaptureNotSucceeded,
    /// Disputes are not compared in v1.
    DisputeNotComparedInV1,
    /// Imported from Shopify (ids `shopify:...`): Stripe never held this money.
    ImportedFromShopify,
    ManualNotCompared,
    /// A payment marked paid by hand (ids `manual:...`), recorded under Stripe but never Stripe's money.
    MarkedPaidOutsideStripe,
    /// A succeeded payment intent that captured nothing (an uncaptured authorization).
    NothingCaptured,
    NotProviderMoney,
    /// Refund transactions are compared from the refunds set instead.
    RefundComparedFromRefunds,
    /// A refund that failed or was canceled, held by one side only: no money moved.
    RefundNeverPaid,
    RefundNotSentYet,
    VoidNotCompared,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum LedgerState {
    Absent,
    PresentNotCompared,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Report {
    pub format: &'static str,
    pub version: u32,
    pub result: Outcome,
    pub totals: Vec<Total>,
    pub differences: Vec<Difference>,
    pub not_comparable: Vec<NotComparable>,
    pub skipped: Vec<Skipped>,
    /// Commerce's stored copies of Stripe webhooks that differ from the listing where nothing else is different. They change no result.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub stored_event_disagreements: Vec<RecordRef>,
    pub ledger: LedgerState,
}

/// Succeeded money per side, for records that were compared (agreeing or not). Not-comparable records are left out.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Total {
    pub merchant: Merchant,
    pub currency: Currency,
    pub operation: Operation,
    pub provider_minor: Option<u64>,
    pub commerce_minor: Option<u64>,
    pub differences: u64,
    pub overflow: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Serialize)]
pub struct RecordRef {
    pub side: Side,
    pub set: RecordSet,
    pub id: String,
    pub merchant: Merchant,
    pub currency: Currency,
    pub amount_minor: u64,
    /// Orders carry no status.
    pub status: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Difference {
    pub code: DifferenceCode,
    pub merchant: Merchant,
    pub currency: Currency,
    pub operation: Operation,
    pub key: String,
    pub records: Vec<RecordRef>,
    pub provider_minor: Option<u64>,
    pub commerce_minor: Option<u64>,
    pub correction: Correction,
    pub impact_preview: ImpactPreview,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Correction {
    pub text: String,
    pub action: Action,
}

/// A suggested correction. Structure only: nothing in this crate applies it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum Action {
    BookProviderRefund {
        #[serde(skip_serializing_if = "Option::is_none")]
        order_id: Option<String>,
        refund_id: String,
        amount_minor: u64,
        currency: Currency,
    },
    CheckRefundAtProvider {
        refund_id: String,
    },
    ReviewDuplicateCapture {
        payment_id: String,
        transaction_ids: Vec<String>,
        extra_minor: u64,
    },
    ReviewCaptureAmount {
        payment_id: String,
        provider_minor: u64,
        commerce_minor: u64,
    },
    ReviewCurrency {
        key: String,
        provider_currency: Currency,
        commerce_currency: Currency,
    },
    ReviewMerchant {
        key: String,
        provider_merchant: Merchant,
        commerce_merchant: Merchant,
    },
    MatchOrRefundPayment {
        payment_id: String,
        amount_minor: u64,
        currency: Currency,
    },
    ReviewRefundPayment {
        refund_id: String,
        provider_payment_id: String,
        commerce_payment_id: String,
    },
    ReviewRefundStatus {
        refund_id: String,
        provider_status: String,
        commerce_status: String,
    },
    ReviewProviderSources {
        key: String,
    },
    ReviewCaptureStatus {
        payment_id: String,
    },
}

/// `ImpactPreviewProps` of @archwayai/ui/decision 0.2.1. Holds no merchant, order or Stripe id.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImpactPreview {
    pub scope_label: String,
    pub metrics: Vec<Metric>,
    pub exceptions_count: usize,
    pub exceptions_label: &'static str,
    pub notice: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Metric {
    pub label: &'static str,
    pub value: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub delta: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tone: Option<Tone>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Tone {
    Neutral,
    Positive,
    Warning,
    Danger,
}

#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Serialize)]
pub struct NotComparable {
    pub reason: NotComparableReason,
    pub side: Side,
    pub set: RecordSet,
    pub id: String,
    pub merchant: Merchant,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Skipped {
    pub side: Side,
    pub set: RecordSet,
    pub reason: SkipReason,
    pub count: u64,
}
