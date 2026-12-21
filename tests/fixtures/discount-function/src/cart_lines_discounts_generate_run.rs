// Clean-room sample Shopify Discount Function (`cart.lines.discounts.generate.run`) implementing
// the WASI preview1 JSON wire contract. Uses a streaming zero-dependency JSON codec so the
// compiled `wasm32-wasip1` binary stays small (well under 256 KiB) and executes 200-line
// carts well within Shopify's 11M instruction budget.

use std::borrow::Cow;

// ---- Shopify Input types (cart.lines.discounts.generate.run) ----

#[derive(Debug, Clone, Default, PartialEq)]
pub struct Input {
    pub cart: Cart,
    pub discount: Discount,
}

#[derive(Debug, Clone, Default, PartialEq)]
pub struct Cart {
    pub lines: Vec<CartLine>,
    pub cost: Option<CartCost>,
}

#[derive(Debug, Clone, Default, PartialEq)]
pub struct CartCost {
    pub subtotal_amount: MoneyV2,
}

#[derive(Debug, Clone, Default, PartialEq)]
pub struct CartLine {
    pub id: String,
    pub quantity: i32,
    pub cost: Option<CartLineCost>,
    pub merchandise: Option<Merchandise>,
}

#[derive(Debug, Clone, Default, PartialEq)]
pub struct CartLineCost {
    pub subtotal_amount: MoneyV2,
}

#[derive(Debug, Clone, Default, PartialEq)]
pub struct MoneyV2 {
    pub amount: String,
    pub currency_code: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq)]
pub struct Merchandise {
    pub typename: Option<String>,
    pub id: Option<String>,
    pub title: Option<String>,
    pub product: Option<Product>,
}

#[derive(Debug, Clone, Default, PartialEq)]
pub struct Product {
    pub id: String,
    pub handle: String,
}

#[derive(Debug, Clone, Default, PartialEq)]
pub struct Discount {
    pub discount_classes: Vec<String>,
    pub metafield: Option<Metafield>,
}

#[derive(Debug, Clone, Default, PartialEq)]
pub struct Metafield {
    pub value: Option<String>,
}

// ---- Function configuration (parsed from discount.metafield.value) ----

#[derive(Debug, Clone, Default, PartialEq)]
pub struct Configuration {
    pub product_percentage: Option<f64>,
    pub product_fixed_amount: Option<String>,
    pub applies_to_each_item: Option<bool>,
    pub product_message: Option<String>,
    pub product_selection_strategy: Option<String>,
    pub min_quantity: Option<i32>,
    pub product_handle: Option<String>,
    pub order_percentage: Option<f64>,
    pub order_fixed_amount: Option<String>,
    pub order_message: Option<String>,
    pub order_selection_strategy: Option<String>,
    pub min_subtotal: Option<f64>,
}

// ---- Shopify Output types (cart.lines.discounts.generate.run) ----

#[derive(Debug, Clone, PartialEq)]
pub struct CartLinesDiscountsGenerateRunResult {
    pub operations: Vec<CartOperation>,
}

#[derive(Debug, Clone, PartialEq)]
pub enum CartOperation {
    ProductDiscountsAdd(ProductDiscountsAddOperation),
    OrderDiscountsAdd(OrderDiscountsAddOperation),
}

#[derive(Debug, Clone, PartialEq)]
pub struct ProductDiscountsAddOperation {
    pub selection_strategy: ProductDiscountSelectionStrategy,
    pub candidates: Vec<ProductDiscountCandidate>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ProductDiscountSelectionStrategy {
    First,
    Maximum,
    All,
}

impl ProductDiscountSelectionStrategy {
    fn as_str(self) -> &'static str {
        match self {
            Self::First => "FIRST",
            Self::Maximum => "MAXIMUM",
            Self::All => "ALL",
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct ProductDiscountCandidate {
    pub message: Option<String>,
    pub targets: Vec<ProductDiscountCandidateTarget>,
    pub value: ProductDiscountCandidateValue,
}

#[derive(Debug, Clone, PartialEq)]
pub enum ProductDiscountCandidateTarget {
    CartLine(CartLineTarget),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CartLineTarget {
    pub id: String,
    pub quantity: Option<i32>,
}

#[derive(Debug, Clone, PartialEq)]
pub enum ProductDiscountCandidateValue {
    Percentage(Percentage),
    FixedAmount(FixedAmount),
}

#[derive(Debug, Clone, PartialEq)]
pub struct OrderDiscountsAddOperation {
    pub selection_strategy: OrderDiscountSelectionStrategy,
    pub candidates: Vec<OrderDiscountCandidate>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OrderDiscountSelectionStrategy {
    First,
    Maximum,
}

impl OrderDiscountSelectionStrategy {
    fn as_str(self) -> &'static str {
        match self {
            Self::First => "FIRST",
            Self::Maximum => "MAXIMUM",
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct OrderDiscountCandidate {
    pub message: Option<String>,
    pub targets: Vec<OrderDiscountCandidateTarget>,
    pub value: OrderDiscountCandidateValue,
}

#[derive(Debug, Clone, PartialEq)]
pub enum OrderDiscountCandidateTarget {
    OrderSubtotal(OrderSubtotalTarget),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OrderSubtotalTarget {
    pub excluded_cart_line_ids: Vec<String>,
}

#[derive(Debug, Clone, PartialEq)]
pub enum OrderDiscountCandidateValue {
    Percentage(Percentage),
    FixedAmount(FixedAmount),
}

#[derive(Debug, Clone, PartialEq)]
pub struct Percentage {
    pub value: f64,
}

#[derive(Debug, Clone, PartialEq)]
pub struct FixedAmount {
    pub amount: String,
    pub applies_to_each_item: Option<bool>,
}

// ---- Core function implementation ----

fn parse_configuration(metafield: Option<&Metafield>) -> Result<Configuration, String> {
    let raw = match metafield.and_then(|m| m.value.as_deref()) {
        Some(v) if !v.trim().is_empty() => v,
        _ => return Ok(Configuration::default()),
    };
    Configuration::from_json(raw)
}

fn parse_positive_amount(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let parsed = parse_decimal_f64(trimmed)?;
    if parsed.is_finite() && parsed > 0.0 {
        Some(trimmed.to_string())
    } else {
        None
    }
}

fn parse_product_strategy(raw: Option<&str>) -> ProductDiscountSelectionStrategy {
    match raw.map(|s| s.trim()) {
        Some(s) if s.eq_ignore_ascii_case("FIRST") => ProductDiscountSelectionStrategy::First,
        Some(s) if s.eq_ignore_ascii_case("MAXIMUM") => ProductDiscountSelectionStrategy::Maximum,
        _ => ProductDiscountSelectionStrategy::All,
    }
}

fn parse_order_strategy(raw: Option<&str>) -> OrderDiscountSelectionStrategy {
    match raw.map(|s| s.trim()) {
        Some(s) if s.eq_ignore_ascii_case("MAXIMUM") => OrderDiscountSelectionStrategy::Maximum,
        _ => OrderDiscountSelectionStrategy::First,
    }
}

fn default_percentage_message(pct: f64) -> String {
    let mut s = String::with_capacity(24);
    push_number(&mut s, pct);
    s.push_str("% OFF PRODUCT");
    s
}

fn cart_subtotal(cart: &Cart) -> f64 {
    if let Some(cost) = &cart.cost
        && let Some(val) = parse_decimal_f64(cost.subtotal_amount.amount.trim())
        && val.is_finite()
    {
        return val;
    }
    cart.lines
        .iter()
        .filter_map(|line| line.cost.as_ref())
        .filter_map(|cost| parse_decimal_f64(cost.subtotal_amount.amount.trim()))
        .filter(|v| v.is_finite())
        .sum()
}

pub fn cart_lines_discounts_generate_run(input: Input) -> CartLinesDiscountsGenerateRunResult {
    let line_count = input.cart.lines.len();

    if line_count == 0 {
        eprintln!("discount-function: lines=0 ops=0");
        return CartLinesDiscountsGenerateRunResult {
            operations: Vec::new(),
        };
    }

    let config = match parse_configuration(input.discount.metafield.as_ref()) {
        Ok(cfg) => cfg,
        Err(err) => {
            eprintln!("discount-function: lines={line_count} ops=0 config_error={err}");
            return CartLinesDiscountsGenerateRunResult {
                operations: Vec::new(),
            };
        }
    };

    let mut operations = Vec::new();

    let has_product_class = input
        .discount
        .discount_classes
        .iter()
        .any(|c| c == "PRODUCT");
    let has_order_class = input
        .discount
        .discount_classes
        .iter()
        .any(|c| c == "ORDER");

    let product_percentage = if config.product_percentage.is_none()
        && config.product_fixed_amount.is_none()
        && config.order_percentage.is_none()
        && config.order_fixed_amount.is_none()
    {
        Some(10.0)
    } else {
        config.product_percentage
    };

    let subtotal = if has_order_class && config.min_subtotal.is_some_and(|m| m.is_finite() && m > 0.0) {
        cart_subtotal(&input.cart)
    } else {
        0.0
    };

    if has_product_class {
        let product_value_and_default_msg =
            if let Some(pct) = product_percentage.filter(|p| p.is_finite() && *p > 0.0) {
                Some((
                    ProductDiscountCandidateValue::Percentage(Percentage { value: pct }),
                    default_percentage_message(pct),
                ))
            } else if let Some(amount) = config
                .product_fixed_amount
                .as_deref()
                .and_then(parse_positive_amount)
            {
                let mut msg = amount.clone();
                msg.push_str(" OFF PRODUCT");
                Some((
                    ProductDiscountCandidateValue::FixedAmount(FixedAmount {
                        amount,
                        applies_to_each_item: Some(config.applies_to_each_item.unwrap_or(false)),
                    }),
                    msg,
                ))
            } else {
                None
            };

        if let Some((value, default_msg)) = product_value_and_default_msg {
            let min_qty = config.min_quantity.unwrap_or(1);
            let expected_handle = config
                .product_handle
                .as_deref()
                .filter(|h| !h.is_empty());
            let mut targets = Vec::with_capacity(line_count);
            for line in input.cart.lines {
                if line.quantity < min_qty {
                    continue;
                }
                if let Some(expected) = expected_handle {
                    let matches = line
                        .merchandise
                        .as_ref()
                        .and_then(|m| m.product.as_ref())
                        .is_some_and(|p| p.handle == expected);
                    if !matches {
                        continue;
                    }
                }
                targets.push(ProductDiscountCandidateTarget::CartLine(CartLineTarget {
                    id: line.id,
                    quantity: None,
                }));
            }

            if !targets.is_empty() {
                let message = config
                    .product_message
                    .clone()
                    .filter(|s| !s.is_empty())
                    .unwrap_or(default_msg);
                operations.push(CartOperation::ProductDiscountsAdd(
                    ProductDiscountsAddOperation {
                        selection_strategy: parse_product_strategy(
                            config.product_selection_strategy.as_deref(),
                        ),
                        candidates: vec![ProductDiscountCandidate {
                            message: Some(message),
                            targets,
                            value,
                        }],
                    },
                ));
            }
        }
    }

    if has_order_class {
        let order_value = if let Some(pct) = config
            .order_percentage
            .filter(|p| p.is_finite() && *p > 0.0)
        {
            Some(OrderDiscountCandidateValue::Percentage(Percentage {
                value: pct,
            }))
        } else if let Some(amount) = config
            .order_fixed_amount
            .as_deref()
            .and_then(parse_positive_amount)
        {
            Some(OrderDiscountCandidateValue::FixedAmount(FixedAmount {
                amount,
                applies_to_each_item: None,
            }))
        } else {
            None
        };

        let meets_min_subtotal = match config.min_subtotal {
            Some(min) if min.is_finite() && min > 0.0 => subtotal >= min,
            _ => true,
        };

        if meets_min_subtotal && let Some(value) = order_value {
            let message = config
                .order_message
                .clone()
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| "ORDER DISCOUNT".to_string());
            operations.push(CartOperation::OrderDiscountsAdd(
                OrderDiscountsAddOperation {
                    selection_strategy: parse_order_strategy(
                        config.order_selection_strategy.as_deref(),
                    ),
                    candidates: vec![OrderDiscountCandidate {
                        message: Some(message),
                        targets: vec![OrderDiscountCandidateTarget::OrderSubtotal(
                            OrderSubtotalTarget {
                                excluded_cart_line_ids: Vec::new(),
                            },
                        )],
                        value,
                    }],
                },
            ));
        }
    }

    eprintln!(
        "discount-function: lines={} ops={}",
        line_count,
        operations.len()
    );

    CartLinesDiscountsGenerateRunResult { operations }
}

// ---- Streaming zero-dependency RFC 8259 JSON reader and writer ----

const MAX_JSON_DEPTH: usize = 64;

struct JsonReader<'a> {
    src: &'a str,
    bytes: &'a [u8],
    pos: usize,
}

impl<'a> JsonReader<'a> {
    #[inline]
    fn new(src: &'a str) -> Self {
        Self {
            src,
            bytes: src.as_bytes(),
            pos: 0,
        }
    }

    #[inline]
    fn skip_ws(&mut self) {
        let bytes = self.bytes;
        let mut pos = self.pos;
        while pos < bytes.len() {
            match bytes[pos] {
                b' ' | b'\t' | b'\n' | b'\r' => pos += 1,
                _ => break,
            }
        }
        self.pos = pos;
    }

    #[inline]
    fn peek(&self) -> Option<u8> {
        self.bytes.get(self.pos).copied()
    }

    #[inline]
    fn next_byte(&mut self) -> Option<u8> {
        let b = self.bytes.get(self.pos).copied()?;
        self.pos += 1;
        Some(b)
    }

    fn finish(&mut self) -> Result<(), String> {
        self.skip_ws();
        if self.pos != self.bytes.len() {
            return Err("unexpected trailing JSON characters".to_string());
        }
        Ok(())
    }

    fn expect_literal(&mut self, lit: &[u8]) -> Result<(), String> {
        if self.bytes.get(self.pos..self.pos + lit.len()) == Some(lit) {
            self.pos += lit.len();
            Ok(())
        } else {
            Err("invalid JSON literal".to_string())
        }
    }

    #[inline]
    fn try_consume_null(&mut self) -> Result<bool, String> {
        self.skip_ws();
        if self.peek() == Some(b'n') {
            self.expect_literal(b"null")?;
            Ok(true)
        } else {
            Ok(false)
        }
    }

    fn read_str(&mut self) -> Result<Cow<'a, str>, String> {
        self.skip_ws();
        if self.next_byte() != Some(b'"') {
            return Err("expected JSON string".to_string());
        }
        let start = self.pos;
        let bytes = self.bytes;
        let mut p = start;
        while p < bytes.len() {
            let b = bytes[p];
            if b == b'"' {
                self.pos = p + 1;
                return Ok(Cow::Borrowed(&self.src[start..p]));
            }
            if b == b'\\' {
                break;
            }
            if b < 0x20 {
                return Err("unescaped control character in JSON string".to_string());
            }
            p += 1;
        }
        if p >= bytes.len() {
            return Err("unterminated JSON string".to_string());
        }

        // Slow path: string contains escape sequences.
        let mut out = String::with_capacity(p - start + 16);
        out.push_str(&self.src[start..p]);
        self.pos = p;
        let mut chunk_start = p;
        while let Some(b) = self.next_byte() {
            if b == b'"' {
                out.push_str(&self.src[chunk_start..self.pos - 1]);
                return Ok(Cow::Owned(out));
            }
            if b < 0x20 {
                return Err("unescaped control character in JSON string".to_string());
            }
            if b == b'\\' {
                out.push_str(&self.src[chunk_start..self.pos - 1]);
                let esc = self
                    .next_byte()
                    .ok_or_else(|| "unterminated escape sequence".to_string())?;
                match esc {
                    b'"' => out.push('"'),
                    b'\\' => out.push('\\'),
                    b'/' => out.push('/'),
                    b'b' => out.push('\u{0008}'),
                    b'f' => out.push('\u{000C}'),
                    b'n' => out.push('\n'),
                    b'r' => out.push('\r'),
                    b't' => out.push('\t'),
                    b'u' => {
                        let code = self.parse_hex4()?;
                        if (0xD800..=0xDBFF).contains(&code) {
                            if self.next_byte() != Some(b'\\') || self.next_byte() != Some(b'u') {
                                return Err("unpaired UTF-16 high surrogate".to_string());
                            }
                            let low = self.parse_hex4()?;
                            if !(0xDC00..=0xDFFF).contains(&low) {
                                return Err("invalid UTF-16 low surrogate".to_string());
                            }
                            let combined =
                                0x10000 + (((code - 0xD800) as u32) << 10) + ((low - 0xDC00) as u32);
                            let ch = char::from_u32(combined)
                                .ok_or_else(|| "invalid Unicode scalar".to_string())?;
                            out.push(ch);
                        } else if (0xDC00..=0xDFFF).contains(&code) {
                            return Err("unpaired UTF-16 low surrogate".to_string());
                        } else {
                            let ch = char::from_u32(code as u32)
                                .ok_or_else(|| "invalid Unicode scalar".to_string())?;
                            out.push(ch);
                        }
                    }
                    _ => return Err("invalid JSON escape sequence".to_string()),
                }
                chunk_start = self.pos;
            }
        }
        Err("unterminated JSON string".to_string())
    }

    fn parse_hex4(&mut self) -> Result<u16, String> {
        let mut acc: u16 = 0;
        for _ in 0..4 {
            let b = self
                .next_byte()
                .ok_or_else(|| "truncated \\u escape".to_string())?;
            let digit = match b {
                b'0'..=b'9' => (b - b'0') as u16,
                b'a'..=b'f' => (b - b'a' + 10) as u16,
                b'A'..=b'F' => (b - b'A' + 10) as u16,
                _ => return Err("invalid hex digit in \\u escape".to_string()),
            };
            acc = (acc << 4) | digit;
        }
        Ok(acc)
    }

    fn read_number_slice(&mut self) -> Result<&'a str, String> {
        self.skip_ws();
        let start = self.pos;
        if self.peek() == Some(b'-') {
            self.pos += 1;
        }
        match self.peek() {
            Some(b'0') => self.pos += 1,
            Some(b'1'..=b'9') => {
                self.pos += 1;
                while matches!(self.peek(), Some(b'0'..=b'9')) {
                    self.pos += 1;
                }
            }
            _ => return Err("invalid JSON number".to_string()),
        }
        if self.peek() == Some(b'.') {
            self.pos += 1;
            if !matches!(self.peek(), Some(b'0'..=b'9')) {
                return Err("invalid JSON fraction".to_string());
            }
            while matches!(self.peek(), Some(b'0'..=b'9')) {
                self.pos += 1;
            }
        }
        if matches!(self.peek(), Some(b'e' | b'E')) {
            self.pos += 1;
            if matches!(self.peek(), Some(b'+' | b'-')) {
                self.pos += 1;
            }
            if !matches!(self.peek(), Some(b'0'..=b'9')) {
                return Err("invalid JSON exponent".to_string());
            }
            while matches!(self.peek(), Some(b'0'..=b'9')) {
                self.pos += 1;
            }
        }
        Ok(&self.src[start..self.pos])
    }

    fn read_f64(&mut self) -> Result<f64, String> {
        let raw = self.read_number_slice()?;
        parse_decimal_f64(raw).ok_or_else(|| "JSON number out of range".to_string())
    }

    fn read_i32(&mut self) -> Result<i32, String> {
        let raw = self.read_number_slice()?;
        if let Ok(v) = raw.parse::<i32>() {
            return Ok(v);
        }
        let n = parse_decimal_f64(raw).ok_or_else(|| "JSON integer out of range".to_string())?;
        if n.is_finite()
            && n >= i32::MIN as f64
            && n <= i32::MAX as f64
            && (n - n.trunc()).abs() < 1e-9
        {
            Ok(n as i32)
        } else {
            Err("expected JSON integer".to_string())
        }
    }

    fn read_bool(&mut self) -> Result<bool, String> {
        self.skip_ws();
        match self.peek() {
            Some(b't') => self.expect_literal(b"true").map(|()| true),
            Some(b'f') => self.expect_literal(b"false").map(|()| false),
            _ => Err("expected JSON boolean".to_string()),
        }
    }

    fn read_string_or_number(&mut self) -> Result<String, String> {
        self.skip_ws();
        match self.peek() {
            Some(b'"') => self.read_str().map(Cow::into_owned),
            Some(b'-' | b'0'..=b'9') => self.read_number_slice().map(str::to_string),
            _ => Err("expected JSON string or number".to_string()),
        }
    }

    fn read_object<F>(&mut self, depth: usize, mut on_field: F) -> Result<(), String>
    where
        F: FnMut(&str, &mut Self) -> Result<(), String>,
    {
        if depth > MAX_JSON_DEPTH {
            return Err("JSON nesting depth exceeded".to_string());
        }
        self.skip_ws();
        if self.next_byte() != Some(b'{') {
            return Err("expected JSON object".to_string());
        }
        self.skip_ws();
        if self.peek() == Some(b'}') {
            self.pos += 1;
            return Ok(());
        }
        loop {
            let key = self.read_str()?;
            self.skip_ws();
            if self.next_byte() != Some(b':') {
                return Err("expected ':' in JSON object".to_string());
            }
            on_field(&key, self)?;
            self.skip_ws();
            match self.next_byte() {
                Some(b',') => continue,
                Some(b'}') => return Ok(()),
                _ => return Err("expected ',' or '}' in JSON object".to_string()),
            }
        }
    }

    fn read_array<F>(&mut self, depth: usize, mut on_item: F) -> Result<(), String>
    where
        F: FnMut(&mut Self) -> Result<(), String>,
    {
        if depth > MAX_JSON_DEPTH {
            return Err("JSON nesting depth exceeded".to_string());
        }
        self.skip_ws();
        if self.next_byte() != Some(b'[') {
            return Err("expected JSON array".to_string());
        }
        self.skip_ws();
        if self.peek() == Some(b']') {
            self.pos += 1;
            return Ok(());
        }
        loop {
            on_item(self)?;
            self.skip_ws();
            match self.next_byte() {
                Some(b',') => continue,
                Some(b']') => return Ok(()),
                _ => return Err("expected ',' or ']' in JSON array".to_string()),
            }
        }
    }

    fn skip_value(&mut self, depth: usize) -> Result<(), String> {
        if depth > MAX_JSON_DEPTH {
            return Err("JSON nesting depth exceeded".to_string());
        }
        self.skip_ws();
        match self.peek() {
            Some(b'{') => self.read_object(depth + 1, |_, r| r.skip_value(depth + 1)),
            Some(b'[') => self.read_array(depth + 1, |r| r.skip_value(depth + 1)),
            Some(b'"') => self.read_str().map(|_| ()),
            Some(b't') => self.expect_literal(b"true"),
            Some(b'f') => self.expect_literal(b"false"),
            Some(b'n') => self.expect_literal(b"null"),
            Some(b'-' | b'0'..=b'9') => self.read_number_slice().map(|_| ()),
            _ => Err("unexpected JSON token".to_string()),
        }
    }
}

/// Parses a decimal number string into `f64` without pulling `core::num::dec2flt` tables into Wasm.
fn parse_decimal_f64(raw: &str) -> Option<f64> {
    let bytes = raw.as_bytes();
    if bytes.is_empty() {
        return None;
    }
    let mut i = 0usize;
    let neg = if bytes[i] == b'-' {
        i += 1;
        true
    } else if bytes[i] == b'+' {
        i += 1;
        false
    } else {
        false
    };

    let mut mantissa: u64 = 0;
    let mut sig_digits: u32 = 0;
    let mut saw_digit = false;
    let mut exp10: i32 = 0;

    while i < bytes.len() && bytes[i].is_ascii_digit() {
        saw_digit = true;
        let d = (bytes[i] - b'0') as u64;
        if mantissa != 0 || d != 0 {
            if sig_digits < 18 {
                mantissa = mantissa * 10 + d;
                sig_digits += 1;
            } else {
                exp10 = exp10.saturating_add(1);
            }
        }
        i += 1;
    }

    if i < bytes.len() && bytes[i] == b'.' {
        i += 1;
        while i < bytes.len() && bytes[i].is_ascii_digit() {
            saw_digit = true;
            let d = (bytes[i] - b'0') as u64;
            if mantissa != 0 || d != 0 {
                if sig_digits < 18 {
                    mantissa = mantissa * 10 + d;
                    sig_digits += 1;
                    exp10 = exp10.saturating_sub(1);
                }
            }
            i += 1;
        }
    }

    if !saw_digit {
        return None;
    }

    if i < bytes.len() && matches!(bytes[i], b'e' | b'E') {
        i += 1;
        let exp_neg = if i < bytes.len() && bytes[i] == b'-' {
            i += 1;
            true
        } else if i < bytes.len() && bytes[i] == b'+' {
            i += 1;
            false
        } else {
            false
        };
        let mut e_val: i32 = 0;
        let mut saw_exp_digit = false;
        while i < bytes.len() && bytes[i].is_ascii_digit() {
            saw_exp_digit = true;
            e_val = e_val
                .saturating_mul(10)
                .saturating_add((bytes[i] - b'0') as i32);
            i += 1;
        }
        if !saw_exp_digit {
            return None;
        }
        exp10 = if exp_neg {
            exp10.saturating_sub(e_val)
        } else {
            exp10.saturating_add(e_val)
        };
    }

    if i != bytes.len() {
        return None;
    }

    if mantissa == 0 {
        return Some(if neg { -0.0 } else { 0.0 });
    }

    let mut val = mantissa as f64;
    let mut e = exp10;
    while e > 0 {
        let step = e.min(18);
        val *= pow10_u32(step as u32);
        e -= step;
    }
    while e < 0 {
        let step = (-e).min(18);
        val /= pow10_u32(step as u32);
        e += step;
    }

    if !val.is_finite() {
        return None;
    }
    Some(if neg { -val } else { val })
}

fn pow10_u32(n: u32) -> f64 {
    let mut res = 1.0f64;
    let mut base = 10.0f64;
    let mut exp = n;
    while exp > 0 {
        if exp & 1 == 1 {
            res *= base;
        }
        base *= base;
        exp >>= 1;
    }
    res
}

// ---- Direct streaming typed JSON decoding ----

impl Input {
    pub fn from_json(raw: &str) -> Result<Self, String> {
        let mut r = JsonReader::new(raw);
        let mut input = Self::default();
        r.read_object(0, |key, r| match key {
            "cart" => {
                if !r.try_consume_null()? {
                    input.cart = decode_cart(r)?;
                }
                Ok(())
            }
            "discount" => {
                if !r.try_consume_null()? {
                    input.discount = decode_discount(r)?;
                }
                Ok(())
            }
            _ => r.skip_value(1),
        })?;
        r.finish()?;
        Ok(input)
    }
}

fn decode_money(r: &mut JsonReader<'_>) -> Result<MoneyV2, String> {
    let mut money = MoneyV2::default();
    r.read_object(3, |key, r| match key {
        "amount" => {
            if !r.try_consume_null()? {
                money.amount = r.read_string_or_number()?;
            }
            Ok(())
        }
        "currencyCode" => {
            if !r.try_consume_null()? {
                money.currency_code = Some(r.read_str()?.into_owned());
            }
            Ok(())
        }
        _ => r.skip_value(4),
    })?;
    Ok(money)
}

fn decode_cart(r: &mut JsonReader<'_>) -> Result<Cart, String> {
    let mut cart = Cart::default();
    r.read_object(1, |key, r| match key {
        "lines" => {
            if !r.try_consume_null()? {
                r.read_array(2, |r| {
                    cart.lines.push(decode_cart_line(r)?);
                    Ok(())
                })?;
            }
            Ok(())
        }
        "cost" => {
            if !r.try_consume_null()? {
                let mut subtotal = MoneyV2::default();
                r.read_object(2, |k, r| match k {
                    "subtotalAmount" => {
                        if !r.try_consume_null()? {
                            subtotal = decode_money(r)?;
                        }
                        Ok(())
                    }
                    _ => r.skip_value(3),
                })?;
                cart.cost = Some(CartCost {
                    subtotal_amount: subtotal,
                });
            }
            Ok(())
        }
        _ => r.skip_value(2),
    })?;
    Ok(cart)
}

fn decode_cart_line(r: &mut JsonReader<'_>) -> Result<CartLine, String> {
    let mut line = CartLine::default();
    let mut saw_id = false;
    r.read_object(3, |key, r| match key {
        "id" => {
            line.id = r.read_str()?.into_owned();
            saw_id = true;
            Ok(())
        }
        "quantity" => {
            if !r.try_consume_null()? {
                line.quantity = r.read_i32()?;
            }
            Ok(())
        }
        "cost" => {
            if !r.try_consume_null()? {
                let mut subtotal = MoneyV2::default();
                r.read_object(4, |k, r| match k {
                    "subtotalAmount" => {
                        if !r.try_consume_null()? {
                            subtotal = decode_money(r)?;
                        }
                        Ok(())
                    }
                    _ => r.skip_value(5),
                })?;
                line.cost = Some(CartLineCost {
                    subtotal_amount: subtotal,
                });
            }
            Ok(())
        }
        "merchandise" => {
            if !r.try_consume_null()? {
                line.merchandise = Some(decode_merchandise(r)?);
            }
            Ok(())
        }
        _ => r.skip_value(4),
    })?;
    if !saw_id {
        return Err("cart line missing `id`".to_string());
    }
    Ok(line)
}

fn decode_merchandise(r: &mut JsonReader<'_>) -> Result<Merchandise, String> {
    let mut m = Merchandise::default();
    r.read_object(4, |key, r| match key {
        "__typename" => {
            if !r.try_consume_null()? {
                m.typename = Some(r.read_str()?.into_owned());
            }
            Ok(())
        }
        "id" => {
            if !r.try_consume_null()? {
                m.id = Some(r.read_str()?.into_owned());
            }
            Ok(())
        }
        "title" => {
            if !r.try_consume_null()? {
                m.title = Some(r.read_str()?.into_owned());
            }
            Ok(())
        }
        "product" => {
            if !r.try_consume_null()? {
                let mut product = Product::default();
                r.read_object(5, |k, r| match k {
                    "id" => {
                        if !r.try_consume_null()? {
                            product.id = r.read_str()?.into_owned();
                        }
                        Ok(())
                    }
                    "handle" => {
                        if !r.try_consume_null()? {
                            product.handle = r.read_str()?.into_owned();
                        }
                        Ok(())
                    }
                    _ => r.skip_value(6),
                })?;
                m.product = Some(product);
            }
            Ok(())
        }
        _ => r.skip_value(5),
    })?;
    Ok(m)
}

fn decode_discount(r: &mut JsonReader<'_>) -> Result<Discount, String> {
    let mut discount = Discount::default();
    r.read_object(1, |key, r| match key {
        "discountClasses" => {
            if !r.try_consume_null()? {
                r.read_array(2, |r| {
                    if !r.try_consume_null()? {
                        discount.discount_classes.push(r.read_str()?.into_owned());
                    }
                    Ok(())
                })?;
            }
            Ok(())
        }
        "metafield" => {
            if !r.try_consume_null()? {
                let mut mf = Metafield::default();
                r.read_object(2, |k, r| match k {
                    "value" => {
                        if !r.try_consume_null()? {
                            mf.value = Some(r.read_str()?.into_owned());
                        }
                        Ok(())
                    }
                    _ => r.skip_value(3),
                })?;
                discount.metafield = Some(mf);
            }
            Ok(())
        }
        _ => r.skip_value(2),
    })?;
    Ok(discount)
}

impl Configuration {
    pub fn from_json(raw: &str) -> Result<Self, String> {
        let mut r = JsonReader::new(raw);
        let mut cfg = Self::default();
        r.read_object(0, |key, r| match key {
            "productPercentage" => {
                if !r.try_consume_null()? {
                    cfg.product_percentage = Some(r.read_f64()?);
                }
                Ok(())
            }
            "productFixedAmount" => {
                if !r.try_consume_null()? {
                    cfg.product_fixed_amount = Some(r.read_string_or_number()?);
                }
                Ok(())
            }
            "appliesToEachItem" => {
                if !r.try_consume_null()? {
                    cfg.applies_to_each_item = Some(r.read_bool()?);
                }
                Ok(())
            }
            "productMessage" => {
                if !r.try_consume_null()? {
                    cfg.product_message = Some(r.read_str()?.into_owned());
                }
                Ok(())
            }
            "productSelectionStrategy" => {
                if !r.try_consume_null()? {
                    cfg.product_selection_strategy = Some(r.read_str()?.into_owned());
                }
                Ok(())
            }
            "minQuantity" => {
                if !r.try_consume_null()? {
                    cfg.min_quantity = Some(r.read_i32()?);
                }
                Ok(())
            }
            "productHandle" => {
                if !r.try_consume_null()? {
                    cfg.product_handle = Some(r.read_str()?.into_owned());
                }
                Ok(())
            }
            "orderPercentage" => {
                if !r.try_consume_null()? {
                    cfg.order_percentage = Some(r.read_f64()?);
                }
                Ok(())
            }
            "orderFixedAmount" => {
                if !r.try_consume_null()? {
                    cfg.order_fixed_amount = Some(r.read_string_or_number()?);
                }
                Ok(())
            }
            "orderMessage" => {
                if !r.try_consume_null()? {
                    cfg.order_message = Some(r.read_str()?.into_owned());
                }
                Ok(())
            }
            "orderSelectionStrategy" => {
                if !r.try_consume_null()? {
                    cfg.order_selection_strategy = Some(r.read_str()?.into_owned());
                }
                Ok(())
            }
            "minSubtotal" => {
                if !r.try_consume_null()? {
                    cfg.min_subtotal = Some(r.read_f64()?);
                }
                Ok(())
            }
            _ => r.skip_value(1),
        })?;
        r.finish()?;
        Ok(cfg)
    }
}

// ---- Fast typed JSON encoding ----

fn push_u64(out: &mut String, mut n: u64) {
    if n == 0 {
        out.push('0');
        return;
    }
    let mut buf = [0u8; 20];
    let mut idx = buf.len();
    while n > 0 {
        idx -= 1;
        buf[idx] = b'0' + (n % 10) as u8;
        n /= 10;
    }
    if let Ok(s) = std::str::from_utf8(&buf[idx..]) {
        out.push_str(s);
    }
}

fn push_i32(out: &mut String, n: i32) {
    if n < 0 {
        out.push('-');
    }
    push_u64(out, n.unsigned_abs() as u64);
}

fn push_json_str(out: &mut String, s: &str) {
    out.push('"');
    let bytes = s.as_bytes();
    let mut start = 0usize;
    let mut i = 0usize;
    while i < bytes.len() {
        let b = bytes[i];
        if b == b'"' || b == b'\\' || b < 0x20 {
            out.push_str(&s[start..i]);
            match b {
                b'"' => out.push_str("\\\""),
                b'\\' => out.push_str("\\\\"),
                0x08 => out.push_str("\\b"),
                0x0C => out.push_str("\\f"),
                b'\n' => out.push_str("\\n"),
                b'\r' => out.push_str("\\r"),
                b'\t' => out.push_str("\\t"),
                c => {
                    const HEX: &[u8; 16] = b"0123456789abcdef";
                    let esc = [
                        b'\\',
                        b'u',
                        b'0',
                        b'0',
                        HEX[(c >> 4) as usize],
                        HEX[(c & 0x0f) as usize],
                    ];
                    if let Ok(hex) = std::str::from_utf8(&esc) {
                        out.push_str(hex);
                    }
                }
            }
            start = i + 1;
        }
        i += 1;
    }
    out.push_str(&s[start..]);
    out.push('"');
}

/// Formats a finite `f64` cleanly without pulling `core::fmt::float` tables into Wasm.
fn push_number(out: &mut String, value: f64) {
    if !value.is_finite() {
        out.push('0');
        return;
    }
    let neg = value < 0.0;
    let abs = if neg { -value } else { value };
    let scaled = (abs * 1_000_000.0 + 0.5) as u64;
    if neg && scaled > 0 {
        out.push('-');
    }
    let int_part = scaled / 1_000_000;
    let frac_part = scaled % 1_000_000;
    push_u64(out, int_part);
    if frac_part != 0 {
        out.push('.');
        let mut frac = frac_part;
        let mut digits = [b'0'; 6];
        for i in (0..6).rev() {
            digits[i] = b'0' + (frac % 10) as u8;
            frac /= 10;
        }
        let mut end = 6;
        while end > 0 && digits[end - 1] == b'0' {
            end -= 1;
        }
        if let Ok(s) = std::str::from_utf8(&digits[..end]) {
            out.push_str(s);
        }
    }
}

fn push_percentage(out: &mut String, pct: &Percentage) {
    out.push_str("{\"percentage\":{\"value\":");
    push_number(out, pct.value);
    out.push_str("}}");
}

fn push_fixed_amount(out: &mut String, fixed: &FixedAmount) {
    out.push_str("{\"fixedAmount\":{\"amount\":");
    push_json_str(out, &fixed.amount);
    if let Some(each) = fixed.applies_to_each_item {
        out.push_str(",\"appliesToEachItem\":");
        out.push_str(if each { "true" } else { "false" });
    }
    out.push_str("}}");
}

impl CartLinesDiscountsGenerateRunResult {
    pub fn to_json(&self) -> String {
        let estimated_targets: usize = self
            .operations
            .iter()
            .map(|op| match op {
                CartOperation::ProductDiscountsAdd(p) => {
                    p.candidates.iter().map(|c| c.targets.len()).sum::<usize>()
                }
                CartOperation::OrderDiscountsAdd(_) => 1,
            })
            .sum();
        let mut out = String::with_capacity(256 + estimated_targets * 64);
        out.push_str("{\"operations\":[");
        for (idx, op) in self.operations.iter().enumerate() {
            if idx > 0 {
                out.push(',');
            }
            match op {
                CartOperation::ProductDiscountsAdd(p) => {
                    out.push_str("{\"productDiscountsAdd\":{\"selectionStrategy\":");
                    push_json_str(&mut out, p.selection_strategy.as_str());
                    out.push_str(",\"candidates\":[");
                    for (ci, cand) in p.candidates.iter().enumerate() {
                        if ci > 0 {
                            out.push(',');
                        }
                        out.push('{');
                        if let Some(msg) = &cand.message {
                            out.push_str("\"message\":");
                            push_json_str(&mut out, msg);
                            out.push(',');
                        }
                        out.push_str("\"targets\":[");
                        for (ti, target) in cand.targets.iter().enumerate() {
                            if ti > 0 {
                                out.push(',');
                            }
                            match target {
                                ProductDiscountCandidateTarget::CartLine(line) => {
                                    out.push_str("{\"cartLine\":{\"id\":");
                                    push_json_str(&mut out, &line.id);
                                    if let Some(qty) = line.quantity {
                                        out.push_str(",\"quantity\":");
                                        push_i32(&mut out, qty);
                                    }
                                    out.push_str("}}");
                                }
                            }
                        }
                        out.push_str("],\"value\":");
                        match &cand.value {
                            ProductDiscountCandidateValue::Percentage(pct) => {
                                push_percentage(&mut out, pct);
                            }
                            ProductDiscountCandidateValue::FixedAmount(fixed) => {
                                push_fixed_amount(&mut out, fixed);
                            }
                        }
                        out.push('}');
                    }
                    out.push_str("]}}");
                }
                CartOperation::OrderDiscountsAdd(o) => {
                    out.push_str("{\"orderDiscountsAdd\":{\"selectionStrategy\":");
                    push_json_str(&mut out, o.selection_strategy.as_str());
                    out.push_str(",\"candidates\":[");
                    for (ci, cand) in o.candidates.iter().enumerate() {
                        if ci > 0 {
                            out.push(',');
                        }
                        out.push('{');
                        if let Some(msg) = &cand.message {
                            out.push_str("\"message\":");
                            push_json_str(&mut out, msg);
                            out.push(',');
                        }
                        out.push_str("\"targets\":[");
                        for (ti, target) in cand.targets.iter().enumerate() {
                            if ti > 0 {
                                out.push(',');
                            }
                            match target {
                                OrderDiscountCandidateTarget::OrderSubtotal(sub) => {
                                    out.push_str("{\"orderSubtotal\":{\"excludedCartLineIds\":[");
                                    for (ei, id) in sub.excluded_cart_line_ids.iter().enumerate() {
                                        if ei > 0 {
                                            out.push(',');
                                        }
                                        push_json_str(&mut out, id);
                                    }
                                    out.push_str("]}}");
                                }
                            }
                        }
                        out.push_str("],\"value\":");
                        match &cand.value {
                            OrderDiscountCandidateValue::Percentage(pct) => {
                                push_percentage(&mut out, pct);
                            }
                            OrderDiscountCandidateValue::FixedAmount(fixed) => {
                                push_fixed_amount(&mut out, fixed);
                            }
                        }
                        out.push('}');
                    }
                    out.push_str("]}}");
                }
            }
        }
        out.push_str("]}");
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_line(id: &str, quantity: i32, subtotal: &str, handle: &str) -> CartLine {
        CartLine {
            id: id.to_string(),
            quantity,
            cost: Some(CartLineCost {
                subtotal_amount: MoneyV2 {
                    amount: subtotal.to_string(),
                    currency_code: Some("USD".to_string()),
                },
            }),
            merchandise: Some(Merchandise {
                typename: Some("ProductVariant".to_string()),
                id: Some(format!("gid://shopify/ProductVariant/{handle}")),
                title: Some("Default".to_string()),
                product: Some(Product {
                    id: format!("gid://shopify/Product/{handle}"),
                    handle: handle.to_string(),
                }),
            }),
        }
    }

    fn make_input(
        lines: Vec<CartLine>,
        subtotal: &str,
        classes: &[&str],
        config_json: Option<&str>,
    ) -> Input {
        Input {
            cart: Cart {
                lines,
                cost: Some(CartCost {
                    subtotal_amount: MoneyV2 {
                        amount: subtotal.to_string(),
                        currency_code: Some("USD".to_string()),
                    },
                }),
            },
            discount: Discount {
                discount_classes: classes.iter().map(|s| (*s).to_string()).collect(),
                metafield: config_json.map(|v| Metafield {
                    value: Some(v.to_string()),
                }),
            },
        }
    }

    #[test]
    fn default_product_discount_applies_10_percent() {
        let input = make_input(
            vec![
                sample_line("gid://shopify/CartLine/1", 2, "80.00", "jacket"),
                sample_line("gid://shopify/CartLine/2", 1, "20.00", "hat"),
            ],
            "100.00",
            &["PRODUCT"],
            None,
        );

        let result = cart_lines_discounts_generate_run(input);
        assert_eq!(result.operations.len(), 1);
        assert_eq!(
            result.operations[0],
            CartOperation::ProductDiscountsAdd(ProductDiscountsAddOperation {
                selection_strategy: ProductDiscountSelectionStrategy::All,
                candidates: vec![ProductDiscountCandidate {
                    message: Some("10% OFF PRODUCT".to_string()),
                    targets: vec![
                        ProductDiscountCandidateTarget::CartLine(CartLineTarget {
                            id: "gid://shopify/CartLine/1".to_string(),
                            quantity: None,
                        }),
                        ProductDiscountCandidateTarget::CartLine(CartLineTarget {
                            id: "gid://shopify/CartLine/2".to_string(),
                            quantity: None,
                        }),
                    ],
                    value: ProductDiscountCandidateValue::Percentage(Percentage { value: 10.0 }),
                }],
            })
        );
    }

    #[test]
    fn product_fixed_amount_and_strategy() {
        let cfg = r#"{
            "productFixedAmount": "5.00",
            "appliesToEachItem": true,
            "productMessage": "$5 OFF EACH",
            "productSelectionStrategy": "MAXIMUM",
            "minQuantity": 2
        }"#;
        let input = make_input(
            vec![
                sample_line("gid://shopify/CartLine/1", 3, "90.00", "mug"),
                sample_line("gid://shopify/CartLine/2", 1, "15.00", "coaster"),
            ],
            "105.00",
            &["PRODUCT"],
            Some(cfg),
        );

        let result = cart_lines_discounts_generate_run(input);
        assert_eq!(result.operations.len(), 1);
        assert_eq!(
            result.operations[0],
            CartOperation::ProductDiscountsAdd(ProductDiscountsAddOperation {
                selection_strategy: ProductDiscountSelectionStrategy::Maximum,
                candidates: vec![ProductDiscountCandidate {
                    message: Some("$5 OFF EACH".to_string()),
                    targets: vec![ProductDiscountCandidateTarget::CartLine(CartLineTarget {
                        id: "gid://shopify/CartLine/1".to_string(),
                        quantity: None,
                    })],
                    value: ProductDiscountCandidateValue::FixedAmount(FixedAmount {
                        amount: "5.00".to_string(),
                        applies_to_each_item: Some(true),
                    }),
                }],
            })
        );
    }

    #[test]
    fn order_discount_respects_min_subtotal() {
        let cfg = r#"{
            "orderPercentage": 15.0,
            "orderMessage": "15% OFF ORDER",
            "orderSelectionStrategy": "MAXIMUM",
            "minSubtotal": 100.0
        }"#;

        let below = make_input(
            vec![sample_line("gid://shopify/CartLine/1", 1, "50.00", "shirt")],
            "50.00",
            &["ORDER"],
            Some(cfg),
        );
        assert!(
            cart_lines_discounts_generate_run(below)
                .operations
                .is_empty()
        );

        let meets = make_input(
            vec![sample_line("gid://shopify/CartLine/1", 2, "100.00", "shirt")],
            "100.00",
            &["ORDER"],
            Some(cfg),
        );
        let result = cart_lines_discounts_generate_run(meets);
        assert_eq!(result.operations.len(), 1);
        assert_eq!(
            result.operations[0],
            CartOperation::OrderDiscountsAdd(OrderDiscountsAddOperation {
                selection_strategy: OrderDiscountSelectionStrategy::Maximum,
                candidates: vec![OrderDiscountCandidate {
                    message: Some("15% OFF ORDER".to_string()),
                    targets: vec![OrderDiscountCandidateTarget::OrderSubtotal(
                        OrderSubtotalTarget {
                            excluded_cart_line_ids: Vec::new(),
                        },
                    )],
                    value: OrderDiscountCandidateValue::Percentage(Percentage { value: 15.0 }),
                }],
            })
        );
    }

    #[test]
    fn combined_product_and_order_discounts() {
        let cfg = r#"{
            "productPercentage": 20.0,
            "orderFixedAmount": "12.50",
            "minSubtotal": 50.0
        }"#;
        let input = make_input(
            vec![sample_line("gid://shopify/CartLine/1", 2, "120.00", "boots")],
            "120.00",
            &["PRODUCT", "ORDER"],
            Some(cfg),
        );

        let result = cart_lines_discounts_generate_run(input);
        assert_eq!(result.operations.len(), 2);
        assert!(matches!(
            result.operations[0],
            CartOperation::ProductDiscountsAdd(_)
        ));
        assert_eq!(
            result.operations[1],
            CartOperation::OrderDiscountsAdd(OrderDiscountsAddOperation {
                selection_strategy: OrderDiscountSelectionStrategy::First,
                candidates: vec![OrderDiscountCandidate {
                    message: Some("ORDER DISCOUNT".to_string()),
                    targets: vec![OrderDiscountCandidateTarget::OrderSubtotal(
                        OrderSubtotalTarget {
                            excluded_cart_line_ids: Vec::new(),
                        },
                    )],
                    value: OrderDiscountCandidateValue::FixedAmount(FixedAmount {
                        amount: "12.50".to_string(),
                        applies_to_each_item: None,
                    }),
                }],
            })
        );
    }

    #[test]
    fn product_handle_filter_targets_only_matching_lines() {
        let cfg = r#"{
            "productPercentage": 25.0,
            "productHandle": "winter-jacket",
            "productMessage": "WINTER JACKET 25% OFF"
        }"#;
        let input = make_input(
            vec![
                sample_line("gid://shopify/CartLine/1", 1, "150.00", "winter-jacket"),
                sample_line("gid://shopify/CartLine/2", 2, "40.00", "wool-socks"),
            ],
            "190.00",
            &["PRODUCT"],
            Some(cfg),
        );

        let result = cart_lines_discounts_generate_run(input);
        assert_eq!(result.operations.len(), 1);
        match &result.operations[0] {
            CartOperation::ProductDiscountsAdd(op) => {
                assert_eq!(op.candidates.len(), 1);
                assert_eq!(
                    op.candidates[0].targets,
                    vec![ProductDiscountCandidateTarget::CartLine(CartLineTarget {
                        id: "gid://shopify/CartLine/1".to_string(),
                        quantity: None,
                    })]
                );
            }
            other => panic!("expected ProductDiscountsAdd, got {other:?}"),
        }
    }

    #[test]
    fn empty_cart_returns_no_operations() {
        let cfg = r#"{ "productPercentage": 10.0, "orderPercentage": 5.0 }"#;
        let input = make_input(Vec::new(), "0.00", &["PRODUCT", "ORDER"], Some(cfg));
        let result = cart_lines_discounts_generate_run(input);
        assert!(result.operations.is_empty());
    }

    #[test]
    fn json_parse_and_serialize_roundtrip() {
        let raw = r#"{
            "cart": {
                "lines": [
                    {
                        "id": "gid://shopify/CartLine/1",
                        "quantity": 2,
                        "cost": { "subtotalAmount": { "amount": "120.50", "currencyCode": "USD" } },
                        "merchandise": {
                            "__typename": "ProductVariant",
                            "id": "gid://shopify/ProductVariant/1",
                            "title": "Large \"Blue\"",
                            "product": { "id": "gid://shopify/Product/1", "handle": "winter-jacket" }
                        }
                    }
                ],
                "cost": { "subtotalAmount": { "amount": "120.50", "currencyCode": "USD" } }
            },
            "discount": {
                "discountClasses": ["PRODUCT", "ORDER"],
                "metafield": {
                    "value": "{\"productPercentage\": 12.5, \"productMessage\": \"Save \\\"12.5%\\\"\", \"orderFixedAmount\": \"10.00\", \"minSubtotal\": 100}"
                }
            }
        }"#;

        let input = Input::from_json(raw).expect("valid input JSON");
        assert_eq!(
            input.cart.lines[0]
                .merchandise
                .as_ref()
                .and_then(|m| m.title.as_deref()),
            Some("Large \"Blue\"")
        );
        let result = cart_lines_discounts_generate_run(input);
        let json = result.to_json();
        assert_eq!(
            json,
            r#"{"operations":[{"productDiscountsAdd":{"selectionStrategy":"ALL","candidates":[{"message":"Save \"12.5%\"","targets":[{"cartLine":{"id":"gid://shopify/CartLine/1"}}],"value":{"percentage":{"value":12.5}}}]}},{"orderDiscountsAdd":{"selectionStrategy":"FIRST","candidates":[{"message":"ORDER DISCOUNT","targets":[{"orderSubtotal":{"excludedCartLineIds":[]}}],"value":{"fixedAmount":{"amount":"10.00"}}}]}}]}"#
        );
    }
}
