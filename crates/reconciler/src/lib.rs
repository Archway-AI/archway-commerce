//! Archway Commerce reconciler.
//!
//! Shows whether Stripe's record of money (the provider set) and Commerce's orders, refunds and payment transactions
//! (the commerce set) agree, compared by merchant, currency and operation. Pure and read-only: no clock, no I/O,
//! no floating point, no database. It suggests corrections for a person to decide on and never applies one.
//!
//! `agree` means Stripe's own listing confirmed Commerce's money; absence of evidence is never agreement. README.md states the rules and
//! how to build a snapshot from saved Stripe lists.

pub mod engine;
pub mod report;
pub mod snapshot;

pub use engine::reconcile;
pub use report::Report;
pub use snapshot::{BadSnapshot, Snapshot, parse};

/// Snapshot JSON in, report out.
pub fn run(input: &[u8]) -> Result<Report, BadSnapshot> {
    parse(input).map(|s| reconcile(&s))
}

/// The report as pretty JSON with a trailing newline. Same report, same bytes.
pub fn to_json(report: &Report) -> String {
    let mut s = serde_json::to_string_pretty(report).expect("a report is always serializable");
    s.push('\n');
    s
}
