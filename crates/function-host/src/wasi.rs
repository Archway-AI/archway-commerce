//! Minimal WASI preview1 sandbox for Shopify Functions: stdin, stdout, and stderr only.
//!
//! No filesystem paths, no sockets, no clock, and no randomness. Any module importing a
//! filesystem (`path_*`) or network (`sock_*`) symbol is rejected before instantiation.

use crate::limits::FunctionLimiter;
use std::fmt;
use wasmi::{Caller, Error, Linker, Memory, TrapCode};

pub const WASI_MODULE: &str = "wasi_snapshot_preview1";

/// Standard WASI errno values (wasi_snapshot_preview1).
const ESUCCESS: i32 = 0;
const EBADF: i32 = 8;
const EFAULT: i32 = 21;
const EINVAL: i32 = 28;
const ENOSYS: i32 = 52;
const ESPIPE: i32 = 70;

/// WASI filetype `CHARACTER_DEVICE` (2) and stdio rights.
const FILETYPE_CHARACTER_DEVICE: u8 = 2;
const RIGHT_FD_READ: u64 = 1 << 1;
const RIGHT_FD_WRITE: u64 = 1 << 6;

/// Most iovecs one `fd_read` or `fd_write` takes: IOV_MAX in wasi-libc's `limits.h`, as on Linux (`readv(2)`: more is `EINVAL`).
pub const MAX_IOVS: usize = 1024;

/// Every `wasi_snapshot_preview1` import a sandboxed Shopify Function may link.
/// Filesystem (`path_*`) and network (`sock_*`) imports are omitted on purpose so
/// modules declaring them fail validation with `DISALLOWED_IMPORT`.
pub const ALLOWED_WASI_IMPORTS: &[&str] = &[
    "args_get",
    "args_sizes_get",
    "clock_res_get",
    "clock_time_get",
    "environ_get",
    "environ_sizes_get",
    "fd_close",
    "fd_fdstat_get",
    "fd_fdstat_set_flags",
    "fd_filestat_get",
    "fd_prestat_dir_name",
    "fd_prestat_get",
    "fd_read",
    "fd_seek",
    "fd_write",
    "poll_oneoff",
    "proc_exit",
    "random_get",
    "sched_yield",
];

#[derive(Debug, Clone)]
pub enum HostTrap {
    ProcExit(i32),
    OutputLimitExceeded,
}

impl fmt::Display for HostTrap {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::ProcExit(code) => write!(f, "proc_exit({code})"),
            Self::OutputLimitExceeded => f.write_str("function stdout exceeded output limit"),
        }
    }
}

impl std::error::Error for HostTrap {}
impl wasmi::errors::HostError for HostTrap {}

pub struct WasiState {
    pub stdin: Vec<u8>,
    pub stdin_pos: usize,
    pub stdout: Vec<u8>,
    pub stderr: Vec<u8>,
    pub max_output_bytes: usize,
    pub max_stderr_bytes: usize,
    pub output_exceeded: bool,
    pub limiter: FunctionLimiter,
}

impl WasiState {
    pub fn new(
        stdin: Vec<u8>,
        max_output_bytes: usize,
        max_stderr_bytes: usize,
        max_memory_bytes: usize,
    ) -> Self {
        Self {
            stdin,
            stdin_pos: 0,
            stdout: Vec::new(),
            stderr: Vec::new(),
            max_output_bytes,
            max_stderr_bytes,
            output_exceeded: false,
            limiter: FunctionLimiter::new(max_memory_bytes),
        }
    }
}

fn guest_memory(caller: &mut Caller<'_, WasiState>) -> Option<Memory> {
    caller.get_export("memory").and_then(|e| e.into_memory())
}

fn write_u32(memory: Memory, caller: &mut Caller<'_, WasiState>, ptr: i32, value: u32) -> Result<(), i32> {
    let offset = usize::try_from(ptr).map_err(|_| EFAULT)?;
    memory.write(caller, offset, &value.to_le_bytes()).map_err(|_| EFAULT)
}

fn read_iov(memory: Memory, caller: &Caller<'_, WasiState>, base: usize, idx: usize) -> Result<(usize, usize), i32> {
    let entry = base.checked_add(idx.checked_mul(8).ok_or(EINVAL)?).ok_or(EINVAL)?;
    let mut raw = [0u8; 8];
    memory.read(caller, entry, &mut raw).map_err(|_| EFAULT)?;
    let ptr = u32::from_le_bytes([raw[0], raw[1], raw[2], raw[3]]) as usize;
    let len = u32::from_le_bytes([raw[4], raw[5], raw[6], raw[7]]) as usize;
    Ok((ptr, len))
}

/// Charges one instruction of fuel per iovec, so a call's host-side loop costs what the guest asked of it.
fn charge_iovecs(caller: &mut Caller<'_, WasiState>, count: usize) -> Result<(), Error> {
    let fuel = caller.get_fuel()?;
    let cost = count as u64;
    if fuel < cost {
        caller.set_fuel(0)?;
        return Err(TrapCode::OutOfFuel.into());
    }
    caller.set_fuel(fuel - cost)
}

/// Registers the allowed WASI preview1 imports onto `linker`.
pub fn register_wasi(linker: &mut Linker<WasiState>) -> Result<(), Error> {
    linker.func_wrap(
        WASI_MODULE,
        "fd_read",
        |mut caller: Caller<'_, WasiState>, fd: i32, iovs_ptr: i32, iovs_len: i32, nread_ptr: i32| -> Result<i32, Error> {
            if fd != 0 {
                return Ok(EBADF);
            }
            let Some(memory) = guest_memory(&mut caller) else {
                return Ok(EFAULT);
            };
            let (Ok(base), Ok(count)) = (usize::try_from(iovs_ptr), usize::try_from(iovs_len)) else {
                return Ok(EINVAL);
            };
            if count > MAX_IOVS {
                return Ok(EINVAL);
            }
            charge_iovecs(&mut caller, count)?;
            let mut total = 0usize;
            for idx in 0..count {
                let (buf_ptr, buf_len) = match read_iov(memory, &caller, base, idx) {
                    Ok(pair) => pair,
                    Err(code) => return Ok(code),
                };
                if buf_len == 0 {
                    continue;
                }
                let remaining = caller.data().stdin.len().saturating_sub(caller.data().stdin_pos);
                let take = remaining.min(buf_len);
                if take == 0 {
                    break;
                }
                let pos = caller.data().stdin_pos;
                let chunk = caller.data().stdin[pos..pos + take].to_vec();
                if memory.write(&mut caller, buf_ptr, &chunk).is_err() {
                    return Ok(EFAULT);
                }
                caller.data_mut().stdin_pos += take;
                total += take;
                if take < buf_len {
                    break;
                }
            }
            match write_u32(memory, &mut caller, nread_ptr, total as u32) {
                Ok(()) => Ok(ESUCCESS),
                Err(code) => Ok(code),
            }
        },
    )?;

    linker.func_wrap(
        WASI_MODULE,
        "fd_write",
        |mut caller: Caller<'_, WasiState>, fd: i32, iovs_ptr: i32, iovs_len: i32, nwritten_ptr: i32| -> Result<i32, Error> {
            if fd != 1 && fd != 2 {
                return Ok(EBADF);
            }
            let Some(memory) = guest_memory(&mut caller) else {
                return Ok(EFAULT);
            };
            let (Ok(base), Ok(count)) = (usize::try_from(iovs_ptr), usize::try_from(iovs_len)) else {
                return Ok(EINVAL);
            };
            if count > MAX_IOVS {
                return Ok(EINVAL);
            }
            charge_iovecs(&mut caller, count)?;
            let mut total = 0usize;
            for idx in 0..count {
                let (buf_ptr, buf_len) = match read_iov(memory, &caller, base, idx) {
                    Ok(pair) => pair,
                    Err(code) => return Ok(code),
                };
                if buf_len == 0 {
                    continue;
                }
                let end = match buf_ptr.checked_add(buf_len) {
                    Some(end) => end,
                    None => return Ok(EFAULT),
                };
                let data_len = memory.data(&caller).len();
                if end > data_len {
                    return Ok(EFAULT);
                }
                if fd == 1 {
                    let state = caller.data();
                    if state.stdout.len().saturating_add(buf_len) > state.max_output_bytes {
                        caller.data_mut().output_exceeded = true;
                        return Err(Error::host(HostTrap::OutputLimitExceeded));
                    }
                    let chunk = memory.data(&caller)[buf_ptr..end].to_vec();
                    caller.data_mut().stdout.extend_from_slice(&chunk);
                } else {
                    let room = {
                        let state = caller.data();
                        state.max_stderr_bytes.saturating_sub(state.stderr.len())
                    };
                    let take = buf_len.min(room);
                    if take > 0 {
                        let chunk = memory.data(&caller)[buf_ptr..buf_ptr + take].to_vec();
                        caller.data_mut().stderr.extend_from_slice(&chunk);
                    }
                }
                total = total.saturating_add(buf_len);
            }
            let written = u32::try_from(total).unwrap_or(u32::MAX);
            match write_u32(memory, &mut caller, nwritten_ptr, written) {
                Ok(()) => Ok(ESUCCESS),
                Err(code) => Ok(code),
            }
        },
    )?;

    linker.func_wrap(
        WASI_MODULE,
        "proc_exit",
        |_caller: Caller<'_, WasiState>, code: i32| -> Result<(), Error> {
            Err(Error::host(HostTrap::ProcExit(code)))
        },
    )?;

    linker.func_wrap(
        WASI_MODULE,
        "environ_sizes_get",
        |mut caller: Caller<'_, WasiState>, count_ptr: i32, buf_size_ptr: i32| -> i32 {
            let Some(memory) = guest_memory(&mut caller) else { return EFAULT };
            if write_u32(memory, &mut caller, count_ptr, 0).is_err()
                || write_u32(memory, &mut caller, buf_size_ptr, 0).is_err()
            {
                return EFAULT;
            }
            ESUCCESS
        },
    )?;

    linker.func_wrap(
        WASI_MODULE,
        "environ_get",
        |_caller: Caller<'_, WasiState>, _environ: i32, _environ_buf: i32| -> i32 { ESUCCESS },
    )?;

    linker.func_wrap(
        WASI_MODULE,
        "args_sizes_get",
        |mut caller: Caller<'_, WasiState>, argc_ptr: i32, argv_buf_size_ptr: i32| -> i32 {
            let Some(memory) = guest_memory(&mut caller) else { return EFAULT };
            if write_u32(memory, &mut caller, argc_ptr, 0).is_err()
                || write_u32(memory, &mut caller, argv_buf_size_ptr, 0).is_err()
            {
                return EFAULT;
            }
            ESUCCESS
        },
    )?;

    linker.func_wrap(
        WASI_MODULE,
        "args_get",
        |_caller: Caller<'_, WasiState>, _argv: i32, _argv_buf: i32| -> i32 { ESUCCESS },
    )?;

    linker.func_wrap(
        WASI_MODULE,
        "fd_fdstat_get",
        |mut caller: Caller<'_, WasiState>, fd: i32, stat_ptr: i32| -> i32 {
            if !(0..=2).contains(&fd) {
                return EBADF;
            }
            let Some(memory) = guest_memory(&mut caller) else { return EFAULT };
            let Ok(offset) = usize::try_from(stat_ptr) else { return EFAULT };
            let mut stat = [0u8; 24];
            stat[0] = FILETYPE_CHARACTER_DEVICE;
            let rights = if fd == 0 { RIGHT_FD_READ } else { RIGHT_FD_WRITE };
            stat[8..16].copy_from_slice(&rights.to_le_bytes());
            if memory.write(&mut caller, offset, &stat).is_err() {
                return EFAULT;
            }
            ESUCCESS
        },
    )?;

    linker.func_wrap(
        WASI_MODULE,
        "fd_fdstat_set_flags",
        |_caller: Caller<'_, WasiState>, fd: i32, _flags: i32| -> i32 {
            if (0..=2).contains(&fd) { ESUCCESS } else { EBADF }
        },
    )?;

    linker.func_wrap(
        WASI_MODULE,
        "fd_close",
        |_caller: Caller<'_, WasiState>, fd: i32| -> i32 {
            if (0..=2).contains(&fd) { ESUCCESS } else { EBADF }
        },
    )?;

    linker.func_wrap(
        WASI_MODULE,
        "fd_seek",
        |_caller: Caller<'_, WasiState>, fd: i32, _offset: i64, _whence: i32, _newoffset: i32| -> i32 {
            if (0..=2).contains(&fd) { ESPIPE } else { EBADF }
        },
    )?;

    linker.func_wrap(
        WASI_MODULE,
        "fd_filestat_get",
        |mut caller: Caller<'_, WasiState>, fd: i32, buf_ptr: i32| -> i32 {
            if !(0..=2).contains(&fd) {
                return EBADF;
            }
            let Some(memory) = guest_memory(&mut caller) else { return EFAULT };
            let Ok(offset) = usize::try_from(buf_ptr) else { return EFAULT };
            let mut stat = [0u8; 64];
            stat[16] = FILETYPE_CHARACTER_DEVICE;
            if memory.write(&mut caller, offset, &stat).is_err() {
                return EFAULT;
            }
            ESUCCESS
        },
    )?;

    linker.func_wrap(
        WASI_MODULE,
        "fd_prestat_get",
        |_caller: Caller<'_, WasiState>, _fd: i32, _buf_ptr: i32| -> i32 { EBADF },
    )?;

    linker.func_wrap(
        WASI_MODULE,
        "fd_prestat_dir_name",
        |_caller: Caller<'_, WasiState>, _fd: i32, _path_ptr: i32, _path_len: i32| -> i32 { EBADF },
    )?;

    linker.func_wrap(
        WASI_MODULE,
        "clock_res_get",
        |_caller: Caller<'_, WasiState>, _clock_id: i32, _res_ptr: i32| -> i32 { ENOSYS },
    )?;

    linker.func_wrap(
        WASI_MODULE,
        "clock_time_get",
        |_caller: Caller<'_, WasiState>, _clock_id: i32, _precision: i64, _time_ptr: i32| -> i32 { ENOSYS },
    )?;

    linker.func_wrap(
        WASI_MODULE,
        "random_get",
        |_caller: Caller<'_, WasiState>, _buf: i32, _buf_len: i32| -> i32 { ENOSYS },
    )?;

    linker.func_wrap(
        WASI_MODULE,
        "sched_yield",
        |_caller: Caller<'_, WasiState>| -> i32 { ESUCCESS },
    )?;

    linker.func_wrap(
        WASI_MODULE,
        "poll_oneoff",
        |_caller: Caller<'_, WasiState>, _in: i32, _out: i32, _nsubs: i32, _nevents: i32| -> i32 { ENOSYS },
    )?;

    Ok(())
}
