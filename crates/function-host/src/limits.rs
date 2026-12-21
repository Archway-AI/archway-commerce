//! Published Shopify Function resource caps and the wasmi `ResourceLimiter` that enforces them.

use wasmi::{ResourceLimiter, errors::LimiterError};

/// Published Shopify Functions compiled Wasm module limit: 256 KiB.
pub const MAX_MODULE_BYTES: usize = 256 * 1024;
/// Published Shopify Functions base instruction budget (carts up to 200 lines): 11,000,000 instructions.
pub const DEFAULT_INSTRUCTION_LIMIT: u64 = 11_000_000;
/// Published Shopify Functions linear memory limit: 10 MiB.
pub const DEFAULT_MEMORY_LIMIT_BYTES: usize = 10 * 1024 * 1024;
/// Published Shopify Functions call stack limit: 512 KiB.
pub const DEFAULT_STACK_LIMIT_BYTES: usize = 512 * 1024;
/// Published Shopify Functions base input payload limit: 128 KiB.
pub const DEFAULT_MAX_INPUT_BYTES: usize = 128 * 1024;
/// Published Shopify Functions base output payload limit: 40,000 bytes (40 kB).
pub const DEFAULT_MAX_OUTPUT_BYTES: usize = 40_000;
/// Published Shopify Functions stderr log cap: 1 KiB.
pub const DEFAULT_MAX_STDERR_BYTES: usize = 1024;
/// Maximum Wasm table elements permitted for one function instance.
pub const MAX_TABLE_ELEMENTS: usize = 10_000;

/// Enforces linear memory and table bounds while recording peak memory usage.
#[derive(Debug)]
pub struct FunctionLimiter {
    pub max_memory_bytes: usize,
    pub peak_memory_bytes: usize,
    pub memory_exceeded: bool,
}

impl FunctionLimiter {
    pub fn new(max_memory_bytes: usize) -> Self {
        Self {
            max_memory_bytes,
            peak_memory_bytes: 0,
            memory_exceeded: false,
        }
    }
}

impl ResourceLimiter for FunctionLimiter {
    fn memory_growing(
        &mut self,
        current: usize,
        desired: usize,
        maximum: Option<usize>,
    ) -> Result<bool, LimiterError> {
        self.peak_memory_bytes = self.peak_memory_bytes.max(current);
        if desired > self.max_memory_bytes {
            self.memory_exceeded = true;
            return Err(LimiterError::ResourceLimiterDeniedAllocation);
        }
        if let Some(max) = maximum && desired > max {
            return Ok(false);
        }
        self.peak_memory_bytes = self.peak_memory_bytes.max(desired);
        Ok(true)
    }

    fn table_growing(
        &mut self,
        _current: usize,
        desired: usize,
        maximum: Option<usize>,
    ) -> Result<bool, LimiterError> {
        if desired > MAX_TABLE_ELEMENTS {
            return Err(LimiterError::ResourceLimiterDeniedAllocation);
        }
        if let Some(max) = maximum && desired > max {
            return Ok(false);
        }
        Ok(true)
    }

    fn instances(&self) -> usize {
        1
    }

    fn tables(&self) -> usize {
        4
    }

    fn memories(&self) -> usize {
        1
    }
}
