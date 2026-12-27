//! Refund one amount to its funding payments. A payment can cover several edits and
//! an edit can span payments. Keep the payment's total room and each share separate.
//! The TypeScript refundWire encoder sends Request, Payment and Credit fields in
//! declaration order. The named JSON form remains valid for all three.

use crate::model::{ErrorBody, Minor, Output};
use serde::{Deserialize, Serialize};
use std::borrow::Cow;
use std::collections::{HashMap, HashSet, VecDeque};

// IDs normally borrow the request buffer. Escaped JSON strings need an owned value.
#[derive(Deserialize, Hash, Eq, PartialEq, Clone)]
struct Id<'a>(#[serde(borrow)] Cow<'a, str>);

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Payment<'a> {
    #[serde(borrow)]
    payment_intent: Id<'a>,
    own: bool,
    room_minor: Minor,
    #[serde(borrow)]
    edits: Vec<(Id<'a>, Minor)>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Credit<'a> {
    #[serde(borrow)]
    id: Id<'a>,
    #[serde(borrow)]
    source_edit_id: Option<Id<'a>>,
    amount_minor: Minor,
    tax_minor: Minor,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Prior<'a> {
    #[serde(borrow)]
    credit_id: Option<Id<'a>>,
    #[serde(borrow)]
    payment_intent: Option<Id<'a>>,
    #[serde(borrow)]
    source_edit_id: Option<Id<'a>>,
    amount_minor: Minor,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Request<'a> {
    amount_minor: Minor,
    preferred_minor: Minor,
    #[serde(borrow)]
    payments: Vec<Payment<'a>>,
    #[serde(borrow)]
    credits: Vec<Credit<'a>>,
    #[serde(borrow)]
    prior: Vec<Prior<'a>>,
}

#[derive(Serialize, Debug, PartialEq)]
struct Leg {
    index: usize,
    amount_minor: Minor,
}

#[derive(Serialize, Debug, PartialEq)]
struct Plan {
    legs: Vec<Leg>,
    rest_minor: Minor,
}

fn amount(value: Minor) -> Result<i64, &'static str> {
    if value.0 < 0 { Err("negative refund amount") } else { Ok(value.0) }
}

fn add(total: &mut i64, value: i64) -> Result<(), &'static str> {
    *total = total.checked_add(value).ok_or("refund amount overflow")?;
    Ok(())
}

fn allocate(request: &Request) -> Result<Plan, &'static str> {
    let mut rest = amount(request.amount_minor)?;
    let mut budget = amount(request.preferred_minor)?;
    let mut used_credits = HashMap::new();
    let mut used_shares = HashMap::new();
    for prior in &request.prior {
        let paid = amount(prior.amount_minor)?;
        if let Some(id) = &prior.credit_id {
            add(used_credits.entry(id).or_default(), paid)?;
        }
        if let (Some(intent), Some(edit)) = (&prior.payment_intent, &prior.source_edit_id) {
            add(used_shares.entry((intent, edit)).or_default(), paid)?;
        }
    }

    // Each source queues its funders in payment order. A consumed share leaves
    // the queue even when the payment still has room belonging to another edit.
    let mut sources: HashMap<Option<&Id<'_>>, VecDeque<(usize, i64)>> =
        HashMap::with_capacity(request.payments.len());
    let mut intents = HashSet::with_capacity(request.payments.len());
    let mut room = Vec::with_capacity(request.payments.len());
    for (index, payment) in request.payments.iter().enumerate() {
        let intent = &payment.payment_intent;
        if intent.0.is_empty() || !intents.insert(intent) {
            return Err("missing or duplicate refund payment");
        }
        let available = amount(payment.room_minor)?;
        room.push(available);
        if payment.own {
            if sources.contains_key(&None) {
                return Err("multiple placement payments");
            }
            sources.entry(None).or_default().push_back((index, available));
        }
        let mut seen = HashSet::new();
        for (edit, allocated) in &payment.edits {
            if edit.0.is_empty() || (payment.edits.len() > 1 && !seen.insert(edit)) {
                return Err("missing or duplicate edit allocation");
            }
            let paid = used_shares.get(&(intent, edit)).copied().unwrap_or(0);
            let left = amount(*allocated)? - paid;
            if left > 0 {
                sources.entry(Some(edit)).or_default().push_back((index, left));
            }
        }
    }

    let mut credits = HashSet::with_capacity(request.credits.len());
    let mut preferred = vec![0; room.len()];
    for credit in &request.credits {
        if credit.id.0.is_empty() || !credits.insert(&credit.id) {
            return Err("missing or duplicate refund credit");
        }
        let mut gross = amount(credit.amount_minor)?;
        add(&mut gross, amount(credit.tax_minor)?)?;
        let mut wanted = (gross - used_credits.get(&credit.id).copied().unwrap_or(0)).min(budget);
        let Some(shares) = sources.get_mut(&credit.source_edit_id.as_ref()) else { continue };
        while wanted > 0 {
            let Some((index, left)) = shares.front_mut() else { break };
            let index = *index;
            let take = wanted.min(*left).min(room[index] - preferred[index]);
            preferred[index] += take;
            *left -= take;
            wanted -= take;
            budget -= take;
            if *left == 0 || preferred[index] == room[index] {
                shares.pop_front();
            }
        }
    }

    // Preserve the provider request order. Fill preferred payments first, then
    // extend those legs or append new ones in the original payment order.
    let mut legs = Vec::with_capacity(room.len());
    let mut positions = vec![None; room.len()];
    for (index, share) in preferred.into_iter().enumerate() {
        let take = share.min(rest);
        if take > 0 {
            positions[index] = Some(legs.len());
            legs.push(Leg { index, amount_minor: Minor(take) });
            room[index] -= take;
            rest -= take;
        }
    }
    for (index, available) in room.into_iter().enumerate() {
        let take = available.min(rest);
        if take > 0 {
            match positions[index] {
                Some(pos) => legs[pos].amount_minor.0 += take,
                None => legs.push(Leg { index, amount_minor: Minor(take) }),
            }
            rest -= take;
        }
    }
    Ok(Plan { legs, rest_minor: Minor(rest) })
}

pub fn run(input: &[u8]) -> Vec<u8> {
    let result = serde_json::from_slice::<Request>(input)
        .map_err(|_| "invalid refund input")
        .and_then(|request| allocate(&request));
    match result {
        Ok(plan) => serde_json::to_vec(&plan),
        Err(message) => serde_json::to_vec(&Output::Err {
            error: ErrorBody { code: "INVALID_REQUEST", message: message.into() },
        }),
    }
    .expect("a refund plan is always serializable")
}

#[cfg(test)]
mod tests {
    use super::*;
    use proptest::prelude::*;

    #[test]
    fn named_and_ordered_inputs_match_across_escaped_ids() {
        let named = br#"{
            "amount_minor":"5","preferred_minor":"3",
            "payments":[
                {"payment_intent":"a","own":true,"room_minor":"22","edits":[]},
                {"payment_intent":"b","own":false,"room_minor":"9","edits":[["edit\u0021","8"]]}
            ],
            "credits":[{"id":"c","source_edit_id":"edit!","amount_minor":"4","tax_minor":"3"}],
            "prior":[{"credit_id":"c","amount_minor":"5"}]
        }"#;
        let ordered = br#"["5","3",
            [["a",true,"22",[]],["b",false,"9",[["edit!","8"]]]],
            [["c","edit\u0021","4","3"]],
            [{"credit_id":"\u0063","amount_minor":"5"}]
        ]"#;
        let expected = Plan {
            legs: vec![Leg { index: 1, amount_minor: Minor(2) }, Leg { index: 0, amount_minor: Minor(3) }],
            rest_minor: Minor(0),
        };
        assert_eq!(run(named), serde_json::to_vec(&expected).unwrap());
        assert_eq!(run(ordered), run(named));
    }

    proptest! {
        #[test]
        fn conserve_payment_room(
            amount in 0..=i64::MAX,
            budget in 0..=i64::MAX,
            rooms in prop::collection::vec(0..=i64::MAX, 0..30),
            credits in prop::collection::vec(0..=i64::MAX, 0..20)
        ) {
            let request = Request {
                amount_minor: Minor(amount),
                preferred_minor: Minor(budget),
                payments: rooms.iter().enumerate().map(|(index, room)| Payment {
                    payment_intent: Id(index.to_string().into()),
                    own: index == 0,
                    room_minor: Minor(*room),
                    edits: vec![(Id("A".into()), Minor(room / 2)), (Id("B".into()), Minor(room / 2))],
                }).collect(),
                credits: credits.iter().enumerate().map(|(index, gross)| Credit {
                    id: Id(index.to_string().into()),
                    source_edit_id: [None, Some(Id("A".into())), Some(Id("B".into()))][index % 3].clone(),
                    amount_minor: Minor(*gross),
                    tax_minor: Minor(0),
                }).collect(),
                prior: vec![],
            };
            let plan = allocate(&request).unwrap();
            let mut seen = HashSet::new();
            let mut total = i128::from(plan.rest_minor.0);
            for leg in plan.legs {
                prop_assert!(seen.insert(leg.index));
                prop_assert!((1..=rooms[leg.index]).contains(&leg.amount_minor.0));
                total += i128::from(leg.amount_minor.0);
            }
            prop_assert_eq!(total, i128::from(amount));
            let capacity: i128 = rooms.into_iter().map(i128::from).sum();
            prop_assert_eq!(i128::from(plan.rest_minor.0), (total - capacity).max(0));
        }
    }
}
