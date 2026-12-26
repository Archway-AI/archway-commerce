//! Refund one amount to its funding payments. A payment can cover several edits and
//! an edit can span payments. Keep the payment's total room and each share separate.

use crate::model::{ErrorBody, Minor, Output};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet, VecDeque};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Payment {
    payment_intent: String,
    own: bool,
    room_minor: Minor,
    edits: Vec<(String, Minor)>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Credit {
    id: String,
    source_edit_id: Option<String>,
    amount_minor: Minor,
    tax_minor: Minor,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Prior {
    credit_id: Option<String>,
    payment_intent: Option<String>,
    source_edit_id: Option<String>,
    amount_minor: Minor,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Request {
    amount_minor: Minor,
    preferred_minor: Minor,
    payments: Vec<Payment>,
    credits: Vec<Credit>,
    prior: Vec<Prior>,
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
    let mut sources: HashMap<Option<&String>, VecDeque<(usize, i64)>> = HashMap::new();
    let mut intents = HashSet::new();
    let mut room = Vec::with_capacity(request.payments.len());
    for (index, payment) in request.payments.iter().enumerate() {
        let intent = &payment.payment_intent;
        if intent.is_empty() || !intents.insert(intent) {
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
            if edit.is_empty() || !seen.insert(edit) {
                return Err("missing or duplicate edit allocation");
            }
            let paid = used_shares.get(&(intent, edit)).copied().unwrap_or(0);
            let left = amount(*allocated)? - paid;
            if left > 0 {
                sources.entry(Some(edit)).or_default().push_back((index, left));
            }
        }
    }

    let mut credits = HashSet::new();
    let mut preferred = vec![0; room.len()];
    for credit in &request.credits {
        if credit.id.is_empty() || !credits.insert(&credit.id) {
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
    let mut legs = Vec::new();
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
                    payment_intent: index.to_string(),
                    own: index == 0,
                    room_minor: Minor(*room),
                    edits: vec![("A".into(), Minor(room / 2)), ("B".into(), Minor(room / 2))],
                }).collect(),
                credits: credits.iter().enumerate().map(|(index, gross)| Credit {
                    id: index.to_string(),
                    source_edit_id: [None, Some("A".into()), Some("B".into())][index % 3].clone(),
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
