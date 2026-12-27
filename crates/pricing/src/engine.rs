//! The pricing rules. One pure function, `price`, turns a `Request` into a `Response`.
//!
//! Order of work, and why:
//!  1. Line prices: a scheduled sale price replaces the list price while its window is open (it never raises a price).
//!  2. Every candidate discount is judged on its own against the undiscounted lines. A rejected one keeps its reason.
//!  3. Selection: the eligible candidates, best saving first, join the set when they can combine with every member
//!     (both discounts must allow the other's class). A failed stage minimum reopens selection if a rival could now compete.
//!  4. Application: buy X get Y, then other product discounts, order, and shipping. Minimums use each stage's opening
//!     balance. Each discount takes at most what the earlier ones left, so
//!     the discounts together can never pass the subtotal and no line goes negative.
//!  5. Shipping: the zone for the destination, the rates that fit, free-over thresholds, then free-shipping discounts.
//!  6. Tax: zero, or the amount Stripe Tax reported. On a tax-inclusive market the prices, the discounts taken off them and shipping already
//!     hold the tax: the total is what the shopper sees, the tax is the part of it that is tax, and the subtotal and shipping without that tax
//!     are reported beside it (the stored net and tax of docs/payments-wave3-routing-tax-inclusive-adr.md section 2.1).
//!  7. Gift cards: a payment, not a discount. They pay the total (items, shipping and tax) in the order entered, each up to its own
//!     balance, and the total itself does not change. What is left to pay is never below zero, and never below the price of the
//!     gift card lines: a gift card does not pay for a gift card (Shopify's rule). No discount applies to a gift card line either
//!     (`matching_lines`), so a card is always bought at its face value, in money.
//!
//! All sums use i128. Every input is held to the i64 range and the subtotal is checked once, so no product below can overflow
//! (the biggest is two i64 values multiplied, which is under 2^127).

use crate::model::*;
use std::borrow::Cow;
use std::cell::OnceCell;
use std::hash::Hash;
use std::collections::{BTreeSet, HashMap, HashSet, hash_map::Entry};

pub const VERSION: &str = env!("CARGO_PKG_VERSION");

#[derive(Debug)]
pub struct Failure {
    pub code: &'static str,
    pub message: String,
}

fn fail<T>(code: &'static str, message: &str) -> Result<T, Failure> {
    Err(Failure { code, message: message.to_string() })
}

type R<T> = Result<T, Failure>;

const MAX: i128 = i64::MAX as i128;

const NOT_FOUND: &str = "DISCOUNT_NOT_FOUND";
const INACTIVE: &str = "DISCOUNT_CURRENTLY_INACTIVE";
const USAGE_LIMIT: &str = "DISCOUNT_USAGE_LIMIT_REACHED";
const NOT_IN_RANGE: &str = "DISCOUNT_PURCHASE_NOT_IN_RANGE";
const QUANTITY_NOT_IN_RANGE: &str = "DISCOUNT_QUANTITY_NOT_IN_RANGE";
const NOT_HONOURED: &str = "DISCOUNT_CODE_NOT_HONOURED";
const NO_ENTITLED_LINES: &str = "DISCOUNT_NO_ENTITLED_LINE_ITEMS";
const NO_ENTITLED_SHIPPING: &str = "DISCOUNT_NO_ENTITLED_SHIPPING_LINES";
const CUSTOMER_MISSING: &str = "DISCOUNT_ELIGIBLE_CUSTOMER_MISSING";
const CUSTOMER_NOT_ELIGIBLE: &str = "DISCOUNT_CUSTOMER_NOT_ELIGIBLE";
const CUSTOMER_USAGE_LIMIT: &str = "DISCOUNT_CUSTOMER_USAGE_LIMIT_REACHED";

struct L<'a, Id> {
    src: &'a Line<Id>,
    unit: i128,
    sale: bool,
    qty: i128,
    subtotal: i128,
    total: i128,
    // A partial product discount disqualifies a buy unit, but only a free unit leaves the ordinary quantity count.
    product_discounted: i128,
    free: i128,
    allocs: Vec<(usize, i128)>,
}

enum State {
    Rejected(&'static str),
    FailedMinimum(&'static str),
    Eligible { potential: i128 },
    Applied { amount: i128 },
}

struct Cand<'a, Id> {
    def: Option<&'a Discount<Id>>,
    requested: Option<&'a str>,
    state: State,
    blocks_rival: bool,
    shipping_amount: i128,
    matched_lines: Option<Cow<'a, [usize]>>,
}

impl<'a, Id> Cand<'a, Id> {
    fn new(def: Option<&'a Discount<Id>>, requested: Option<&'a str>) -> Self {
        Self {
            def, requested, state: State::Rejected(NOT_FOUND), blocks_rival: false,
            shipping_amount: 0, matched_lines: None,
        }
    }
}

fn discount_candidates<Id>(req: &Request<Id>) -> Vec<Cand<'_, Id>> {
    let mut cands = Vec::new();
    let mut pending = HashMap::new();
    for code in &req.codes {
        if let Entry::Vacant(slot) = pending.entry(code.to_lowercase()) {
            slot.insert(cands.len());
            cands.push(Cand::new(None, Some(code)));
        }
    }
    // Keep the first definition for each requested code and append automatic offers in definition order.
    for def in &req.discounts {
        if def.method == Method::Automatic {
            cands.push(Cand::new(Some(def), None));
        } else if !pending.is_empty()
            && let Some(code) = &def.code
            && let Some(i) = pending.remove(&code.to_lowercase())
        {
            cands[i].def = Some(def);
        }
    }
    cands
}

fn half_up(numerator: i128, denominator: i128) -> i128 {
    (numerator + denominator / 2) / denominator
}

/// Membership stays fixed through discount selection, allocation and retries. Balances change.
/// Repeated product and collection scopes can share a mapping from target IDs to eligible lines.
struct DiscountPools<'a, Id> {
    cart_wide: OnceCell<EligibleLines>,
    products: Option<HashMap<&'a Id, Vec<usize>>>,
    collections: CollectionIndex<'a, Id>,
}

enum CollectionIndex<'a, Id> {
    Scan,
    Common(&'a Id),
    Uniform(HashSet<&'a Id>),
    ById(HashMap<&'a Id, Vec<usize>>),
}

impl<'a, Id: Eq + Hash> DiscountPools<'a, Id> {
    const MIN_LINES: usize = 16;
    const MIN_SCOPES: usize = 4;
    const MAX_TARGETS: usize = 250;

    fn new(lines: &[L<'a, Id>], cands: &[Cand<'a, Id>]) -> Self {
        Self {
            cart_wide: OnceCell::new(),
            products: Self::index_products(lines, cands),
            collections: Self::index_collections(lines, cands),
        }
    }

    fn index_products(lines: &[L<'a, Id>], cands: &[Cand<'a, Id>]) -> Option<HashMap<&'a Id, Vec<usize>>> {
        // Index products in the cart once instead of searching each offer for every line.
        let targeted = |scope, ids: &[Id]| scope == Scope::Products && (1..=Self::MAX_TARGETS).contains(&ids.len());
        let scopes = cands.iter().filter_map(|c| c.def)
            .filter(|d| d.active && d.kind != Kind::FreeShipping)
            .filter(|d| {
                targeted(d.applies_to, &d.product_ids)
                    || (d.kind == Kind::BuyXGetY && targeted(d.get_applies_to, &d.get_product_ids))
            });
        if lines.len() < Self::MIN_LINES || scopes.take(Self::MIN_SCOPES).count() < Self::MIN_SCOPES {
            return None;
        }
        let mut products = HashMap::<&Id, Vec<usize>>::with_capacity(lines.len());
        for (i, line) in lines.iter().enumerate() {
            if !line.src.gift_card && line.src.discountable {
                products.entry(&line.src.product_id).or_default().push(i);
            }
        }
        Some(products)
    }

    fn index_collections(lines: &[L<'a, Id>], cands: &[Cand<'a, Id>]) -> CollectionIndex<'a, Id> {
        let scopes = cands.iter().filter_map(|c| c.def)
            .filter(|d| d.active && d.kind != Kind::FreeShipping)
            .flat_map(|d| {
                let buy = (d.applies_to == Scope::Collections).then_some(&d.collection_ids);
                let get = (d.kind == Kind::BuyXGetY && d.get_applies_to == Scope::Collections)
                    .then_some(&d.get_collection_ids);
                buy.into_iter().chain(get)
            })
            .filter(|ids| !ids.is_empty() && ids.len() <= Self::MAX_TARGETS);
        // A few small scans cost less than building the reverse index.
        if lines.len() < Self::MIN_LINES || scopes.clone().take(Self::MIN_SCOPES).count() < Self::MIN_SCOPES {
            return CollectionIndex::Scan;
        }
        // Test just one candidate. Once a line has an ID shared by every indexed
        // scope (including buy and get), its remaining IDs cannot add any matches.
        let common = scopes.clone().next().and_then(|ids| ids.first())
            .filter(|&id| scopes.clone().all(|ids| ids.contains(id)));
        // If every discountable line belongs to that collection, each of these
        // scopes can borrow the cart-wide pool. Keep the original scope for ranking.
        let mut memberships = lines.iter().filter(|line| !line.src.gift_card && line.src.discountable)
            .map(|line| &line.src.collection_ids);
        if let Some(id) = common && memberships.clone().all(|ids| ids.contains(id)) {
            return CollectionIndex::Common(id);
        }
        // Personalization and variants can split one product across several lines.
        // Match each offer once when all eligible lines have identical memberships.
        if let Some(first) = memberships.next() && first.len() <= Self::MAX_TARGETS && memberships.all(|ids| ids == first) {
            return CollectionIndex::Uniform(first.iter().collect());
        }
        // Size the lookup by the smaller input. Preselect offer IDs only when that
        // saves space over indexing every collection present in the cart.
        let targets: usize = scopes.clone().map(Vec::len).sum();
        let memberships: usize = lines.iter().map(|line| line.src.collection_ids.len()).sum();
        let mut collections = HashMap::<&Id, Vec<usize>>::with_capacity(targets.min(memberships));
        if targets < memberships {
            for ids in scopes {
                for id in ids {
                    collections.entry(id).or_default();
                }
            }
        }
        for (i, line) in lines.iter().enumerate() {
            if line.src.gift_card || !line.src.discountable {
                continue;
            }
            for id in &line.src.collection_ids {
                let indices = if targets < memberships {
                    collections.get_mut(id)
                } else {
                    Some(collections.entry(id).or_default())
                };
                if let Some(indices) = indices && indices.last() != Some(&i) {
                    indices.push(i);
                }
                if common == Some(id) {
                    break;
                }
            }
        }
        CollectionIndex::ById(collections)
    }

    fn covers_cart(&self, scope: Scope, ids: &[Id]) -> bool {
        match (&self.collections, scope) {
            (_, Scope::All) => true,
            (CollectionIndex::Common(id), Scope::Collections) => ids.contains(id),
            (CollectionIndex::Uniform(memberships), Scope::Collections) => ids.iter().any(|id| memberships.contains(id)),
            _ => false,
        }
    }

    /// Overlapping targets and duplicate IDs must not duplicate allocations or change rounding order.
    fn indexed_lines(&self, scope: Scope, ids: &[Id], line_count: usize) -> Option<Vec<usize>> {
        let index = match (scope, &self.collections) {
            (Scope::Products, _) => self.products.as_ref()?,
            (Scope::Collections, CollectionIndex::ById(index)) => index,
            // A matching uniform scope has already taken the cart-wide path.
            (Scope::Collections, CollectionIndex::Uniform(_)) => return Some(Vec::new()),
            _ => return None,
        };
        if ids.len() > Self::MAX_TARGETS {
            return None;
        }
        if index.is_empty() {
            return Some(Vec::new());
        }
        let mut matches = vec![false; line_count];
        for id in ids {
            if let Some(indices) = index.get(id) {
                // A line has only one product, so a marked first line means this entire product was seen.
                if scope == Scope::Products && indices.first().is_some_and(|&i| matches[i]) {
                    continue;
                }
                for &i in indices {
                    matches[i] = true;
                }
            }
        }
        Some((0..line_count).filter(|&i| matches[i]).collect())
    }
}

fn matching_lines<Id: Eq + Hash>(
    scope: Scope, products: &[Id], collections: &[Id], lines: &[L<'_, Id>], pools: &DiscountPools<'_, Id>,
) -> Vec<usize> {
    let scope = if pools.covers_cart(scope, collections) { Scope::All } else { scope };
    let targets = match scope {
        Scope::All => &[][..],
        Scope::Products => products,
        Scope::Collections => collections,
    };
    if let Some(indices) = pools.indexed_lines(scope, targets, lines.len()) {
        return indices;
    }
    // Longer lists cost more to index when a small cart matches the first few IDs.
    let min_lines = if targets.len() >= 64 { 32 } else { 16 };
    let index = (lines.len() >= min_lines && targets.len() >= 16)
        .then(|| targets.iter().collect::<HashSet<_>>());
    let includes = |id: &Id| match &index {
        Some(ids) => ids.contains(id),
        None => targets.contains(id),
    };
    let eligible = |line: &Line<Id>| {
        !line.gift_card && line.discountable && match scope {
            Scope::All => true,
            Scope::Products => includes(&line.product_id),
            Scope::Collections => line.collection_ids.iter().any(includes),
        }
    };
    (0..lines.len()).filter(|&i| eligible(lines[i].src)).collect()
}

fn buy_set<Id: Eq + Hash>(def: &Discount<Id>, lines: &[L<'_, Id>], pools: &DiscountPools<'_, Id>) -> Vec<usize> {
    matching_lines(def.applies_to, &def.product_ids, &def.collection_ids, lines, pools)
}

/// Each non-BXGY stage uses its opening balances, even after an earlier offer allocates a share.
fn stage_totals<Id>(lines: &[L<'_, Id>], eligible: impl Iterator<Item = usize>, base: &[i128]) -> (i128, i128) {
    let (mut value, mut units) = (0, 0);
    for i in eligible {
        let line = &lines[i];
        value += base[i];
        if base[i] > 0 || line.subtotal == 0 {
            units += line.qty - line.free;
        }
    }
    (value, units)
}

fn minimum_failure<Id>(def: &Discount<Id>, value: i128, units: i128) -> Option<&'static str> {
    if value < def.minimum_subtotal_minor.map_or(0, |m| m.0 as i128) {
        return Some(NOT_IN_RANGE);
    }
    if units < def.minimum_quantity as i128 || (def.kind == Kind::BuyXGetY && units < def.buy_quantity as i128) {
        return Some(QUANTITY_NOT_IN_RANGE);
    }
    None
}

/// Buy X get Y: the free units come off the cheapest eligible "get" units first. Returns the amount taken off each line.
fn buy_x_get_y<Id: Eq + Hash>(
    def: &Discount<Id>, lines: &[L<'_, Id>], buy: &[usize], pools: &DiscountPools<'_, Id>,
) -> Vec<(usize, i128, i128)> {
    let (x, y) = (def.buy_quantity as i128, def.get_quantity as i128);
    if x < 1 || y < 1 {
        return vec![];
    }
    let mut order = if def.get_applies_to == Scope::All {
        buy.to_vec()
    } else {
        matching_lines(def.get_applies_to, &def.get_product_ids, &def.get_collection_ids, lines, pools)
    };
    let bought: i128 = buy.iter().map(|&i| lines[i].qty - lines[i].product_discounted).sum();
    // A distinct get pool can only supply its available units. The loop runs out of lines at that cap.
    let free_units = if buy == order { bought / (x + y) * y } else { bought / x * y };
    order.sort_unstable_by_key(|&i| (lines[i].unit, i));
    let mut remaining = free_units;
    let mut taken = vec![];
    for i in order {
        if remaining == 0 {
            break;
        }
        let units = remaining.min(lines[i].qty);
        let per_unit = half_up(lines[i].unit * def.basis_points as i128, 10_000);
        let amount = (units * per_unit).min(lines[i].total);
        remaining -= units;
        if amount > 0 {
            taken.push((i, amount, units));
        }
    }
    taken
}

/// Shares `amount` across `lines` in proportion to what each still costs. Cumulative rounding keeps the shares exact.
fn allocate<Id>(lines: &mut [L<'_, Id>], eligible: &[usize], amount: i128, whole: i128, cand: usize) {
    // amount and running are bounded by whole. When whole fits in 32 bits,
    // the product fits in 64 and Wasm can divide it in one instruction.
    let narrow = whole <= u32::MAX as i128;
    let (mut running, mut allocated) = (0i128, 0i128);
    for &i in eligible {
        running += lines[i].total;
        let upto = if narrow {
            (amount as u64 * running as u64 / whole as u64) as i128
        } else {
            amount * running / whole
        };
        let share = upto - allocated;
        if share > 0 {
            lines[i].allocs.push((cand, share));
            lines[i].total -= share;
        }
        allocated = upto;
    }
}

fn matches_region(country: &str, destination: &str, code: &str) -> bool {
    let expected = if code.contains('-') {
        destination
    } else if let Some(local) = destination.strip_prefix(country).and_then(|s| s.strip_prefix('-')) {
        local
    } else {
        return false;
    };
    if code.is_ascii() { code.eq_ignore_ascii_case(expected) } else { code.to_uppercase() == expected }
}

fn delivery_rates<'a>(config: &'a ShippingConfig, destination: Option<&Destination>) -> Cow<'a, [Rate]> {
    if config.zones.is_empty() {
        return Cow::Owned(vec![Rate {
            id: "standard".into(),
            name: "Standard shipping".into(),
            kind: RateKind::Flat,
            amount_minor: config.fallback_flat_minor,
            position: 0,
            min_weight_grams: None,
            max_weight_grams: None,
            min_subtotal_minor: None,
            max_subtotal_minor: None,
            free_over_minor: None,
        }]);
    }
    if let Some(dest) = destination {
        let country = dest.country.to_uppercase();
        let region = dest.region.as_deref().filter(|r| !r.is_empty()).map(|r| {
            let region = r.to_uppercase();
            if region.contains('-') { region } else { format!("{country}-{region}") }
        });
        // The most specific zone wins: a listed region, then a listed country, then the rest of the world.
        let mut best: Option<(u8, &Zone)> = None;
        for zone in &config.zones {
            let by_country = zone.countries.iter().any(|c| c.eq_ignore_ascii_case(&country));
            let rest = zone.countries.iter().any(|c| c == "*");
            let score = if zone.regions.is_empty() {
                if by_country { 2 } else if rest { 1 } else { continue }
            } else if by_country && region.as_ref().is_some_and(|r| zone.regions.iter().any(|z| matches_region(&country, r, z))) {
                3
            } else {
                continue;
            };
            let better = match best {
                None => true,
                Some((s, z)) => score > s || (score == s && (zone.position, &zone.id) < (z.position, &z.id)),
            };
            if better {
                best = Some((score, zone));
            }
        }
        if let Some((_, zone)) = best {
            return Cow::Borrowed(&zone.rates);
        }
    }
    Cow::Borrowed(&[])
}

struct ShippingRates<'a> {
    delivery: Cow<'a, [Rate]>,
    pickup: &'a [Rate],
    hidden_ids: &'a BTreeSet<String>,
    selected_id: Option<&'a str>,
    weight: i128,
}

struct QuotedRate<'a> {
    rate: &'a Rate,
    pickup: bool,
    amount: i128,
    free: bool,
}

impl QuotedRate<'_> {
    // Local delivery sits in the pickup list for zone lookup but competes as a delivery.
    fn preference(&self, selected_id: Option<&str>, amount: i128) -> (bool, bool, i128, i64, &str) {
        let id = self.rate.id.as_str();
        (Some(id) != selected_id, self.rate.kind == RateKind::Pickup, amount, self.rate.position, id)
    }
}

impl ShippingRates<'_> {
    fn preferred_amount(&self, basis: i128) -> Option<i128> {
        self.quotes(basis)
            .min_by(|a, b| a.preference(self.selected_id, a.amount).cmp(&b.preference(self.selected_id, b.amount)))
            .map(|q| q.amount)
    }

    fn quotes(&self, basis: i128) -> impl Iterator<Item = QuotedRate<'_>> {
        let delivery = self.delivery.iter().filter(|r| r.kind != RateKind::Pickup).map(|r| (false, r));
        let pickup = self.pickup.iter().map(|r| (true, r));
        delivery.chain(pickup).filter(move |(_, rate)| {
            !self.hidden_ids.contains(&rate.id)
                && rate.min_weight_grams.is_none_or(|m| self.weight >= m as i128)
                && rate.max_weight_grams.is_none_or(|m| self.weight <= m as i128)
                && rate.min_subtotal_minor.is_none_or(|m| basis >= m.0 as i128)
                && rate.max_subtotal_minor.is_none_or(|m| basis <= m.0 as i128)
        }).map(move |(pickup, rate)| {
            let free = rate.free_over_minor.is_some_and(|t| basis >= t.0 as i128);
            QuotedRate { rate, pickup, amount: if free { 0 } else { rate.amount_minor.0 as i128 }, free }
        })
    }
}

fn to_minor(value: i128, what: &str) -> R<Minor> {
    i64::try_from(value).map(Minor).or_else(|_| fail("OVERFLOW", &format!("{what} is too large")))
}

fn in_window(now: i64, starts: Option<i64>, ends: Option<i64>) -> bool {
    starts.is_none_or(|s| now >= s) && ends.is_none_or(|e| now < e)
}

/// A conflict needs just one earlier discount that refuses this class or belongs to a class
/// the candidate refuses. While that discount stays, the rival cannot join even if others fail.
fn select_discounts<Id>(cands: &mut [Cand<'_, Id>], ranked: &[usize], chosen: &mut Vec<usize>) {
    chosen.clear();
    const CLASSES: [Class; 3] = [Class::Product, Class::Order, Class::Shipping];
    let mut member_by_class = [None::<usize>; CLASSES.len()];
    let mut blocker_for_class = [None; CLASSES.len()];
    for &i in ranked {
        let d = cands[i].def.expect("eligible");
        let conflict = blocker_for_class[d.class as usize].or_else(|| {
            CLASSES.into_iter()
                .filter(|&class| !d.combines_with.with(class))
                .find_map(|class| member_by_class[class as usize])
        });
        if let Some(j) = conflict {
            cands[j].blocks_rival = true;
            cands[i].state = State::Rejected(NOT_HONOURED);
            continue;
        }
        cands[i].blocks_rival = false;
        chosen.push(i);
        member_by_class[d.class as usize] = Some(i);
        for class in CLASSES {
            if !d.combines_with.with(class) {
                blocker_for_class[class as usize] = Some(i);
            }
        }
    }
}

/// A failed minimum changes no balances. Only retry when removing the discount could admit a rival.
fn try_apply_discounts<Id: Eq + Hash>(
    lines: &mut [L<'_, Id>], cands: &mut [Cand<'_, Id>], chosen: &[usize], pools: &DiscountPools<'_, Id>,
    rates: Option<&ShippingRates<'_>>,
) -> bool {
    let mut stage = None;
    let mut base = Vec::new();
    let mut cart_totals = None;
    let mut shipping_totals = None;
    let mut shipping_amount = None;
    let mut spent = 0;
    for &i in chosen {
        let def = cands[i].def.expect("chosen");
        let next = (def.class, def.kind == Kind::BuyXGetY);
        if stage != Some(next) {
            stage = Some(next);
            cart_totals = None;
            shipping_totals = None;
            spent = 0;
            base.clear();
            base.extend(lines.iter().map(|l| l.total));
        }
        let eligible = match cands[i].matched_lines.as_deref() {
            Some(indices) => indices,
            None if def.kind == Kind::FreeShipping => &[],
            None => &buy_set(def, lines, pools),
        };
        // Only a cart-wide match borrows its indices. Reuse that decision across retries.
        let cart_wide = matches!(cands[i].matched_lines, Some(Cow::Borrowed(_)));
        let (value, units) = match def.kind {
            // Every gift can change which full-price units qualify for the next offer.
            Kind::BuyXGetY => eligible.iter().fold((0, 0), |(value, units), &k| {
                let line = &lines[k];
                let full_price = line.qty - line.product_discounted;
                (value + full_price * line.unit, units + full_price)
            }),
            // Shipping thresholds include gift cards and non-discountable merchandise.
            Kind::FreeShipping => *shipping_totals.get_or_insert_with(|| stage_totals(lines, 0..lines.len(), &base)),
            _ if cart_wide => *cart_totals.get_or_insert_with(|| stage_totals(lines, eligible.iter().copied(), &base)),
            _ => stage_totals(lines, eligible.iter().copied(), &base),
        };
        // A compatible item or order discount can change which rate qualifies.
        // Resolve once for this stage and let a failed offer release a competing discount.
        let failure = minimum_failure(def, value, units).or_else(|| {
            if def.kind != Kind::FreeShipping { return None; }
            let amount = (*shipping_amount.get_or_insert_with(|| rates?.preferred_amount(value)))?;
            (amount == 0 || def.max_shipping_minor.is_some_and(|cap| amount > cap.0 as i128))
                .then_some(NO_ENTITLED_SHIPPING)
        });
        if let Some(reason) = failure {
            cands[i].state = State::FailedMinimum(reason);
            if cands[i].blocks_rival {
                return false;
            }
            continue;
        }
        if def.kind == Kind::FreeShipping {
            cands[i].state = State::Applied { amount: 0 };
            continue;
        }
        let amount = match def.kind {
            Kind::BuyXGetY => {
                let taken = buy_x_get_y(def, lines, eligible, pools);
                let amount: i128 = taken.iter().map(|t| t.1).sum();
                for (k, share, units) in taken {
                    let line = &mut lines[k];
                    line.product_discounted = (line.product_discounted + units).min(line.qty);
                    if def.basis_points == 10_000 {
                        line.free = (line.free + units).min(line.qty);
                    }
                    line.allocs.push((i, share));
                    line.total -= share;
                }
                amount
            }
            Kind::Percentage | Kind::FixedAmount => {
                let wanted = if def.kind == Kind::Percentage {
                    half_up(value * def.basis_points as i128, 10_000)
                } else {
                    def.amount_minor.map_or(0, |m| m.0 as i128)
                };
                // Every allocation in this stage draws from a subset of the cart-wide pool.
                let remaining = if cart_wide {
                    value - spent
                } else {
                    eligible.iter().map(|&k| lines[k].total).sum()
                };
                let amount = wanted.min(remaining);
                if remaining > 0 && amount > 0 {
                    allocate(lines, eligible, amount, remaining, i);
                    spent += amount;
                }
                amount
            }
            Kind::FreeShipping => 0,
        };
        // A discount that comes to nothing is not applied: applying it would count a use of its code for no discount.
        cands[i].state = if amount == 0 { State::Rejected(NO_ENTITLED_LINES) } else { State::Applied { amount } };
    }

    true
}

pub fn price(req: &Request) -> R<Response> {
    price_request(req)
}

pub(crate) fn price_request<Id: Eq + Hash>(req: &Request<Id>) -> R<Response> {
    if req.currency.len() != 3 || !req.currency.bytes().all(|b| b.is_ascii_uppercase()) {
        return fail("INVALID_REQUEST", "currency must be three uppercase letters");
    }

    // 1. Lines.
    let mut lines = Vec::with_capacity(req.lines.len());
    let mut subtotal: i128 = 0;
    let mut quantity: i128 = 0;
    for src in &req.lines {
        if src.unit_minor.0 < 0 || src.quantity < 0 || src.weight_grams < 0 {
            return fail("NEGATIVE_AMOUNT", "Negative cart line price or quantity");
        }
        let list = src.unit_minor.0 as i128;
        let sale = src
            .scheduled
            .iter()
            .filter(|s| in_window(req.now, Some(s.starts_at), s.ends_at))
            .min_by_key(|s| (-(s.starts_at as i128), s.price_minor.0))
            .map(|s| s.price_minor.0 as i128)
            .filter(|&p| p >= 0 && p < list);
        let unit = sale.unwrap_or(list);
        let qty = src.quantity as i128;
        quantity += qty;
        let line_subtotal = unit * qty;
        if line_subtotal > MAX {
            return fail("OVERFLOW", "A cart line is too large");
        }
        subtotal += line_subtotal;
        if subtotal > MAX {
            return fail("OVERFLOW", "The cart subtotal is too large");
        }
        lines.push(L { src, unit, sale: sale.is_some(), qty, subtotal: line_subtotal, total: line_subtotal, product_discounted: 0, free: 0, allocs: vec![] });
    }

    // 2. Candidates, each judged alone.
    let mut cands = discount_candidates(req);

    let any_ships = lines.iter().any(|l| l.src.requires_shipping);
    // Discounts change the subtotal, but the destination and shipping weight stay fixed.
    let selected_id = req.shipping.as_ref().and_then(|cfg| cfg.selected_id.as_deref());
    let rates = req.shipping.as_ref().filter(|_| any_ships).map(|cfg| ShippingRates {
        selected_id,
        delivery: delivery_rates(cfg, req.destination.as_ref()),
        pickup: &cfg.pickup,
        hidden_ids: &cfg.hidden_ids,
        weight: lines.iter().filter(|l| l.src.requires_shipping).map(|l| l.qty * l.src.weight_grams as i128).sum(),
    });
    let shipping_before = rates.as_ref()
        .filter(|_| cands.iter().any(|c| c.def.is_some_and(|d| d.kind == Kind::FreeShipping)))
        .and_then(|rates| rates.preferred_amount(subtotal)).unwrap_or(0);

    // Cart-wide offers share their original pool. Stage minimums still use current balances.
    let pools = DiscountPools::new(&lines, &cands);
    for cand in &mut cands {
        cand.state = judge(cand, req, &lines, subtotal, any_ships.then_some(quantity), shipping_before, &pools)?;
    }

    // 3. Rank once. Conflicts are provisional until all selected discounts pass their stage minimums.
    let mut ranked: Vec<usize> = (0..cands.len()).filter(|&i| matches!(cands[i].state, State::Eligible { .. })).collect();
    ranked.sort_by_key(|&i| {
        let State::Eligible { potential } = cands[i].state else { unreachable!() };
        (std::cmp::Reverse(potential), &cands[i].def.expect("eligible").id)
    });
    // Whole-order codes retain their legacy entry-order caps and rounding unless another rule
    // can observe which lines the rounding left money on.
    let stable_order = ranked.iter().any(|&i| {
        let d = cands[i].def.expect("eligible");
        (d.class == Class::Order && d.applies_to != Scope::All)
            || (d.class == Class::Shipping && (d.minimum_quantity > 0 || d.minimum_subtotal_minor.is_some()))
    });
    let mut chosen: Vec<usize> = vec![];
    loop {
        select_discounts(&mut cands, &ranked, &mut chosen);

        // 4. Use stable product ordering so overlapping scopes always leave the same order base.
        chosen.sort_by_key(|&i| {
            let d = cands[i].def.expect("chosen");
            let key = if d.class == Class::Order && !stable_order { "" } else { d.id.as_str() };
            (d.class, d.kind != Kind::BuyXGetY, key, i)
        });
        if try_apply_discounts(&mut lines, &mut cands, &chosen, &pools, rates.as_ref()) {
            break;
        }
        ranked.retain(|&i| !matches!(cands[i].state, State::FailedMinimum(_)));
        for line in &mut lines {
            line.total = line.subtotal;
            line.product_discounted = 0;
            line.free = 0;
            line.allocs.clear();
        }
    }

    let item_total: i128 = lines.iter().map(|l| l.total).sum();
    let discount: i128 = subtotal - item_total;

    // 5. Shipping.
    let mut shipping = ShippingResult { required: any_ships, covered: true, selected_id: None, options: vec![] };
    let mut shipping_minor: i128 = 0;
    let mut shipping_discount: i128 = 0;
    if let Some(rates) = &rates {
        // A rate needs just one covering offer. Use the highest cap for every quote,
        // then credit the first covering offer in application order on the chosen rate.
        let mut applied_free = chosen.iter().filter_map(|&i| {
            let def = cands[i].def?;
            (def.kind == Kind::FreeShipping && matches!(cands[i].state, State::Applied { .. }))
                .then(|| (i, def.max_shipping_minor.map_or(MAX, |m| m.0 as i128)))
        });
        let highest_cap = applied_free.clone().map(|(_, cap)| cap).max();
        let mut priced: Vec<_> = rates.quotes(item_total).collect();
        priced.sort_by_key(|q| (q.pickup, q.rate.position, &q.rate.id));
        shipping.covered = !priced.is_empty();
        // The default option is the cheapest one that ships; local pickup is the default only when nothing else is offered, so a free pickup
        // rate does not make every order free of shipping until the shopper changes it.
        let mut best: Option<(bool, bool, i128, i64, &str)> = None;
        for opt in &priced {
            let discounted = if highest_cap.is_some_and(|cap| opt.amount <= cap) { 0 } else { opt.amount };
            let key = opt.preference(selected_id, discounted);
            if best.as_ref().is_none_or(|b| key < *b) {
                best = Some(key);
            }
            shipping.options.push(ShippingOption {
                id: opt.rate.id.clone(),
                title: opt.rate.name.clone(),
                kind: opt.rate.kind,
                amount_minor: to_minor(opt.amount, "A shipping rate")?,
                discounted_minor: to_minor(discounted, "A shipping rate")?,
                free: opt.free,
            });
        }
        if let Some((_, _, discounted, _, id)) = best {
            let chosen_opt = priced.iter().find(|o| o.rate.id == id).expect("the best option is one of the options");
            shipping_minor = discounted;
            shipping_discount = chosen_opt.amount - discounted;
            shipping.selected_id = Some(id.to_owned());
            if shipping_discount > 0
                && let Some((i, _)) = applied_free.find(|&(_, cap)| chosen_opt.amount <= cap)
            {
                cands[i].shipping_amount = shipping_discount;
            }
        }
    }

    // 6. Tax.
    let inclusive = req.tax.inclusive;
    let (tax_minor, shipping_tax, tax) = match req.tax.mode {
        TaxMode::None => (0i128, 0i128, TaxResult { mode: TaxMode::None, pending: false, inclusive, lines: vec![] }),
        TaxMode::Stripe => match &req.tax.stripe {
            None => (0, 0, TaxResult { mode: TaxMode::Stripe, pending: true, inclusive, lines: vec![] }),
            Some(s) => {
                if s.amount_minor.0 < 0 || s.shipping_amount_minor.0 < 0 || s.lines.iter().any(|l| l.amount_minor.0 < 0) {
                    return fail("NEGATIVE_AMOUNT", "Negative tax amount");
                }
                if !s.lines.is_empty() && s.lines.iter().map(|l| l.amount_minor.0 as i128).sum::<i128>() != s.amount_minor.0 as i128 {
                    return fail("TAX_MISMATCH", "The tax lines do not add up to the tax amount");
                }
                if s.shipping_amount_minor.0 > s.amount_minor.0 {
                    return fail("TAX_MISMATCH", "The tax on shipping is more than the tax amount");
                }
                let tax = TaxResult { mode: TaxMode::Stripe, pending: false, inclusive, lines: s.lines.clone() };
                (s.amount_minor.0 as i128, s.shipping_amount_minor.0 as i128, tax)
            }
        },
    };
    let gift_card_lines: i128 = lines.iter().filter(|l| l.src.gift_card).map(|l| l.total).sum();
    if inclusive && (shipping_tax > shipping_minor || tax_minor - shipping_tax > item_total - gift_card_lines) {
        return fail("TAX_EXCEEDS_GROSS", "The tax included in the prices is more than the taxable prices");
    }

    let total = if inclusive { item_total + shipping_minor } else { item_total + shipping_minor + tax_minor };

    // 7. Gift cards, up to the total less the gift card lines.
    let mut to_pay = total;
    let mut cards_may_pay = (total - gift_card_lines).max(0);
    let mut cards = vec![];
    let mut seen_cards = BTreeSet::new();
    for card in &req.gift_cards {
        if card.balance_minor.0 < 0 {
            return fail("NEGATIVE_AMOUNT", "A gift card balance cannot be negative");
        }
        if !seen_cards.insert(card.id.as_str()) {
            return fail("DUPLICATE_GIFT_CARD", "A gift card is on the cart twice");
        }
        let balance = card.balance_minor.0 as i128;
        let applied = cards_may_pay.min(balance);
        cards_may_pay -= applied;
        to_pay -= applied;
        cards.push(GiftCardResult { id: card.id.clone(), applied_minor: to_minor(applied, "A gift card payment")?, balance_after_minor: to_minor(balance - applied, "A gift card balance")? });
    }
    let discounts = cands.iter().map(|c| present(c)).collect::<Vec<_>>();
    let mut out_lines = Vec::with_capacity(lines.len());
    for l in &lines {
        out_lines.push(LineResult {
            id: l.src.id.clone(),
            quantity: l.src.quantity,
            unit_minor: to_minor(l.unit, "A unit price")?,
            list_minor: l.src.unit_minor,
            compare_at_minor: if l.sale { Some(l.src.unit_minor) } else { l.src.compare_at_minor },
            sale_applied: l.sale,
            subtotal_minor: to_minor(l.subtotal, "A line subtotal")?,
            total_minor: to_minor(l.total, "A line total")?,
            allocations: l
                .allocs
                .iter()
                .map(|&(i, a)| Ok(Allocation { discount_id: cands[i].def.expect("applied").id.clone(), amount_minor: to_minor(a, "A discount")? }))
                .collect::<R<Vec<_>>>()?,
        });
    }

    Ok(Response {
        engine_version: VERSION,
        currency: req.currency.clone(),
        subtotal_minor: to_minor(subtotal, "The subtotal")?,
        discount_minor: to_minor(discount, "The discount")?,
        shipping_minor: to_minor(shipping_minor, "Shipping")?,
        shipping_discount_minor: to_minor(shipping_discount, "The shipping discount")?,
        subtotal_net_minor: inclusive.then(|| to_minor(subtotal - (tax_minor - shipping_tax), "The subtotal without tax")).transpose()?,
        shipping_net_minor: inclusive.then(|| to_minor(shipping_minor - shipping_tax, "Shipping without tax")).transpose()?,
        tax_minor: to_minor(tax_minor, "Tax")?,
        total_minor: to_minor(total, "The total")?,
        gift_card_minor: to_minor(total - to_pay, "The gift card payment")?,
        payable_minor: to_minor(to_pay, "The amount to pay")?,
        gift_cards: cards,
        lines: out_lines,
        discounts,
        shipping,
        tax,
    })
}

fn present<Id>(c: &Cand<'_, Id>) -> DiscountResult {
    let (applicable, reason, amount) = match c.state {
        State::Applied { amount } => (true, None, amount),
        State::Rejected(reason) | State::FailedMinimum(reason) => (false, Some(reason), 0),
        State::Eligible { .. } => (false, Some(NO_ENTITLED_LINES), 0),
    };
    let amount_minor = Minor(amount.min(MAX) as i64);
    let shipping_amount_minor = Minor(c.shipping_amount.min(MAX) as i64);
    match c.def {
        None => DiscountResult {
            id: None,
            code: c.requested.map(str::to_owned),
            title: c.requested.unwrap_or_default().to_owned(),
            method: None,
            kind: None,
            class: None,
            applicable,
            reason,
            amount_minor,
            shipping_amount_minor,
            basis_points: None,
            value_amount_minor: None,
        },
        Some(d) => DiscountResult {
            id: Some(d.id.clone()),
            code: c.requested.map(str::to_owned),
            title: if d.title.is_empty() { d.code.clone().unwrap_or_default() } else { d.title.clone() },
            method: Some(d.method),
            kind: Some(d.kind),
            class: Some(d.class),
            applicable,
            reason,
            amount_minor,
            shipping_amount_minor,
            basis_points: matches!(d.kind, Kind::Percentage | Kind::BuyXGetY).then_some(d.basis_points),
            value_amount_minor: (d.kind == Kind::FixedAmount).then_some(d.amount_minor.unwrap_or_default()),
        },
    }
}

/// A discount that lists countries applies only to a destination among them, so never where the destination country is unknown.
fn covers_destination<Id>(def: &Discount<Id>, destination: Option<&Destination>) -> bool {
    let Some(countries) = def.countries.as_ref().filter(|c| !c.is_empty()) else { return true };
    let country = destination.map(|d| d.country.to_uppercase()).unwrap_or_default();
    !country.is_empty() && countries.iter().any(|c| c.to_uppercase() == country)
}

struct EligibleLines {
    indices: Vec<usize>,
    subtotal: i128,
    quantity: i128,
}

impl EligibleLines {
    fn new<Id: Eq + Hash>(def: &Discount<Id>, lines: &[L<'_, Id>], pools: &DiscountPools<'_, Id>) -> Self {
        let indices = buy_set(def, lines, pools);
        let subtotal = indices.iter().map(|&i| lines[i].subtotal).sum();
        let quantity = indices.iter().map(|&i| lines[i].qty).sum();
        Self { indices, subtotal, quantity }
    }
}

/// Whether one discount could apply to these lines on its own, and what it would save.
fn judge<'a, Id: Eq + Hash>(
    cand: &mut Cand<'a, Id>, req: &Request<Id>, lines: &[L<'_, Id>], subtotal: i128,
    shipping_quantity: Option<i128>, shipping_before: i128, pools: &'a DiscountPools<'_, Id>,
) -> R<State> {
    let reject = |reason| Ok(State::Rejected(reason));
    let Some(def) = cand.def else { return reject(NOT_FOUND) };
    if !def.active || !in_window(req.now, def.starts_at, def.ends_at) || !covers_destination(def, req.destination.as_ref()) {
        return reject(INACTIVE);
    }
    if def.usage_limit.is_some_and(|limit| def.used_count >= limit) {
        return reject(USAGE_LIMIT);
    }
    if matches!(def.kind, Kind::Percentage | Kind::BuyXGetY) && !(1..=10_000).contains(&def.basis_points) {
        return fail("INVALID_PERCENTAGE", "A percentage discount must be greater than 0% and at most 100%");
    }
    if def.amount_minor.is_some_and(|m| m.0 < 0) {
        return fail("NEGATIVE_AMOUNT", "Negative discount amount");
    }

    if !def.customer_ids.is_empty() {
        match &req.customer.id {
            None => return reject(CUSTOMER_MISSING),
            Some(id) if !def.customer_ids.contains(id) => return reject(CUSTOMER_NOT_ELIGIBLE),
            Some(_) => {}
        }
    }
    if def.once_per_customer && req.customer.used_discount_ids.contains(&def.id) {
        return reject(CUSTOMER_USAGE_LIMIT);
    }

    let min_subtotal = def.minimum_subtotal_minor.map_or(0, |m| m.0 as i128);
    if def.kind == Kind::FreeShipping {
        let Some(quantity) = shipping_quantity else { return reject(NO_ENTITLED_SHIPPING) };
        if subtotal < min_subtotal {
            return reject(NOT_IN_RANGE);
        }
        if quantity < def.minimum_quantity as i128 {
            return reject(QUANTITY_NOT_IN_RANGE);
        }
        // The ceiling excludes an expensive service entirely. It is not a partial credit.
        let potential = if def.max_shipping_minor.is_some_and(|m| shipping_before > m.0 as i128) { 0 } else { shipping_before };
        return Ok(State::Eligible { potential });
    }

    let cart_wide = pools.covers_cart(def.applies_to, &def.collection_ids);
    let (eligible, eligible_subtotal, eligible_quantity) = if cart_wide {
        let pool = pools.cart_wide.get_or_init(|| EligibleLines::new(def, lines, pools));
        (Cow::Borrowed(pool.indices.as_slice()), pool.subtotal, pool.quantity)
    } else {
        let pool = EligibleLines::new(def, lines, pools);
        (Cow::Owned(pool.indices), pool.subtotal, pool.quantity)
    };
    if eligible_subtotal < min_subtotal {
        return reject(NOT_IN_RANGE);
    }
    if eligible_quantity < def.minimum_quantity as i128 {
        return reject(QUANTITY_NOT_IN_RANGE);
    }
    if def.kind == Kind::FixedAmount && def.currency.as_deref().is_some_and(|c| c != req.currency) {
        return reject(NOT_HONOURED);
    }
    if eligible.is_empty() || eligible_subtotal == 0 {
        return reject(NO_ENTITLED_LINES);
    }
    let potential = match def.kind {
        Kind::Percentage => half_up(eligible_subtotal * def.basis_points as i128, 10_000).min(eligible_subtotal),
        Kind::FixedAmount => def.amount_minor.map_or(0, |m| m.0 as i128).min(eligible_subtotal),
        Kind::BuyXGetY => {
            if def.buy_quantity >= 1 && eligible_quantity < def.buy_quantity as i128 {
                return reject(QUANTITY_NOT_IN_RANGE);
            }
            buy_x_get_y(def, lines, &eligible, pools).iter().map(|t| t.1).sum()
        }
        Kind::FreeShipping => 0,
    };
    if potential == 0 {
        return reject(NO_ENTITLED_LINES);
    }
    // Borrow cart-wide indices across retries. Bound each private list by its offer input size.
    if cart_wide || eligible.len() <= def.product_ids.len() + def.collection_ids.len() {
        cand.matched_lines = Some(eligible);
    }
    Ok(State::Eligible { potential })
}

#[cfg(test)]
#[test]
fn repeated_product_offers_preserve_cart_order_with_linear_id_work() {
    use serde_json::json;
    use std::sync::atomic::{AtomicUsize, Ordering};

    static LOOKUPS: AtomicUsize = AtomicUsize::new(0);
    #[derive(Default, Eq, serde::Deserialize)]
    struct Product(u32);
    impl PartialEq for Product {
        fn eq(&self, other: &Self) -> bool {
            LOOKUPS.fetch_add(1, Ordering::Relaxed);
            self.0 == other.0
        }
    }
    impl Hash for Product {
        fn hash<H: std::hash::Hasher>(&self, state: &mut H) {
            LOOKUPS.fetch_add(1, Ordering::Relaxed);
            self.0.hash(state);
        }
    }

    for count in [64, 250] {
        let lines: Vec<_> = (0..count).map(|i| json!({
            "id": i.to_string(), "unit_minor": "100", "quantity": 1, "product_id": i % (count / 2),
            "gift_card": i == 0, "discountable": i != 1
        })).collect();
        let offers: Vec<_> = (0..16).map(|i| json!({
            "id": i.to_string(), "method": "automatic", "class": "product", "kind": "fixed_amount",
            "amount_minor": "1", "combines_with": {"product": true}, "applies_to": "products",
            "product_ids": [3, 0, 2, 1, 3, 0, 2, 1], "minimum_quantity": if i == 0 { 7 } else { 6 }
        })).collect();
        let req: Request<Product> = serde_json::from_value(json!({
            "currency": "CAD", "now": 1, "lines": lines, "discounts": offers
        })).unwrap();
        LOOKUPS.store(0, Ordering::Relaxed);
        let result = price_request(&req).unwrap();
        assert_eq!(result.discounts[0].reason, Some(QUANTITY_NOT_IN_RANGE));
        assert_eq!(result.discount_minor, Minor(15));
        // Every penny of rounding remainder goes to the last eligible line in cart order.
        assert_eq!(result.lines[count / 2 + 3].total_minor, Minor(85));
        let work = LOOKUPS.load(Ordering::Relaxed);
        assert!(work < 8 * (count + 16 * 8), "{work} ID comparisons and hashes for {count} lines");
    }
}
