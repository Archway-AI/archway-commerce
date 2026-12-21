mod cart_lines_discounts_generate_run;

use cart_lines_discounts_generate_run::{Input, cart_lines_discounts_generate_run};
use std::io::{self, Read, Write};

// Fast bump-arena allocator for one-shot WASI function invocations, falling back to the
// system allocator if the arena fills up. Cuts per-allocation fuel overhead dramatically
// so even 200-line carts finish well under Shopify's 11M instruction limit.
#[cfg(target_arch = "wasm32")]
mod wasm_alloc {
    use std::alloc::{GlobalAlloc, Layout, System};
    use std::cell::UnsafeCell;

    const ARENA_SIZE: usize = 512 * 1024;

    #[repr(C, align(16))]
    struct Arena {
        buf: [u8; ARENA_SIZE],
        pos: usize,
    }

    pub struct BumpFallbackAlloc {
        arena: UnsafeCell<Arena>,
    }

    // SAFETY: `wasm32-wasip1` is single-threaded.
    unsafe impl Sync for BumpFallbackAlloc {}

    impl BumpFallbackAlloc {
        pub const fn new() -> Self {
            Self {
                arena: UnsafeCell::new(Arena {
                    buf: [0; ARENA_SIZE],
                    pos: 0,
                }),
            }
        }

        #[inline]
        fn arena_base(&self) -> usize {
            // `Arena` is `#[repr(C)]` with `buf` as its first field.
            self.arena.get() as usize
        }

        #[inline]
        fn in_arena(&self, ptr: *mut u8) -> bool {
            let base = self.arena_base();
            let addr = ptr as usize;
            addr >= base && addr < base + ARENA_SIZE
        }
    }

    unsafe impl GlobalAlloc for BumpFallbackAlloc {
        unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
            let base = self.arena_base();
            let arena = unsafe { &mut *self.arena.get() };
            let align = layout.align();
            let current_addr = base + arena.pos;
            let aligned_addr = (current_addr + align - 1) & !(align - 1);
            let aligned = aligned_addr - base;
            if let Some(end) = aligned.checked_add(layout.size())
                && end <= ARENA_SIZE
            {
                arena.pos = end;
                return unsafe { arena.buf.as_mut_ptr().add(aligned) };
            }
            unsafe { System.alloc(layout) }
        }

        unsafe fn dealloc(&self, ptr: *mut u8, layout: Layout) {
            if !self.in_arena(ptr) {
                unsafe { System.dealloc(ptr, layout) };
            }
        }

        unsafe fn realloc(&self, ptr: *mut u8, layout: Layout, new_size: usize) -> *mut u8 {
            if !self.in_arena(ptr) {
                return unsafe { System.realloc(ptr, layout, new_size) };
            }
            let base = self.arena_base();
            let arena = unsafe { &mut *self.arena.get() };
            let offset = (ptr as usize) - base;
            // Extend in-place if this allocation is at the tip of the arena.
            if offset + layout.size() == arena.pos
                && let Some(new_end) = offset.checked_add(new_size)
                && new_end <= ARENA_SIZE
            {
                arena.pos = new_end;
                return ptr;
            }
            let Ok(new_layout) = Layout::from_size_align(new_size, layout.align()) else {
                return std::ptr::null_mut();
            };
            let new_ptr = unsafe { self.alloc(new_layout) };
            if !new_ptr.is_null() {
                unsafe {
                    std::ptr::copy_nonoverlapping(ptr, new_ptr, layout.size().min(new_size));
                }
            }
            new_ptr
        }
    }

    #[global_allocator]
    static ALLOCATOR: BumpFallbackAlloc = BumpFallbackAlloc::new();
}

fn main() {
    let mut buf = Vec::with_capacity(8192);
    if let Err(err) = io::stdin().lock().read_to_end(&mut buf) {
        eprintln!("discount-function: failed to read stdin: {err}");
        std::process::exit(1);
    }

    let raw = match std::str::from_utf8(&buf) {
        Ok(s) => s,
        Err(err) => {
            eprintln!("discount-function: input is not valid UTF-8: {err}");
            std::process::exit(1);
        }
    };

    let input = match Input::from_json(raw) {
        Ok(input) => input,
        Err(err) => {
            eprintln!("discount-function: invalid input JSON: {err}");
            std::process::exit(1);
        }
    };

    let result = cart_lines_discounts_generate_run(input);
    let out = result.to_json();

    let mut stdout = io::stdout().lock();
    if let Err(err) = stdout
        .write_all(out.as_bytes())
        .and_then(|()| stdout.flush())
    {
        eprintln!("discount-function: failed to write stdout: {err}");
        std::process::exit(1);
    }
}
