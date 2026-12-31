#![no_std]

use core::ptr;
use core::slice;

const REQ_MAGIC: &[u8; 5] = b"OCWR1";
const RES_MAGIC: &[u8; 5] = b"OCWS1";
const NOTE_BUCKET: u32 = 7;
const MEMBER_BUCKET: u32 = 64;
const MAX_SCAN: u32 = 256;
const MAX_CTX_PAYLOAD: usize = 24576;
const MAX_HANDOFF_PAYLOAD: usize = 16384;
const MAX_NOTE_PAYLOAD: usize = 8192;
const MAX_SECRET_META: usize = 2048;
const MAX_SECRET_PAYLOAD: usize = 16384;
const MAX_BLOB_PAYLOAD: usize = 49152;
const MAX_WRAP_LEN: usize = 640;
const MAX_VAULT_LEN: usize = 400;
const MAX_EPOCH: u32 = 10000;

#[link(wasm_import_module = "octra")]
extern "C" {
    fn host_response_reset() -> i32;
    fn host_response_write(ptr: i32, len: i32) -> i32;
    fn host_response_finish(status: i32) -> i32;
    fn host_kv_get_len(key_ptr: i32, key_len: i32) -> i32;
    fn host_kv_get(key_ptr: i32, key_len: i32, out_ptr: i32, out_cap: i32) -> i32;
    fn host_kv_put(key_ptr: i32, key_len: i32, val_ptr: i32, val_len: i32) -> i32;
    fn host_kv_del(key_ptr: i32, key_len: i32) -> i32;
    fn host_epoch() -> i64;
    fn host_caller_len() -> i32;
    fn host_caller_read(out_ptr: i32, out_cap: i32) -> i32;
    fn host_emit_event(topic_ptr: i32, topic_len: i32, data_ptr: i32, data_len: i32) -> i32;
    fn host_circle_invoke(req_ptr: i32, req_len: i32, out_ptr: i32, out_cap: i32) -> i32;
}

static mut HEAP_POS: usize = 0;
static mut HEAP_END: usize = 0;

#[inline(never)]
fn bump_alloc(size: usize) -> *mut u8 {
    unsafe {
        if HEAP_END == 0 {
            HEAP_POS = core::arch::wasm32::memory_size(0) * 65536;
            HEAP_END = HEAP_POS;
        }
        let start = (HEAP_POS + 7) & !7;
        let next = start.wrapping_add(if size == 0 { 1 } else { size });
        if next < start { core::arch::wasm32::unreachable(); }
        if next > HEAP_END {
            let pages = (next - HEAP_END + 65535) / 65536;
            let prev = core::arch::wasm32::memory_grow(0, pages);
            if prev == usize::MAX { core::arch::wasm32::unreachable(); }
            HEAP_END = (prev + pages) * 65536;
        }
        HEAP_POS = next;
        start as *mut u8
    }
}

#[panic_handler]
fn panic(_: &core::panic::PanicInfo) -> ! { core::arch::wasm32::unreachable() }

#[no_mangle]
pub extern "C" fn octra_alloc(len: i32) -> i32 {
    if len < 0 { -1 } else { bump_alloc(len as usize) as usize as i32 }
}

type Sl = u64;
const EMPTY: Sl = 1;

#[inline(always)]
fn sl_raw(p: *const u8, len: usize) -> Sl {
    let a = if len == 0 { 1 } else { p as usize };
    (a as u64) | ((len as u64) << 32)
}
#[inline(always)]
fn sl_of(s: &[u8]) -> Sl { sl_raw(s.as_ptr(), s.len()) }
#[inline(always)]
fn sl_ptr(v: Sl) -> *const u8 { (v as u32) as usize as *const u8 }
#[inline(never)]
fn sl_len(v: Sl) -> usize { (v >> 32) as usize }
#[inline(never)]
fn sl_empty(v: Sl) -> bool { (v >> 32) == 0 }

#[inline(never)]
fn sl_sub(v: Sl, a: usize, b: usize) -> Sl {
    let len = sl_len(v);
    let e = b.min(len);
    let st = a.min(e);
    unsafe { sl_raw(sl_ptr(v).add(st), e - st) }
}

#[inline(never)]
fn sl_eq(a: Sl, b: Sl) -> bool {
    let n = sl_len(a);
    if n != sl_len(b) { return false; }
    let (pa, pb) = (sl_ptr(a), sl_ptr(b));
    let mut i = 0;
    while i < n {
        if unsafe { *pa.add(i) != *pb.add(i) } { return false; }
        i += 1;
    }
    true
}

#[inline(never)]
fn c_sl(p: *const i8) -> Sl { sl_raw(p as *const u8, c_len(p)) }

#[inline(never)]
fn c_len(p: *const i8) -> usize {
    let bp = p as *const u8;
    let mut n = 0;
    while unsafe { *bp.add(n) } != 0 { n += 1; }
    n
}

static mut W_PTR: *mut u8 = ptr::null_mut();
static mut W_LEN: usize = 0;
static mut W_CAP: usize = 0;

#[inline(never)]
fn w_reset(cap: usize) { unsafe { W_PTR = bump_alloc(cap); W_LEN = 0; W_CAP = cap; } }
#[inline(never)]
fn w_new() { w_reset(256); }
#[inline(never)]
fn w_reserve(add: usize) {
    unsafe {
        let need = W_LEN + add;
        if need <= W_CAP { return; }
        let mut nc = if W_CAP == 0 { 64 } else { W_CAP * 2 };
        while nc < need { nc *= 2; }
        let np = bump_alloc(nc);
        if W_LEN > 0 { ptr::copy_nonoverlapping(W_PTR, np, W_LEN); }
        W_PTR = np; W_CAP = nc;
    }
}
#[inline(never)]
fn w_u8(v: u8) { w_reserve(1); unsafe { *W_PTR.add(W_LEN) = v; W_LEN += 1; } }
#[inline(never)]
fn w_ptr_len(p: *const u8, len: usize) {
    if len == 0 { return; }
    w_reserve(len);
    unsafe { ptr::copy_nonoverlapping(p, W_PTR.add(W_LEN), len); W_LEN += len; }
}
#[inline(never)]
fn w_s(s: Sl) { w_ptr_len(sl_ptr(s), sl_len(s)); }
#[inline(never)]
fn w_c(c: *const i8) { w_ptr_len(c as *const u8, c_len(c)); }
#[inline(always)]
fn w_cur() -> Sl { unsafe { sl_raw(W_PTR, W_LEN) } }

#[inline(never)]
fn w_le(v: u64, n: usize) {
    w_reserve(8);
    unsafe { ptr::write_unaligned(W_PTR.add(W_LEN) as *mut u64, v); W_LEN += n; }
}
#[inline(never)]
fn w_u16(v: u16) { w_le(v as u64, 2); }
#[inline(never)]
fn w_u32(v: u32) { w_le(v as u64, 4); }
#[inline(never)]
fn w_u64(v: u64) { w_le(v, 8); }
#[inline(never)]
fn w_be(v: u32, n: usize) {
    let b = v.to_be_bytes();
    unsafe { w_ptr_len(b.as_ptr().add(4 - n), n); }
}
#[inline(never)]
fn w_bs(s: Sl) { let n = sl_len(s).min(65535); w_u16(n as u16); w_ptr_len(sl_ptr(s), n); }

#[inline(never)]
fn w_dec(mut v: u64) {
    if v == 0 { w_u8(b'0'); return; }
    let mut t = [0u8; 20]; let mut i = 20;
    while v > 0 { i -= 1; unsafe { *t.as_mut_ptr().add(i) = b'0' + (v % 10) as u8; } v /= 10; }
    unsafe { w_ptr_len(t.as_ptr().add(i), 20 - i); }
}

#[inline(never)]
fn w_jstr(s: Sl) {
    w_u8(b'"');
    let (p, len) = (sl_ptr(s), sl_len(s));
    let mut start = 0;
    let mut i = 0;
    while i < len {
        let b = unsafe { *p.add(i) };
        if b < 0x20 || b == b'"' || b == b'\\' {
            if i > start { unsafe { w_ptr_len(p.add(start), i - start); } }
            match b {
                b'"' => w_c(c"\\\"".as_ptr()),
                b'\\' => w_c(c"\\\\".as_ptr()),
                b'\n' => w_c(c"\\n".as_ptr()),
                b'\r' => w_c(c"\\r".as_ptr()),
                b'\t' => w_c(c"\\t".as_ptr()),
                _ => {
                    w_c(c"\\u00".as_ptr());
                    let hi = b >> 4; let lo = b & 0xf;
                    w_u8(if hi < 10 { b'0' + hi } else { b'a' + hi - 10 });
                    w_u8(if lo < 10 { b'0' + lo } else { b'a' + lo - 10 });
                }
            }
            start = i + 1;
        }
        i += 1;
    }
    if start < len { unsafe { w_ptr_len(p.add(start), len - start); } }
    w_u8(b'"');
}

#[inline(never)]
fn w_jk(k: *const i8) {
    unsafe {
        if W_LEN > 0 {
            let last = *W_PTR.add(W_LEN - 1);
            if last != b'{' && last != b'[' { w_u8(b','); }
        }
    }
    w_u8(b'"'); w_c(k); w_c(c"\":".as_ptr());
}
#[inline(never)]
fn w_jopen() { w_new(); w_u8(b'{'); }
#[inline(never)]
fn w_jopen_cap(cap: usize) { w_reset(cap); w_u8(b'{'); }
#[inline(always)]
fn heap_mark() -> usize { unsafe { HEAP_POS } }
#[inline(always)]
fn heap_restore(mark: usize) {
    unsafe {
        if W_PTR.is_null() || (W_PTR as usize).saturating_add(W_CAP) <= mark {
            HEAP_POS = mark;
        }
    }
}
#[inline(never)]
fn w_jclose() { w_u8(b'}'); write_w(); }
#[inline(never)]
fn w_ju(k: *const i8, v: u64) { w_jk(k); w_dec(v); }
#[inline(never)]
fn w_j32(k: *const i8, v: u32) { w_ju(k, v as u64); }
#[inline(never)]
fn w_js(k: *const i8, v: Sl) { w_jk(k); w_jstr(v); }
#[inline(never)]
fn w_jb(k: *const i8, v: bool) { w_jk(k); w_c(if v { c"true".as_ptr() } else { c"false".as_ptr() }); }

#[inline(never)]
fn w_manifest_list(list: &[u8], is_view: bool, first: &mut bool) {
    let mut pos = 0;
    let p = list.as_ptr();
    while pos < list.len() {
        let start = pos;
        while pos < list.len() && unsafe { *p.add(pos) != 0 } { pos += 1; }
        if !*first { w_u8(b','); } *first = false;
        w_c(c"{\"name\":\"".as_ptr());
        unsafe { w_ptr_len(p.add(start), pos - start); }
        w_c(if is_view { c"\",\"view\":true}".as_ptr() } else { c"\",\"view\":false}".as_ptr() });
        pos += 1;
    }
}

#[no_mangle]
pub extern "C" fn octra_manifest(_ptr: i32, _len: i32) -> i32 {
    w_reset(1280);
    w_c(c"{\"methods\":[".as_ptr());
    let mut first = true;
    w_manifest_list(Q_METHODS, true, &mut first);
    w_manifest_list(U_METHODS, false, &mut first);
    w_c(c"]}".as_ptr());
    unsafe {
        host_response_reset();
        host_response_write(W_PTR as i32, W_LEN as i32);
        host_response_finish(0);
    }
    0
}

#[no_mangle]
pub extern "C" fn octra_query(ptr: i32, len: i32) -> i32 { run_entry(ptr, len, true) }

#[no_mangle]
pub extern "C" fn octra_update(ptr: i32, len: i32) -> i32 { run_entry(ptr, len, false) }

static mut R_PTR: *const u8 = ptr::null();
static mut R_LEN: usize = 0;
static mut R_I: usize = 0;
static mut R_OK: bool = true;

#[inline(never)]
fn r_init(s: Sl) { unsafe { R_PTR = sl_ptr(s); R_LEN = sl_len(s); R_I = 0; R_OK = true; } }
#[inline(never)]
fn r_take(n: usize) -> Sl {
    unsafe {
        if !R_OK || R_I + n > R_LEN { R_OK = false; return EMPTY; }
        let p = R_PTR.add(R_I); R_I += n;
        sl_raw(p, n)
    }
}
#[inline(never)]
fn r_u8() -> u8 {
    unsafe {
        if !R_OK || R_I >= R_LEN { R_OK = false; return 0; }
        let v = *R_PTR.add(R_I); R_I += 1; v
    }
}
#[inline(never)]
fn r_le(n: usize) -> u64 {
    let s = r_take(n);
    if sl_len(s) < n { return 0; }
    let p = sl_ptr(s);
    let mut out = 0u64; let mut i = 0;
    while i < n { out |= (unsafe { *p.add(i) } as u64) << (i * 8); i += 1; }
    out
}
#[inline(never)]
fn r_u16() -> u16 { r_le(2) as u16 }
#[inline(never)]
fn r_u32() -> u32 { r_le(4) as u32 }
#[inline(never)]
fn r_u64() -> u64 { r_le(8) }
#[inline(never)]
fn r_bs() -> Sl { let n = r_u16() as usize; r_take(n) }
#[inline(never)]
fn r_ok() -> bool { unsafe { R_OK } }

static mut KBUF: [u8; 96] = [0; 96];
static mut KLEN: usize = 0;

#[inline(never)]
fn k_c(s: *const i8) {
    let n = c_len(s).min(96);
    unsafe { ptr::copy_nonoverlapping(s as *const u8, ptr::addr_of_mut!(KBUF) as *mut u8, n); KLEN = n; }
}
#[inline(never)]
fn k_pref(p: u8, s: Sl) {
    let n = sl_len(s).min(95);
    unsafe {
        let kp = ptr::addr_of_mut!(KBUF) as *mut u8;
        *kp = p;
        if n > 0 { ptr::copy_nonoverlapping(sl_ptr(s), kp.add(1), n); }
        KLEN = 1 + n;
    }
}
#[inline(never)]
fn k_put_dec(kp: *mut u8, pos: &mut usize, mut v: u32) {
    unsafe {
        if v == 0 {
            if *pos < 96 { *kp.add(*pos) = b'0'; *pos += 1; }
            return;
        }
        let mut t = [0u8; 10]; let mut j = 10;
        while v > 0 { j -= 1; *t.as_mut_ptr().add(j) = b'0' + (v % 10) as u8; v /= 10; }
        let n = (10 - j).min(96 - *pos);
        ptr::copy_nonoverlapping(t.as_ptr().add(j), kp.add(*pos), n);
        *pos += n;
    }
}
#[inline(never)]
fn k_num(p: u8, a: u32) {
    unsafe {
        let kp = ptr::addr_of_mut!(KBUF) as *mut u8;
        *kp = p; let mut pos = 1usize;
        k_put_dec(kp, &mut pos, a);
        KLEN = pos;
    }
}
#[inline(never)]
fn k_pair(p: u8, a: u32, b: u32) {
    unsafe {
        let kp = ptr::addr_of_mut!(KBUF) as *mut u8;
        *kp = p; let mut pos = 1usize;
        k_put_dec(kp, &mut pos, a);
        if pos < 96 { *kp.add(pos) = b':'; pos += 1; }
        k_put_dec(kp, &mut pos, b);
        KLEN = pos;
    }
}
#[inline(never)]
fn k_num_sl(p: u8, a: u32, s: Sl) {
    unsafe {
        let kp = ptr::addr_of_mut!(KBUF) as *mut u8;
        *kp = p; let mut pos = 1usize;
        k_put_dec(kp, &mut pos, a);
        if pos < 96 { *kp.add(pos) = b':'; pos += 1; }
        let n = sl_len(s).min(96 - pos);
        if n > 0 { ptr::copy_nonoverlapping(sl_ptr(s), kp.add(pos), n); pos += n; }
        KLEN = pos;
    }
}

#[inline(never)]
fn k_get_raw() -> u64 {
    unsafe {
        let kp = ptr::addr_of!(KBUF) as *const u8 as i32;
        let kl = KLEN as i32;
        let len = host_kv_get_len(kp, kl);
        if len < 0 { return 0; }
        if len == 0 { return 1 | (1u64 << 32); }
        let ptr = bump_alloc(len as usize);
        let r = host_kv_get(kp, kl, ptr as i32, len);
        if r < 0 { 0 } else { (ptr as usize as u64) | (((r as u64) + 1) << 32) }
    }
}
#[inline(never)]
fn k_get_sl(found: &mut bool) -> Sl {
    let v = k_get_raw();
    if v == 0 { *found = false; return EMPTY; }
    *found = true;
    sl_raw((v as u32) as usize as *const u8, ((v >> 32) - 1) as usize)
}
#[inline(never)]
fn k_get_u32() -> u32 {
    let mut ok_k = false;
    let raw = k_get_sl(&mut ok_k);
    if ok_k && sl_len(raw) >= 4 { unsafe { ptr::read_unaligned(sl_ptr(raw) as *const u32) } } else { 0 }
}
#[inline(never)]
fn r_kv() -> bool {
    let mut ok_k = false;
    let s = k_get_sl(&mut ok_k);
    if !ok_k { return false; }
    r_init(s); true
}

#[inline(never)]
fn k_put_sl(val: Sl, tracked: bool) -> bool {
    unsafe {
        let kp = ptr::addr_of!(KBUF) as *const u8 as i32;
        let kl = KLEN as i32;
        let vlen = sl_len(val);
        let prev = if tracked { host_kv_get_len(kp, kl) } else { -1 };
        if host_kv_put(kp, kl, sl_ptr(val) as i32, vlen as i32) != 0 {
            ERR = 60;
            return false;
        }
        if tracked {
            let m = meta_mut();
            if prev < 0 {
                m.kv_entries = m.kv_entries.saturating_add(1);
                m.kv_bytes = m.kv_bytes.saturating_add((KLEN + vlen) as u64);
            } else {
                let old = prev as u64; let new = vlen as u64;
                m.kv_bytes = if new >= old { m.kv_bytes.saturating_add(new - old) } else { m.kv_bytes.saturating_sub(old - new) };
            }
        }
        true
    }
}
#[inline(never)]
fn k_put_w() -> bool { k_put_sl(w_cur(), true) }
#[inline(never)]
fn k_put_u32(v: u32) -> bool { let b = v.to_le_bytes(); k_put_sl(sl_of(&b), true) }
#[inline(never)]
fn k_del_tracked() {
    unsafe {
        let kp = ptr::addr_of!(KBUF) as *const u8 as i32;
        let kl = KLEN as i32;
        let prev = host_kv_get_len(kp, kl);
        if prev >= 0 && host_kv_del(kp, kl) == 0 {
            let m = meta_mut();
            m.kv_entries = m.kv_entries.saturating_sub(1);
            m.kv_bytes = m.kv_bytes.saturating_sub((KLEN as u64).saturating_add(prev as u64));
        }
    }
}

static mut REQ_METH: Sl = EMPTY;
static mut REQ_PTAG: [u8; 8] = [0; 8];
static mut REQ_PDAT: [Sl; 8] = [EMPTY; 8];
static mut REQ_PCNT: usize = 0;
static mut ERR: i32 = 0;

#[inline(never)]
fn ok() -> bool { unsafe { ERR == 0 } }
#[inline(never)]
fn err(c: i32) { unsafe { ERR = c; } }

#[inline(never)]
fn parse_request(raw: Sl) -> bool {
    let (p, len) = (sl_ptr(raw), sl_len(raw));
    if len < 9 || !sl_eq(sl_sub(raw, 0, 5), sl_of(REQ_MAGIC)) { return false; }
    let mlen = unsafe { u16::from_be_bytes([*p.add(5), *p.add(6)]) as usize };
    let mut off = 7;
    if mlen + 2 > len.saturating_sub(off) { return false; }
    unsafe { REQ_METH = sl_sub(raw, off, off + mlen); }
    off += mlen;
    let pcnt = unsafe { u16::from_be_bytes([*p.add(off), *p.add(off + 1)]) as usize };
    off += 2;
    if pcnt > 8 { return false; }
    unsafe { REQ_PCNT = pcnt; }
    let mut i = 0;
    while i < pcnt {
        if 5 > len.saturating_sub(off) { return false; }
        let tag = unsafe { *p.add(off) };
        let plen = unsafe { u32::from_be_bytes([*p.add(off + 1), *p.add(off + 2), *p.add(off + 3), *p.add(off + 4)]) as usize };
        off += 5;
        if plen > len.saturating_sub(off) { return false; }
        unsafe {
            *(ptr::addr_of_mut!(REQ_PTAG) as *mut u8).add(i) = tag;
            *(ptr::addr_of_mut!(REQ_PDAT) as *mut Sl).add(i) = sl_sub(raw, off, off + plen);
        }
        off += plen; i += 1;
    }
    off == len
}

#[inline(never)]
fn find_z(list: &[u8], m: Sl) -> i32 {
    let mut idx = 0i32;
    let mut pos = 0usize;
    let ls = sl_of(list);
    let lp = list.as_ptr();
    while pos < list.len() {
        let start = pos;
        while pos < list.len() && unsafe { *lp.add(pos) != 0 } { pos += 1; }
        if sl_eq(sl_sub(ls, start, pos), m) { return idx; }
        pos += 1; idx += 1;
    }
    -1
}

#[inline(never)]
fn next_part(s: Sl, pos: &mut usize, sep2: u8) -> Sl {
    let len = sl_len(s);
    if *pos > len { return EMPTY; }
    let p = sl_ptr(s);
    let start = *pos;
    let mut i = start;
    while i < len {
        let b = unsafe { *p.add(i) };
        if b == b'\n' || b == sep2 { break; }
        i += 1;
    }
    *pos = i + 1;
    sl_sub(s, start, i)
}

#[inline(never)]
fn trim(s: Sl) -> Sl {
    let p = sl_ptr(s);
    let mut a = 0; let mut b = sl_len(s);
    while a < b && matches!(unsafe { *p.add(a) }, b' ' | b'\t' | b'\r' | b'\n') { a += 1; }
    while b > a && matches!(unsafe { *p.add(b - 1) }, b' ' | b'\t' | b'\r' | b'\n') { b -= 1; }
    sl_sub(s, a, b)
}

#[inline(never)]
fn p_b(idx: usize) -> Sl {
    unsafe {
        if idx >= REQ_PCNT { ERR = 10; return EMPTY; }
        let t = *(ptr::addr_of!(REQ_PTAG) as *const u8).add(idx);
        let d = *(ptr::addr_of!(REQ_PDAT) as *const Sl).add(idx);
        match t { 4 => d, 0 => EMPTY, _ => { ERR = 10; EMPTY } }
    }
}
#[inline(never)]
fn p_o(idx: usize) -> Sl {
    unsafe {
        if idx < REQ_PCNT && *(ptr::addr_of!(REQ_PTAG) as *const u8).add(idx) == 4 {
            *(ptr::addr_of!(REQ_PDAT) as *const Sl).add(idx)
        } else { EMPTY }
    }
}
#[inline(never)]
fn p_t(idx: usize) -> Sl { trim(p_b(idx)) }
#[inline(never)]
fn p_ot(idx: usize) -> Sl { trim(p_o(idx)) }

#[inline(never)]
fn parse_i64_err(s: Sl) -> i64 {
    let (p, len) = (sl_ptr(s), sl_len(s));
    if len == 0 { err(11); return 0; }
    let (neg, mut i) = if unsafe { *p } == b'-' { (true, 1) } else { (false, 0) };
    if i >= len { err(11); return 0; }
    let mut acc: i64 = 0;
    while i < len {
        let b = unsafe { *p.add(i) };
        if b < b'0' || b > b'9' { err(11); return 0; }
        let d = (b - b'0') as i64;
        if neg {
            if acc < -922_337_203_685_477_580 || (acc == -922_337_203_685_477_580 && d > 8) { err(11); return 0; }
            acc = acc * 10 - d;
        } else {
            if acc > 922_337_203_685_477_580 || (acc == 922_337_203_685_477_580 && d > 7) { err(11); return 0; }
            acc = acc * 10 + d;
        }
        i += 1;
    }
    acc
}

#[inline(never)]
fn p_i64(idx: usize) -> i64 {
    unsafe {
        if idx >= REQ_PCNT { ERR = 11; return 0; }
        let t = *(ptr::addr_of!(REQ_PTAG) as *const u8).add(idx);
        if t == 3 || t == 4 { parse_i64_err(*(ptr::addr_of!(REQ_PDAT) as *const Sl).add(idx)) } else { ERR = 11; 0 }
    }
}
#[inline(never)]
fn p_u32(idx: usize) -> u32 {
    let v = p_i64(idx);
    if !ok() { return 0; }
    if v < 0 || v > u32::MAX as i64 { err(12); 0 } else { v as u32 }
}
#[inline(never)]
fn p_opt_i64(idx: usize, def: i64) -> i64 {
    unsafe {
        if idx >= REQ_PCNT { return def; }
        let t = *(ptr::addr_of!(REQ_PTAG) as *const u8).add(idx);
        if t != 3 && t != 4 { return def; }
        let prev = ERR; ERR = 0;
        let v = parse_i64_err(*(ptr::addr_of!(REQ_PDAT) as *const Sl).add(idx));
        let good = ERR == 0; ERR = prev;
        if good { v } else { def }
    }
}
#[inline(never)]
fn p_opt_u32(idx: usize, def: u32) -> u32 {
    let v = p_opt_i64(idx, def as i64);
    if v >= 0 && v <= u32::MAX as i64 { v as u32 } else { def }
}

#[inline(never)]
fn write_framed(tag: u8, payload: Sl) {
    let len = sl_len(payload);
    let mut hdr = [0u8; 10];
    let lb = (len as u32).to_be_bytes();
    unsafe {
        let hp = hdr.as_mut_ptr();
        ptr::copy_nonoverlapping(RES_MAGIC.as_ptr(), hp, 5);
        *hp.add(5) = tag;
        ptr::copy_nonoverlapping(lb.as_ptr(), hp.add(6), 4);
        host_response_reset();
        host_response_write(hp as i32, 10);
        if len > 0 { host_response_write(sl_ptr(payload) as i32, len as i32); }
        host_response_finish(0);
    }
}
#[inline(never)]
fn write_bool(v: bool) { write_framed(if v { 2 } else { 1 }, EMPTY); }
#[inline(never)]
fn write_u64(v: u64) { w_new(); w_dec(v); write_framed(3, w_cur()); }
#[inline(never)]
fn write_s(s: Sl) { write_framed(4, s); }
#[inline(never)]
fn write_w() { write_framed(4, w_cur()); }

#[inline(never)]
fn caller_sl() -> Sl {
    let len = unsafe { host_caller_len() };
    if len <= 0 { return EMPTY; }
    let ptr = bump_alloc(len as usize);
    let n = unsafe { host_caller_read(ptr as i32, len) };
    if n <= 0 { EMPTY } else { sl_raw(ptr, n as usize) }
}
fn current_epoch() -> u64 { let e = unsafe { host_epoch() }; if e < 0 { 0 } else { e as u64 } }
#[inline(never)]
fn emit_ev(topic: *const i8, data: Sl) {
    unsafe { host_emit_event(topic as i32, c_len(topic) as i32, sl_ptr(data) as i32, sl_len(data) as i32); }
}

#[inline(never)]
fn is_valid_addr(s: Sl) -> bool {
    if sl_len(s) != 47 || !sl_eq(sl_sub(s, 0, 3), c_sl(c"oct".as_ptr())) { return false; }
    let p = sl_ptr(s);
    let mut i = 3;
    while i < 47 {
        let c = unsafe { *p.add(i) };
        let good = (c >= b'1' && c <= b'9') || (c >= b'A' && c <= b'H')
            || (c >= b'J' && c <= b'N') || (c >= b'P' && c <= b'Z')
            || (c >= b'a' && c <= b'k') || (c >= b'm' && c <= b'z');
        if !good { return false; }
        i += 1;
    }
    true
}

#[inline(never)]
fn is_b64_chars(s: Sl) -> bool {
    let (p, n) = (sl_ptr(s), sl_len(s));
    if n == 0 { return false; }
    let mut i = 0;
    while i < n {
        let c = unsafe { *p.add(i) };
        let good = (c >= b'A' && c <= b'Z') || (c >= b'a' && c <= b'z')
            || (c >= b'0' && c <= b'9') || c == b'+' || c == b'/' || c == b'=' || c == b'-' || c == b'_';
        if !good { return false; }
        i += 1;
    }
    true
}

#[inline(never)]
fn is_hex_tag(s: Sl, min: usize, max: usize) -> bool {
    let (p, n) = (sl_ptr(s), sl_len(s));
    if n < min || n > max { return false; }
    let mut i = 0;
    while i < n {
        let c = unsafe { *p.add(i) };
        if !((c >= b'0' && c <= b'9') || (c >= b'a' && c <= b'f')) { return false; }
        i += 1;
    }
    true
}

#[inline(never)]
fn parse_u32_strict(s: Sl) -> u32 {
    let (p, n) = (sl_ptr(s), sl_len(s));
    if n == 0 || n > 10 { return 0; }
    if n > 1 && unsafe { *p } == b'0' { return 0; }
    let mut acc: u64 = 0;
    let mut i = 0;
    while i < n {
        let c = unsafe { *p.add(i) };
        if c < b'0' || c > b'9' { return 0; }
        acc = acc * 10 + (c - b'0') as u64;
        if acc > u32::MAX as u64 { return 0; }
        i += 1;
    }
    acc as u32
}

#[inline(never)]
fn e2e3_epoch(s: Sl) -> u32 {
    let n = sl_len(s);
    if n < 48 || !sl_eq(sl_sub(s, 0, 5), c_sl(c"E2E3:".as_ptr())) { return 0; }
    let p = sl_ptr(s);
    let mut colon = 5;
    while colon < n && colon < 16 {
        if unsafe { *p.add(colon) } == b':' { break; }
        colon += 1;
    }
    if colon == 5 || colon >= n || unsafe { *p.add(colon) } != b':' { return 0; }
    let ep = parse_u32_strict(sl_sub(s, 5, colon));
    if ep == 0 { return 0; }
    let ct = sl_sub(s, colon + 1, n);
    if sl_len(ct) < 40 || !is_b64_chars(ct) { return 0; }
    ep
}

#[inline(never)]
fn require_e2e3(s: Sl, expect_ep: u32, max_len: usize) -> bool {
    if sl_len(s) > max_len { err(135); return false; }
    let got = e2e3_epoch(s);
    if got == 0 { err(133); return false; }
    if got != expect_ep { err(134); return false; }
    true
}

#[inline(never)]
fn is_pw_wrap(s: Sl) -> bool {
    let n = sl_len(s);
    n >= 48 && n <= MAX_WRAP_LEN && sl_eq(sl_sub(s, 0, 4), c_sl(c"PW1:".as_ptr())) && is_b64_chars(sl_sub(s, 4, n))
}

#[inline(never)]
fn is_member_wrap(s: Sl) -> bool {
    let n = sl_len(s);
    if n < 96 || n > MAX_WRAP_LEN { return false; }
    if !sl_eq(sl_sub(s, 0, 3), c_sl(c"W2:".as_ptr())) { return false; }
    let p = sl_ptr(s);
    let mut colons = [0usize; 3];
    let mut found = 0usize;
    let mut i = 3;
    while i < n {
        if unsafe { *p.add(i) } == b':' {
            if found >= 3 { return false; }
            colons[found] = i;
            found += 1;
        }
        i += 1;
    }
    if found != 3 { return false; }
    let p0 = sl_sub(s, 3, colons[0]);
    let p1 = sl_sub(s, colons[0] + 1, colons[1]);
    let p2 = sl_sub(s, colons[1] + 1, colons[2]);
    let p3 = sl_sub(s, colons[2] + 1, n);
    sl_len(p0) >= 40 && sl_len(p1) >= 40 && sl_len(p2) >= 40 && sl_len(p3) >= 80
        && is_b64_chars(p0) && is_b64_chars(p1) && is_b64_chars(p2) && is_b64_chars(p3)
}

#[inline(never)]
fn is_vault(s: Sl) -> bool {
    let n = sl_len(s);
    n >= 64 && n <= MAX_VAULT_LEN && sl_eq(sl_sub(s, 0, 3), c_sl(c"V2:".as_ptr())) && is_b64_chars(sl_sub(s, 3, n))
}

#[inline(never)]
fn is_valid_pubkey(s: Sl) -> bool {
    let n = sl_len(s);
    n == 0 || (n >= 64 && n <= 160 && is_b64_chars(s))
}

#[inline(never)]
fn norm_handle(s: Sl) -> Sl {
    let len = sl_len(s);
    if len < 2 || len > 32 { return EMPTY; }
    let src = sl_ptr(s);
    let dst = bump_alloc(len);
    let mut i = 0;
    while i < len {
        let c = unsafe { *src.add(i) };
        let lo = if c >= b'A' && c <= b'Z' { c + 32 } else { c };
        if !((lo >= b'a' && lo <= b'z') || (lo >= b'0' && lo <= b'9') || lo == b'_' || lo == b'-') { return EMPTY; }
        unsafe { *dst.add(i) = lo; }
        i += 1;
    }
    sl_raw(dst, len)
}

#[inline(never)]
fn circle_invoke(method: *const i8, p0_tag: u8, p0: Sl, p1_tag: u8, p1: Sl, pcnt: u16) -> Sl {
    let mlen = c_len(method);
    w_reset(64 + sl_len(p0) + sl_len(p1));
    w_s(sl_of(REQ_MAGIC)); w_be(mlen as u32, 2); w_c(method); w_be(pcnt as u32, 2);
    if pcnt >= 1 { w_u8(p0_tag); w_be(sl_len(p0) as u32, 4); w_s(p0); }
    if pcnt >= 2 { w_u8(p1_tag); w_be(sl_len(p1) as u32, 4); w_s(p1); }
    let out = bump_alloc(112);
    let n = unsafe { host_circle_invoke(W_PTR as i32, W_LEN as i32, out as i32, 112) };
    let buf = sl_raw(out, 112);
    if n < 10 || !sl_eq(sl_sub(buf, 0, 5), sl_of(RES_MAGIC)) { err(50); return EMPTY; }
    let tag = unsafe { *out.add(5) };
    let plen = unsafe { u32::from_be_bytes([*out.add(6), *out.add(7), *out.add(8), *out.add(9)]) as usize };
    if 10 + plen != n as usize || plen > 96 { err(51); return EMPTY; }
    unsafe { *(ptr::addr_of_mut!(REQ_PTAG) as *mut u8).add(7) = tag; }
    sl_sub(buf, 10, 10 + plen)
}

#[derive(Copy, Clone)]
struct Meta {
    initialized: bool,
    archived: bool,
    read_only: bool,
    shard_index: u32,
    key_epoch: u32,
    ctx_count: u32,
    handoff_count: u32,
    member_count: u32,
    blob_count: u32,
    secret_count: u32,
    write_seq: u64,
    kv_entries: u32,
    kv_bytes: u64,
    owner: Sl,
    enc_meta: Sl,
    salt: Sl,
    prev: Sl,
    next: Sl,
}
const EMPTY_META: Meta = Meta {
    initialized: false, archived: false, read_only: false,
    shard_index: 1, key_epoch: 0, ctx_count: 0, handoff_count: 0,
    member_count: 0, blob_count: 0, secret_count: 0, write_seq: 0, kv_entries: 0, kv_bytes: 0,
    owner: EMPTY, enc_meta: EMPTY, salt: EMPTY, prev: EMPTY, next: EMPTY,
};
static mut META: Meta = EMPTY_META;
#[inline(always)]
fn meta_mut() -> &'static mut Meta { unsafe { &mut *ptr::addr_of_mut!(META) } }

#[inline(never)]
fn load_meta() -> bool {
    let m = meta_mut();
    *m = EMPTY_META;
    k_c(c"m".as_ptr());
    if !r_kv() { return true; }
    let (init, arch, ro) = (r_u8(), r_u8(), r_u8());
    let (si, ke, cc, hc, mc, bc, kve, kvb) =
        (r_u32(), r_u32(), r_u32(), r_u32(), r_u32(), r_u32(), r_u32(), r_u64());
    let (ow, em, sa, pr, nx) = (r_bs(), r_bs(), r_bs(), r_bs(), r_bs());
    if !r_ok() { err(61); return false; }
    m.initialized = init != 0; m.archived = arch != 0; m.read_only = ro != 0;
    m.shard_index = si; m.key_epoch = ke; m.ctx_count = cc; m.handoff_count = hc;
    m.member_count = mc; m.blob_count = bc; m.kv_entries = kve; m.kv_bytes = kvb;
    m.owner = ow; m.enc_meta = em; m.salt = sa; m.prev = pr; m.next = nx;
    if unsafe { R_I + 4 <= R_LEN } {
        let sc = r_u32();
        if r_ok() { m.secret_count = sc; }
    }
    if unsafe { R_I + 8 <= R_LEN } {
        let ws = r_u64();
        if r_ok() { m.write_seq = ws; }
    }
    true
}

#[inline(never)]
fn save_meta() -> bool {
    let m = meta_mut();
    m.write_seq = m.write_seq.saturating_add(1);
    w_new();
    w_u8(m.initialized as u8); w_u8(m.archived as u8); w_u8(m.read_only as u8);
    w_u32(m.shard_index); w_u32(m.key_epoch); w_u32(m.ctx_count); w_u32(m.handoff_count);
    w_u32(m.member_count); w_u32(m.blob_count); w_u32(m.kv_entries); w_u64(m.kv_bytes);
    w_bs(m.owner); w_bs(m.enc_meta); w_bs(m.salt); w_bs(m.prev); w_bs(m.next);
    w_u32(m.secret_count);
    w_u64(m.write_seq);
    k_c(c"m".as_ptr()); k_put_sl(w_cur(), false)
}

#[derive(Copy, Clone)]
struct Member {
    exists: bool,
    role: u8,
    revoked: bool,
    indexed: bool,
    joined: u64,
    last_seen: u64,
    writes: u32,
    enc_pubkey: Sl,
    enc_profile: Sl,
}
const EMPTY_MEMBER: Member = Member {
    exists: false, role: 0, revoked: false, indexed: false,
    joined: 0, last_seen: 0, writes: 0, enc_pubkey: EMPTY, enc_profile: EMPTY,
};
static mut MEM: Member = EMPTY_MEMBER;
static mut MEM2: Member = EMPTY_MEMBER;

#[inline(never)]
fn member_index_count() -> u32 { k_c(c"uc".as_ptr()); k_get_u32() }

#[inline(never)]
fn append_member_index(addr: Sl) -> bool {
    if !is_valid_addr(addr) { return true; }
    let idx = member_index_count();
    k_num(b'U', idx / MEMBER_BUCKET);
    let mut ok_k = false;
    let raw = k_get_sl(&mut ok_k);
    if ok_k { w_reset(sl_len(raw) + 47); w_s(raw); } else { w_new(); }
    w_s(addr);
    if !k_put_w() { return false; }
    k_c(c"uc".as_ptr()); k_put_u32(idx + 1)
}

#[inline(never)]
fn load_member_into(addr: Sl, dst: &mut Member) {
    *dst = EMPTY_MEMBER;
    k_pref(b'u', addr);
    if !r_kv() { return; }
    let (role, flags, joined, last_seen, writes) = (r_u8(), r_u8(), r_u64(), r_u64(), r_u32());
    let (pk, prof) = (r_bs(), r_bs());
    if !r_ok() { return; }
    dst.exists = true; dst.role = role;
    dst.revoked = (flags & 1) != 0; dst.indexed = (flags & 2) != 0;
    dst.joined = joined; dst.last_seen = last_seen; dst.writes = writes;
    dst.enc_pubkey = pk; dst.enc_profile = prof;
}

#[inline(never)]
fn save_member(u: &mut Member, addr: Sl, ep: u64) -> bool {
    let m = meta_mut();
    if !u.exists { u.exists = true; u.joined = ep; m.member_count = m.member_count.saturating_add(1); }
    if !u.indexed && is_valid_addr(addr) { u.indexed = true; if !append_member_index(addr) { return false; } }
    w_reset(96 + sl_len(u.enc_pubkey) + sl_len(u.enc_profile));
    w_u8(u.role); w_u8((u.revoked as u8) | ((u.indexed as u8) << 1));
    w_u64(u.joined); w_u64(u.last_seen); w_u32(u.writes);
    w_bs(u.enc_pubkey); w_bs(u.enc_profile);
    k_pref(b'u', addr); k_put_w()
}

#[inline(never)]
fn is_member_allowed(addr: Sl) -> bool {
    let m = meta_mut();
    if !m.initialized || !is_valid_addr(addr) { return false; }
    if sl_eq(addr, m.owner) { return true; }
    k_pref(b'a', addr);
    let mut ok_k = false;
    let v = k_get_sl(&mut ok_k);
    ok_k && !sl_empty(v) && unsafe { *sl_ptr(v) } != 0
}

#[inline(never)]
fn require_member(caller: Sl, allow_arch: bool, allow_ro: bool) -> bool {
    let m = meta_mut();
    if !m.initialized { err(100); return false; }
    if !allow_arch && m.archived { err(101); return false; }
    if !allow_ro && m.read_only && !sl_eq(caller, m.owner) { err(105); return false; }
    if !is_valid_addr(caller) { err(102); return false; }
    let u = unsafe { &mut *ptr::addr_of_mut!(MEM) };
    load_member_into(caller, u);
    if u.revoked && !sl_eq(caller, m.owner) { err(103); return false; }
    if !is_member_allowed(caller) { err(104); return false; }
    true
}

#[inline(never)]
fn require_admin(caller: Sl, allow_arch: bool) -> bool {
    if !require_member(caller, allow_arch, false) { return false; }
    if sl_eq(caller, meta_mut().owner) || unsafe { MEM.role } >= 1 { return true; }
    err(190); false
}

#[inline(never)]
fn require_owner(caller: Sl, allow_arch: bool) -> bool {
    if !require_member(caller, allow_arch, true) { return false; }
    if sl_eq(caller, meta_mut().owner) { return true; }
    err(190); false
}

#[derive(Copy, Clone)]
struct CtxRec {
    cid: u32,
    rev: u32,
    flags: u8,
    created: u64,
    updated: u64,
    slot_tag: Sl,
    author: Sl,
    last_editor: Sl,
    payload: Sl,
}
static mut CTX: CtxRec = CtxRec {
    cid: 0, rev: 0, flags: 0, created: 0, updated: 0,
    slot_tag: EMPTY, author: EMPTY, last_editor: EMPTY, payload: EMPTY,
};
#[inline(always)]
fn ctx_mut() -> &'static mut CtxRec { unsafe { &mut *ptr::addr_of_mut!(CTX) } }

#[inline(never)]
fn load_ctx(cid: u32) -> bool {
    k_num(b'c', cid);
    if !r_kv() { return false; }
    let c = ctx_mut();
    c.cid = r_u32(); c.rev = r_u32(); c.flags = r_u8();
    c.created = r_u64(); c.updated = r_u64();
    c.slot_tag = r_bs(); c.author = r_bs(); c.last_editor = r_bs(); c.payload = r_bs();
    r_ok()
}

#[inline(never)]
fn save_ctx() -> bool {
    let c = ctx_mut();
    w_reset(192 + sl_len(c.payload));
    w_u32(c.cid); w_u32(c.rev); w_u8(c.flags);
    w_u64(c.created); w_u64(c.updated);
    w_bs(c.slot_tag); w_bs(c.author); w_bs(c.last_editor); w_bs(c.payload);
    k_num(b'c', c.cid); k_put_w()
}

#[derive(Copy, Clone)]
struct Handoff {
    hid: u32,
    status: u8,
    priority: u8,
    created: u64,
    updated: u64,
    lease_until: u64,
    ctx_cid: u32,
    notes: u32,
    author: Sl,
    claimer: Sl,
    payload: Sl,
    result: Sl,
}
static mut HND: Handoff = Handoff {
    hid: 0, status: 0, priority: 1, created: 0, updated: 0, lease_until: 0,
    ctx_cid: 0, notes: 0, author: EMPTY, claimer: EMPTY, payload: EMPTY, result: EMPTY,
};
#[inline(always)]
fn hnd_mut() -> &'static mut Handoff { unsafe { &mut *ptr::addr_of_mut!(HND) } }

#[inline(never)]
fn load_handoff(hid: u32) -> bool {
    k_num(b'H', hid);
    if !r_kv() { return false; }
    let h = hnd_mut();
    h.hid = r_u32(); h.status = r_u8(); h.priority = r_u8();
    h.created = r_u64(); h.updated = r_u64(); h.lease_until = r_u64();
    h.ctx_cid = r_u32(); h.notes = r_u32();
    h.author = r_bs(); h.claimer = r_bs(); h.payload = r_bs(); h.result = r_bs();
    r_ok()
}

#[inline(never)]
fn save_handoff() -> bool {
    let h = hnd_mut();
    w_reset(224 + sl_len(h.payload) + sl_len(h.result));
    w_u32(h.hid); w_u8(h.status); w_u8(h.priority);
    w_u64(h.created); w_u64(h.updated); w_u64(h.lease_until);
    w_u32(h.ctx_cid); w_u32(h.notes);
    w_bs(h.author); w_bs(h.claimer); w_bs(h.payload); w_bs(h.result);
    k_num(b'H', h.hid); k_put_w()
}

#[derive(Copy, Clone)]
struct Note {
    seq: u32,
    created: u64,
    author: Sl,
    payload: Sl,
}
const EMPTY_NOTE: Note = Note { seq: 0, created: 0, author: EMPTY, payload: EMPTY };
static mut NOTES: [Note; 16] = [EMPTY_NOTE; 16];
fn notes_slice(cnt: usize) -> &'static [Note] {
    unsafe { slice::from_raw_parts(ptr::addr_of!(NOTES) as *const Note, cnt) }
}
fn notes_mut(cnt: usize) -> &'static mut [Note] {
    unsafe { slice::from_raw_parts_mut(ptr::addr_of_mut!(NOTES) as *mut Note, cnt) }
}

#[inline(never)]
fn handoff_note_width(hid: u32) -> u32 {
    k_pair(b'r', hid, 0);
    let mut ok_k = false;
    let raw = k_get_sl(&mut ok_k);
    if ok_k && sl_len(raw) >= 2 {
        let rp = sl_ptr(raw);
        let cnt = unsafe { u16::from_le_bytes([*rp, *rp.add(1)]) } as u32;
        if cnt > NOTE_BUCKET { return 16; }
    }
    NOTE_BUCKET
}

#[inline(never)]
fn load_notes_bucket(hid: u32, bucket: u32) -> i32 {
    k_pair(b'r', hid, bucket);
    if !r_kv() { return 0; }
    let n = r_u16() as usize;
    if !r_ok() || n > 16 { err(62); return -1; }
    for it in notes_mut(n).iter_mut() {
        *it = Note { seq: r_u32(), created: r_u64(), author: r_bs(), payload: r_bs() };
        if !r_ok() { err(62); return -1; }
    }
    n as i32
}

#[inline(never)]
fn append_handoff_note_inner(hid: u32, seq: u32, ep: u64, author: Sl, payload: Sl) -> bool {
    let width = handoff_note_width(hid);
    let bucket = (seq - 1) / width;
    k_pair(b'r', hid, bucket);
    let mut ok_k = false;
    let raw = k_get_sl(&mut ok_k);
    if ok_k {
        let rlen = sl_len(raw);
        if rlen < 2 { err(62); return false; }
        let rp = sl_ptr(raw);
        let cnt = unsafe { u16::from_le_bytes([*rp, *rp.add(1)]) };
        if (cnt as u32) >= width { err(62); return false; }
        w_reset(rlen + 80 + sl_len(payload));
        w_u16(cnt + 1);
        w_s(sl_sub(raw, 2, rlen));
    } else {
        w_reset(80 + sl_len(payload));
        w_u16(1);
    }
    w_u32(seq); w_u64(ep); w_bs(author); w_bs(payload);
    k_pair(b'r', hid, bucket);
    k_put_w()
}

#[inline(never)]
fn save_vault_kv(addr: Sl, handle: Sl, vault: Sl, force: bool) -> bool {
    let lh = norm_handle(handle);
    if sl_empty(lh) { err(121); return false; }
    if !is_vault(vault) { err(118); return false; }
    if !force {
        k_pref(b'h', lh);
        let mut ok_k = false;
        let ow = k_get_sl(&mut ok_k);
        if ok_k && !sl_eq(ow, addr) { err(119); return false; }
    }
    k_pref(b'k', addr);
    if r_kv() {
        let old_h = r_bs();
        if r_ok() {
            let old_lh = norm_handle(old_h);
            if !sl_empty(old_lh) && !sl_eq(old_lh, lh) {
                k_pref(b'h', old_lh);
                let mut ok_o = false;
                let cur_ow = k_get_sl(&mut ok_o);
                if ok_o && sl_eq(cur_ow, addr) { k_del_tracked(); }
            }
        }
    }
    w_reset(64 + sl_len(vault));
    w_bs(handle); w_bs(vault);
    k_pref(b'k', addr);
    if !k_put_w() { return false; }
    k_pref(b'h', lh);
    k_put_sl(addr, true)
}

#[inline(never)]
fn w_member_json(addr: Sl, u: &Member) {
    let allowed = is_member_allowed(addr);
    let handle = {
        k_pref(b'k', addr);
        if r_kv() { let h = r_bs(); if r_ok() { h } else { EMPTY } } else { EMPTY }
    };
    w_u8(b'{');
    w_js(c"addr".as_ptr(), addr); w_jb(c"exists".as_ptr(), u.exists);
    w_jb(c"allowed".as_ptr(), allowed); w_js(c"handle".as_ptr(), handle);
    w_j32(c"role".as_ptr(), u.role as u32); w_jb(c"revoked".as_ptr(), u.revoked);
    w_ju(c"joined".as_ptr(), u.joined); w_ju(c"last_seen".as_ptr(), u.last_seen);
    w_j32(c"writes".as_ptr(), u.writes);
    w_js(c"enc_pubkey".as_ptr(), u.enc_pubkey); w_js(c"enc_profile".as_ptr(), u.enc_profile);
    w_u8(b'}');
}

#[inline(never)]
fn w_ctx_json(omit_payload: bool) {
    let c = ctx_mut();
    w_u8(b'{');
    w_j32(c"cid".as_ptr(), c.cid); w_j32(c"rev".as_ptr(), c.rev);
    w_js(c"slot_tag".as_ptr(), c.slot_tag);
    w_jb(c"pinned".as_ptr(), (c.flags & 1) != 0);
    w_jb(c"archived".as_ptr(), (c.flags & 2) != 0);
    w_ju(c"created".as_ptr(), c.created); w_ju(c"updated".as_ptr(), c.updated);
    w_js(c"author".as_ptr(), c.author); w_js(c"last_editor".as_ptr(), c.last_editor);
    w_js(c"payload".as_ptr(), if omit_payload { EMPTY } else { c.payload });
    w_u8(b'}');
}

#[inline(never)]
fn w_handoff_json(ep: u64) {
    let h = hnd_mut();
    let expired = h.status == 1 && h.lease_until <= ep;
    w_u8(b'{');
    w_j32(c"hid".as_ptr(), h.hid); w_j32(c"status".as_ptr(), h.status as u32);
    w_j32(c"priority".as_ptr(), h.priority as u32);
    w_ju(c"created".as_ptr(), h.created); w_ju(c"updated".as_ptr(), h.updated);
    w_ju(c"lease_until".as_ptr(), h.lease_until);
    w_jb(c"lease_expired".as_ptr(), expired);
    w_j32(c"ctx_cid".as_ptr(), h.ctx_cid); w_j32(c"notes".as_ptr(), h.notes);
    w_js(c"author".as_ptr(), h.author); w_js(c"claimer".as_ptr(), h.claimer);
    w_js(c"payload".as_ptr(), h.payload); w_js(c"result".as_ptr(), h.result);
    w_u8(b'}');
}

#[derive(Copy, Clone)]
struct SecretRec {
    sid: u32,
    rev: u32,
    kind: u8,
    policy: u8,
    flags: u8,
    created: u64,
    updated: u64,
    sec_tag: Sl,
    author: Sl,
    last_editor: Sl,
    meta_payload: Sl,
    secret_payload: Sl,
}
static mut SEC: SecretRec = SecretRec {
    sid: 0, rev: 0, kind: 0, policy: 0, flags: 0, created: 0, updated: 0,
    sec_tag: EMPTY, author: EMPTY, last_editor: EMPTY, meta_payload: EMPTY, secret_payload: EMPTY,
};
#[inline(always)]
fn sec_mut() -> &'static mut SecretRec { unsafe { &mut *ptr::addr_of_mut!(SEC) } }

#[inline(never)]
fn load_secret(sid: u32) -> bool {
    k_num(b'S', sid);
    if !r_kv() { return false; }
    let s = sec_mut();
    s.sid = r_u32(); s.rev = r_u32(); s.kind = r_u8(); s.policy = r_u8(); s.flags = r_u8();
    s.created = r_u64(); s.updated = r_u64();
    s.sec_tag = r_bs(); s.author = r_bs(); s.last_editor = r_bs();
    s.meta_payload = r_bs(); s.secret_payload = r_bs();
    r_ok()
}

#[inline(never)]
fn save_secret() -> bool {
    let s = sec_mut();
    w_reset(256 + sl_len(s.meta_payload) + sl_len(s.secret_payload));
    w_u32(s.sid); w_u32(s.rev); w_u8(s.kind); w_u8(s.policy); w_u8(s.flags);
    w_u64(s.created); w_u64(s.updated);
    w_bs(s.sec_tag); w_bs(s.author); w_bs(s.last_editor);
    w_bs(s.meta_payload); w_bs(s.secret_payload);
    k_num(b'S', s.sid); k_put_w()
}

#[inline(never)]
fn w_secret_json(include_value: bool) {
    let s = sec_mut();
    w_u8(b'{');
    w_j32(c"sid".as_ptr(), s.sid); w_j32(c"rev".as_ptr(), s.rev);
    w_j32(c"kind".as_ptr(), s.kind as u32); w_j32(c"policy".as_ptr(), s.policy as u32);
    w_jb(c"archived".as_ptr(), (s.flags & 1) != 0);
    w_js(c"sec_tag".as_ptr(), s.sec_tag);
    w_ju(c"created".as_ptr(), s.created); w_ju(c"updated".as_ptr(), s.updated);
    w_js(c"author".as_ptr(), s.author); w_js(c"last_editor".as_ptr(), s.last_editor);
    w_js(c"meta_payload".as_ptr(), s.meta_payload);
    if include_value { w_js(c"secret_payload".as_ptr(), s.secret_payload); }
    w_u8(b'}');
}

const U_METHODS: &[u8] = b"init\0register_vault\0set_member\0set_profile\0set_member_keys\0update_pw_wraps\0rotate_key_epoch\0put_context\0create_handoff\0claim_handoff\0add_handoff_note\0complete_handoff\0put_blob\0set_read_only\0spawn_next\0seal_next\0import_member\0put_secret\0import_handoff";
const Q_METHODS: &[u8] = b"get_meta\0get_epoch_keys\0get_vault\0get_member\0get_members\0get_context\0get_contexts\0get_handoff\0get_handoffs\0get_handoff_notes\0get_blob\0get_secret\0get_secrets";

fn run_entry(ptr: i32, len: i32, is_view: bool) -> i32 {
    if ptr < 0 || len < 0 { return 1; }
    unsafe { ERR = 0; }
    if !parse_request(sl_raw(ptr as usize as *const u8, len as usize)) { return 2; }
    if !load_meta() { return unsafe { ERR }; }
    if is_view { handle_query(); } else { handle_update(); }
    unsafe { ERR }
}

#[inline(never)]
fn finish_bool() { if save_meta() { write_bool(true); } }

#[inline(never)]
fn handle_update() {
    let ep = current_epoch();
    let caller = caller_sl();
    let m = meta_mut();
    let u = unsafe { &mut *ptr::addr_of_mut!(MEM) };

    match find_z(U_METHODS, unsafe { REQ_METH }) {
        0 => {
            if m.initialized || !is_valid_addr(caller) { return err(110); }
            let (enc_meta, salt, pw_wrap, prev) = (p_t(0), p_t(1), p_t(2), p_ot(3));
            let (si, ow_pk, ow_prof) = (p_opt_u32(4, 1), p_ot(5), p_ot(6));
            if !ok() { return; }
            if si == 0 || !is_hex_tag(salt, 16, 64) || !is_pw_wrap(pw_wrap) { return err(111); }
            if !require_e2e3(enc_meta, 1, 2048) { return; }
            if !sl_empty(prev) && !is_valid_addr(prev) { return err(112); }
            if !is_valid_pubkey(ow_pk) { return err(113); }
            if !sl_empty(ow_prof) && !require_e2e3(ow_prof, 1, 2048) { return; }

            m.initialized = true; m.archived = false;
            m.read_only = !sl_empty(prev);
            m.shard_index = si; m.key_epoch = 1;
            m.owner = caller; m.enc_meta = enc_meta; m.salt = salt; m.prev = prev;

            k_num(b'P', 1);
            if !k_put_sl(pw_wrap, true) { return; }
            k_pref(b'a', caller);
            if !k_put_sl(sl_of(&[1u8]), true) { return; }

            load_member_into(caller, u);
            u.role = 2; u.revoked = false; u.last_seen = ep;
            u.enc_pubkey = ow_pk; u.enc_profile = ow_prof;
            if save_member(u, caller, ep) {
                emit_ev(c"CloudInit".as_ptr(), caller);
                finish_bool();
            }
        }

        1 => {
            if !require_member(caller, false, false) { return; }
            let (handle, vault) = (p_t(0), p_t(1));
            if !ok() { return; }
            if !save_vault_kv(caller, handle, vault, false) { return; }
            u.last_seen = ep;
            if save_member(u, caller, ep) {
                emit_ev(c"VaultRegistered".as_ptr(), caller);
                finish_bool();
            }
        }

        2 => {
            if !require_admin(caller, false) { return; }
            let (target, allow, role, pk, prof) =
                (p_t(0), p_u32(1) != 0, p_opt_u32(2, 0), p_ot(3), p_ot(4));
            if !ok() { return; }
            if !is_valid_addr(target) || role > 1 || sl_eq(target, m.owner) { return err(201); }
            if !is_valid_pubkey(pk) { return err(113); }
            if !sl_empty(prof) && !require_e2e3(prof, m.key_epoch, 2048) { return; }

            let tu = unsafe { &mut *ptr::addr_of_mut!(MEM2) };
            load_member_into(target, tu);
            if !sl_eq(caller, m.owner) && (tu.role >= 1 || role >= 1) { return err(202); }

            k_pref(b'a', target);
            if allow {
                if !k_put_sl(sl_of(&[1u8]), true) { return; }
                tu.revoked = false;
            } else {
                k_del_tracked();
                tu.revoked = true;
            }
            tu.role = role as u8;
            if !sl_empty(pk) { tu.enc_pubkey = pk; }
            if !sl_empty(prof) { tu.enc_profile = prof; }
            if save_member(tu, target, ep) {
                emit_ev(if allow { c"MemberAdded".as_ptr() } else { c"MemberRevoked".as_ptr() }, target);
                finish_bool();
            }
        }

        3 => {
            if !require_member(caller, false, false) { return; }
            let (pk, prof) = (p_ot(0), p_ot(1));
            if !ok() { return; }
            if !is_valid_pubkey(pk) { return err(113); }
            if !sl_empty(prof) && !require_e2e3(prof, m.key_epoch, 2048) { return; }
            if !sl_empty(pk) { u.enc_pubkey = pk; }
            if !sl_empty(prof) { u.enc_profile = prof; }
            u.last_seen = ep;
            if save_member(u, caller, ep) {
                emit_ev(c"ProfileUpdated".as_ptr(), caller);
                finish_bool();
            }
        }

        4 => {
            if !require_owner(caller, false) { return; }
            let (target_ep, lines) = (p_u32(0), p_b(1));
            if !ok() { return; }
            if target_ep == 0 || target_ep > m.key_epoch { return err(221); }
            let mut pos = 0; let mut cnt = 0u64;
            while pos <= sl_len(lines) {
                let line = trim(next_part(lines, &mut pos, b'\n'));
                if sl_empty(line) { continue; }
                if cnt >= 64 { return err(222); }
                let mut sp = 0usize;
                let lp = sl_ptr(line); let ln = sl_len(line);
                while sp < ln && unsafe { *lp.add(sp) != b' ' && *lp.add(sp) != b'\t' } { sp += 1; }
                let addr = sl_sub(line, 0, sp);
                let wrap = trim(sl_sub(line, sp, ln));
                if !is_valid_addr(addr) || !is_member_wrap(wrap) { return err(223); }
                if !is_member_allowed(addr) { return err(201); }
                k_num_sl(b'W', target_ep, addr);
                if !k_put_sl(wrap, true) { return; }
                cnt += 1;
            }
            if cnt == 0 { return err(224); }
            if save_meta() {
                emit_ev(c"MemberKeysSet".as_ptr(), caller);
                write_u64(cnt);
            }
        }

        5 => {
            if !require_owner(caller, false) { return; }
            let (new_salt, lines, new_em) = (p_t(0), p_b(1), p_ot(2));
            if !ok() { return; }
            if !is_hex_tag(new_salt, 16, 64) { return err(111); }
            if !sl_empty(new_em) && !require_e2e3(new_em, m.key_epoch, 2048) { return; }
            let mut pos = 0; let mut cnt = 0u64;
            let mut seen_lo: u64 = 0;
            let mut seen_hi: u64 = 0;
            if m.key_epoch > 128 { return err(222); }
            while pos <= sl_len(lines) {
                let line = trim(next_part(lines, &mut pos, b'\n'));
                if sl_empty(line) { continue; }
                if cnt >= 128 { return err(222); }
                let mut sp = 0usize;
                let lp = sl_ptr(line); let ln = sl_len(line);
                while sp < ln && unsafe { *lp.add(sp) != b' ' && *lp.add(sp) != b'\t' } { sp += 1; }
                let e_num = parse_u32_strict(sl_sub(line, 0, sp));
                let wrap = trim(sl_sub(line, sp, ln));
                if e_num == 0 || e_num > m.key_epoch || !is_pw_wrap(wrap) { return err(225); }
                let bit = (e_num - 1) as u32;
                if bit < 64 {
                    if (seen_lo & (1u64 << bit)) != 0 { return err(225); }
                    seen_lo |= 1u64 << bit;
                } else {
                    if (seen_hi & (1u64 << (bit - 64))) != 0 { return err(225); }
                    seen_hi |= 1u64 << (bit - 64);
                }
                k_num(b'P', e_num);
                if !k_put_sl(wrap, true) { return; }
                cnt += 1;
            }
            if cnt != (m.key_epoch as u64) { return err(224); }
            m.salt = new_salt;
            if !sl_empty(new_em) { m.enc_meta = new_em; }
            if save_meta() {
                emit_ev(c"PasswordRotated".as_ptr(), caller);
                write_u64(cnt);
            }
        }

        6 => {
            if !require_owner(caller, false) { return; }
            let (revoke_addr, new_pw_wrap, owner_wrap, new_em) = (p_ot(0), p_t(1), p_ot(2), p_ot(3));
            if !ok() { return; }
            if m.key_epoch >= MAX_EPOCH { return err(226); }
            if !is_pw_wrap(new_pw_wrap) { return err(225); }
            if !sl_empty(owner_wrap) && !is_member_wrap(owner_wrap) { return err(223); }
            let next_ep = m.key_epoch + 1;
            if !sl_empty(new_em) && !require_e2e3(new_em, next_ep, 2048) { return; }

            if !sl_empty(revoke_addr) {
                if !is_valid_addr(revoke_addr) || sl_eq(revoke_addr, m.owner) { return err(201); }
                k_pref(b'a', revoke_addr);
                k_del_tracked();
                let tu = unsafe { &mut *ptr::addr_of_mut!(MEM2) };
                load_member_into(revoke_addr, tu);
                tu.revoked = true;
                if !save_member(tu, revoke_addr, ep) { return; }
            }

            m.key_epoch = next_ep;
            if !sl_empty(new_em) { m.enc_meta = new_em; }
            k_num(b'P', next_ep);
            if !k_put_sl(new_pw_wrap, true) { return; }
            if !sl_empty(owner_wrap) {
                k_num_sl(b'W', next_ep, m.owner);
                if !k_put_sl(owner_wrap, true) { return; }
            }
            if save_meta() {
                w_new(); w_dec(next_ep as u64);
                emit_ev(c"KeyRotated".as_ptr(), w_cur());
                write_u64(next_ep as u64);
            }
        }

        7 => {
            if !require_member(caller, false, false) { return; }
            let (slot_tag, exp_rev, flags, payload) = (p_t(0), p_i64(1), p_opt_u32(2, 0), p_b(3));
            if !ok() { return; }
            if !is_hex_tag(slot_tag, 16, 64) || flags > 3 { return err(141); }
            if !require_e2e3(payload, m.key_epoch, MAX_CTX_PAYLOAD) { return; }

            k_pref(b's', slot_tag);
            let existing_cid = k_get_u32();
            let c = ctx_mut();
            if existing_cid == 0 {
                if exp_rev > 0 { return err(145); }
                m.ctx_count = m.ctx_count.saturating_add(1);
                c.cid = m.ctx_count; c.rev = 1; c.flags = flags as u8;
                c.created = ep; c.updated = ep;
                c.slot_tag = slot_tag; c.author = caller; c.last_editor = caller; c.payload = payload;
                k_pref(b's', slot_tag);
                if !k_put_u32(c.cid) { return; }
            } else {
                if !load_ctx(existing_cid) { return err(62); }
                if exp_rev >= 0 && (c.rev as i64) != exp_rev { return err(145); }
                c.rev = c.rev.saturating_add(1);
                c.flags = flags as u8;
                c.updated = ep;
                c.last_editor = caller;
                c.payload = payload;
            }
            u.last_seen = ep; u.writes = u.writes.saturating_add(1);
            let out_cid = c.cid; let out_rev = c.rev;
            if save_ctx() && save_member(u, caller, ep) && save_meta() {
                w_new(); w_dec(out_cid as u64); w_u8(b':'); w_dec(out_rev as u64);
                emit_ev(c"ContextPut".as_ptr(), w_cur());
                write_u64(out_cid as u64);
            }
        }

        8 => {
            if !require_member(caller, false, false) { return; }
            let (priority, ctx_cid, payload) = (p_opt_u32(0, 1), p_opt_u32(1, 0), p_b(2));
            if !ok() { return; }
            if priority > 3 || (ctx_cid > 0 && ctx_cid > m.ctx_count) { return err(148); }
            if !require_e2e3(payload, m.key_epoch, MAX_HANDOFF_PAYLOAD) { return; }

            m.handoff_count = m.handoff_count.saturating_add(1);
            let h = hnd_mut();
            h.hid = m.handoff_count; h.status = 0; h.priority = priority as u8;
            h.created = ep; h.updated = ep; h.lease_until = 0;
            h.ctx_cid = ctx_cid; h.notes = 0;
            h.author = caller; h.claimer = EMPTY; h.payload = payload; h.result = EMPTY;
            u.last_seen = ep; u.writes = u.writes.saturating_add(1);
            let out_hid = h.hid;
            if save_handoff() && save_member(u, caller, ep) && save_meta() {
                w_new(); w_dec(out_hid as u64);
                emit_ev(c"HandoffCreated".as_ptr(), w_cur());
                write_u64(out_hid as u64);
            }
        }

        9 => {
            if !require_member(caller, false, false) { return; }
            let (hid, lease_req, note_pl) = (p_u32(0), p_opt_u32(1, 300), p_o(2));
            if !ok() { return; }
            if hid == 0 || !load_handoff(hid) { return err(150); }
            let h = hnd_mut();
            if h.status >= 2 { return err(151); }
            if h.status == 1 && !sl_eq(h.claimer, caller) && h.lease_until > ep { return err(152); }
            if !sl_empty(note_pl) && !require_e2e3(note_pl, m.key_epoch, MAX_NOTE_PAYLOAD) { return; }

            let lease = lease_req.clamp(10, 50000) as u64;
            h.status = 1; h.claimer = caller; h.lease_until = ep.saturating_add(lease); h.updated = ep;
            if !sl_empty(note_pl) {
                h.notes = h.notes.saturating_add(1);
                if !append_handoff_note_inner(hid, h.notes, ep, caller, note_pl) { return; }
            }
            u.last_seen = ep; u.writes = u.writes.saturating_add(1);
            let out_until = h.lease_until;
            if save_handoff() && save_member(u, caller, ep) && save_meta() {
                w_new(); w_dec(hid as u64); w_u8(b':'); w_dec(out_until);
                emit_ev(c"HandoffClaimed".as_ptr(), w_cur());
                write_u64(out_until);
            }
        }

        10 => {
            if !require_member(caller, false, false) { return; }
            let (hid, payload) = (p_u32(0), p_b(1));
            if !ok() { return; }
            if hid == 0 || !load_handoff(hid) { return err(150); }
            let h = hnd_mut();
            if h.status >= 2 { return err(151); }
            if !require_e2e3(payload, m.key_epoch, MAX_NOTE_PAYLOAD) { return; }
            h.notes = h.notes.saturating_add(1);
            h.updated = ep;
            let seq = h.notes;
            if !append_handoff_note_inner(hid, seq, ep, caller, payload) { return; }
            u.last_seen = ep; u.writes = u.writes.saturating_add(1);
            if save_handoff() && save_member(u, caller, ep) && save_meta() {
                w_new(); w_dec(hid as u64); w_u8(b':'); w_dec(seq as u64);
                emit_ev(c"HandoffNote".as_ptr(), w_cur());
                write_u64(seq as u64);
            }
        }

        11 => {
            if !require_member(caller, false, false) { return; }
            let (hid, new_st, res_pl) = (p_u32(0), p_u32(1), p_o(2));
            if !ok() { return; }
            if hid == 0 || !load_handoff(hid) { return err(150); }
            if new_st != 0 && new_st != 2 && new_st != 3 { return err(153); }
            let h = hnd_mut();
            let is_priv = sl_eq(caller, m.owner) || u.role >= 1;
            if h.status >= 2 && !is_priv { return err(151); }
            let active_claimer = h.status == 1 && !sl_empty(h.claimer) && sl_eq(caller, h.claimer) && h.lease_until > ep;
            let can_act = is_priv || sl_eq(caller, h.author) || active_claimer;
            if !can_act { return err(155); }
            if !sl_empty(res_pl) && !require_e2e3(res_pl, m.key_epoch, MAX_HANDOFF_PAYLOAD) { return; }

            h.status = new_st as u8;
            h.updated = ep;
            if new_st == 0 {
                h.claimer = EMPTY;
                h.lease_until = 0;
            }
            if !sl_empty(res_pl) { h.result = res_pl; }
            u.last_seen = ep; u.writes = u.writes.saturating_add(1);
            if save_handoff() && save_member(u, caller, ep) && save_meta() {
                w_new(); w_dec(hid as u64); w_u8(b':'); w_dec(new_st as u64);
                emit_ev(c"HandoffUpdated".as_ptr(), w_cur());
                write_bool(true);
            }
        }

        12 => {
            if !require_member(caller, false, false) { return; }
            let payload = p_b(0);
            if !ok() { return; }
            if !require_e2e3(payload, m.key_epoch, MAX_BLOB_PAYLOAD) { return; }
            m.blob_count = m.blob_count.saturating_add(1);
            let bid = m.blob_count;
            w_reset(96 + sl_len(payload));
            w_u32(bid); w_u64(ep); w_bs(caller); w_bs(payload);
            k_num(b'b', bid);
            u.last_seen = ep; u.writes = u.writes.saturating_add(1);
            if k_put_w() && save_member(u, caller, ep) && save_meta() {
                w_new(); w_dec(bid as u64);
                emit_ev(c"BlobPut".as_ptr(), w_cur());
                write_u64(bid as u64);
            }
        }

        13 => {
            if !require_owner(caller, false) { return; }
            let ro = p_u32(0) != 0;
            if !ok() { return; }
            m.read_only = ro;
            emit_ev(c"ReadOnlySet".as_ptr(), caller);
            finish_bool();
        }

        14 => {
            if !require_owner(caller, false) { return; }
            let code_b64 = p_t(0);
            if !ok() { return; }
            if sl_len(code_b64) < 16 || !is_b64_chars(code_b64) { return err(241); }
            w_reset(sl_len(code_b64) + 340);
            w_c(c"{\"runtime\":\"wasm_v1\",\"privacy_class\":\"public\",\"browser_mode\":\"gateway_allowed\",\"resource_mode\":\"public_resources\",\"code_b64\":\"".as_ptr());
            w_s(code_b64);
            w_c(c"\",\"policy_hash\":null,\"members_root\":null,\"export_policy\":null,\"limits\":{\"max_stable_bytes\":\"33554432\",\"max_assets_bytes\":\"33554432\",\"max_inline_value\":\"65536\",\"max_wasm_bytes\":\"33554432\"}}".as_ptr());
            let spec = w_cur();
            let next_id = circle_invoke(c"circle_spawn".as_ptr(), 4, spec, 4, c_sl(c"caller".as_ptr()), 2);
            if !ok() { return; }
            if unsafe { *(ptr::addr_of!(REQ_PTAG) as *const u8).add(7) } != 4 || !is_valid_addr(next_id) { return err(242); }
            emit_ev(c"ShardSpawned".as_ptr(), next_id);
            write_s(next_id);
        }

        15 => {
            if !require_owner(caller, false) { return; }
            let next = p_t(0);
            let has_exp = unsafe { REQ_PCNT > 1 && *(ptr::addr_of!(REQ_PTAG) as *const u8).add(1) != 0 };
            let exp_seq = if has_exp { p_i64(1) } else { -1 };
            if !ok() { return; }
            if !is_valid_addr(next) || !sl_empty(m.next) || sl_eq(next, m.prev) { return err(231); }
            if has_exp && exp_seq < 0 { return err(11); }
            if exp_seq >= 0 && m.write_seq != (exp_seq as u64) { return err(232); }
            m.next = next; m.archived = true;
            if save_meta() { emit_ev(c"ShardSealed".as_ptr(), next); write_s(next); }
        }

        16 => {
            if !require_owner(caller, false) { return; }
            let (addr, role, allow, pk, prof, handle, vault) =
                (p_t(0), p_u32(1), p_u32(2) != 0, p_ot(3), p_ot(4), p_ot(5), p_ot(6));
            if !ok() { return; }
            if !is_valid_addr(addr) || role > 2 || !is_valid_pubkey(pk) { return err(201); }
            let tu = unsafe { &mut *ptr::addr_of_mut!(MEM2) };
            load_member_into(addr, tu);
            tu.role = if sl_eq(addr, m.owner) { 2 } else { role.min(1) as u8 };
            tu.revoked = !allow && !sl_eq(addr, m.owner);
            if !sl_empty(pk) { tu.enc_pubkey = pk; }
            if !sl_empty(prof) { tu.enc_profile = prof; }
            k_pref(b'a', addr);
            if allow || sl_eq(addr, m.owner) {
                if !k_put_sl(sl_of(&[1u8]), true) { return; }
            } else { k_del_tracked(); }
            if !sl_empty(handle) && !sl_empty(vault) {
                if !save_vault_kv(addr, handle, vault, true) { return; }
            }
            if save_member(tu, addr, ep) { finish_bool(); }
        }

        17 => {
            if !require_owner(caller, false) { return; }
            let (sec_tag, exp_rev, kind, policy, flags, meta_pl, sec_pl) = (
                p_t(0), p_i64(1), p_opt_u32(2, 0), p_opt_u32(3, 0), p_opt_u32(4, 0), p_b(5), p_b(6)
            );
            if !ok() { return; }
            if !is_hex_tag(sec_tag, 16, 64) || kind > 3 || policy > 2 || flags > 1 { return err(141); }
            if kind == 2 && policy != 0 { return err(190); }
            if !require_e2e3(meta_pl, m.key_epoch, MAX_SECRET_META) { return; }
            if !require_e2e3(sec_pl, m.key_epoch, MAX_SECRET_PAYLOAD) { return; }
            if p_opt_u32(7, 0) != 2 || exp_rev < 0 { return err(190); }

            k_pref(b'K', sec_tag);
            let existing_sid = k_get_u32();
            let s = sec_mut();
            if existing_sid == 0 {
                if exp_rev > 0 { return err(145); }
                m.secret_count = m.secret_count.saturating_add(1);
                s.sid = m.secret_count; s.rev = 1;
                s.kind = kind as u8; s.policy = policy as u8; s.flags = flags as u8;
                s.created = ep; s.updated = ep;
                s.sec_tag = sec_tag; s.author = caller; s.last_editor = caller;
                s.meta_payload = meta_pl; s.secret_payload = sec_pl;
                k_pref(b'K', sec_tag);
                if !k_put_u32(s.sid) { return; }
            } else {
                if !load_secret(existing_sid) { return err(62); }
                if s.kind as u32 != kind || s.rev == u32::MAX { return err(190); }
                if exp_rev >= 0 && (s.rev as i64) != exp_rev { return err(145); }
                s.rev = s.rev.saturating_add(1);
                s.kind = kind as u8; s.policy = policy as u8; s.flags = flags as u8;
                s.updated = ep; s.last_editor = caller;
                s.meta_payload = meta_pl; s.secret_payload = sec_pl;
            }
            u.last_seen = ep; u.writes = u.writes.saturating_add(1);
            let out_sid = s.sid; let out_rev = s.rev;
            if save_secret() && save_member(u, caller, ep) && save_meta() {
                w_new(); w_dec(out_sid as u64); w_u8(b':'); w_dec(out_rev as u64);
                emit_ev(c"SecretPut".as_ptr(), w_cur());
                write_u64(out_sid as u64);
            }
        }

        18 => {
            if !require_owner(caller, false) { return; }
            let (status, priority, ctx_cid, lease_i64) = (p_opt_u32(0, 0), p_opt_u32(1, 1), p_opt_u32(2, 0), p_opt_i64(3, 0));
            let (author, claimer, payload, res_pl) = (p_t(4), p_ot(5), p_b(6), p_o(7));
            if !ok() { return; }
            if status > 3 || priority > 3 || lease_i64 < 0 || (ctx_cid > 0 && ctx_cid > m.ctx_count) { return err(148); }
            if !is_valid_addr(author) || (!sl_empty(claimer) && !is_valid_addr(claimer)) { return err(201); }
            if !require_e2e3(payload, m.key_epoch, MAX_HANDOFF_PAYLOAD) { return; }
            if !sl_empty(res_pl) && !require_e2e3(res_pl, m.key_epoch, MAX_HANDOFF_PAYLOAD) { return; }

            m.handoff_count = m.handoff_count.saturating_add(1);
            let h = hnd_mut();
            h.hid = m.handoff_count; h.status = status as u8; h.priority = priority as u8;
            h.created = ep; h.updated = ep; h.lease_until = lease_i64 as u64;
            h.ctx_cid = ctx_cid; h.notes = 0;
            h.author = author; h.claimer = claimer; h.payload = payload; h.result = res_pl;
            let out_hid = h.hid;
            if save_handoff() && save_meta() {
                w_new(); w_dec(out_hid as u64);
                emit_ev(c"HandoffImported".as_ptr(), w_cur());
                write_u64(out_hid as u64);
            }
        }

        _ => err(99),
    }
}

#[inline(never)]
fn handle_query() {
    let m = meta_mut();
    let ep = current_epoch();
    match find_z(Q_METHODS, unsafe { REQ_METH }) {
        0 => {
            w_jopen();
            w_js(c"version".as_ptr(), c_sl(c"octracloud-wasm/1.3".as_ptr()));
            w_jb(c"initialized".as_ptr(), m.initialized);
            w_jb(c"archived".as_ptr(), m.archived);
            w_jb(c"read_only".as_ptr(), m.read_only);
            w_j32(c"shard_index".as_ptr(), m.shard_index);
            w_j32(c"key_epoch".as_ptr(), m.key_epoch);
            w_js(c"owner".as_ptr(), m.owner);
            w_js(c"enc_meta".as_ptr(), m.enc_meta);
            w_js(c"salt".as_ptr(), m.salt);
            w_js(c"prev_circle".as_ptr(), m.prev);
            w_js(c"next_circle".as_ptr(), m.next);
            w_j32(c"ctx_count".as_ptr(), m.ctx_count);
            w_j32(c"handoff_count".as_ptr(), m.handoff_count);
            w_j32(c"secret_count".as_ptr(), m.secret_count);
            w_ju(c"write_seq".as_ptr(), m.write_seq);
            w_j32(c"member_count".as_ptr(), m.member_count);
            w_j32(c"indexed_members".as_ptr(), member_index_count());
            w_j32(c"blob_count".as_ptr(), m.blob_count);
            w_j32(c"kv_entries".as_ptr(), m.kv_entries);
            w_ju(c"kv_bytes".as_ptr(), m.kv_bytes);
            w_ju(c"epoch".as_ptr(), ep);
            w_jclose();
        }

        1 => {
            let addr = p_ot(0);
            let from_ep = p_opt_u32(1, 1).max(1);
            let ep_limit = p_opt_u32(2, 128).clamp(1, 256);
            let allowed = if sl_empty(addr) { false } else { is_member_allowed(addr) };
            w_jopen_cap(65536);
            w_j32(c"key_epoch".as_ptr(), m.key_epoch);
            w_js(c"salt".as_ptr(), m.salt);
            w_jb(c"allowed".as_ptr(), allowed);
            let end_ep = from_ep.saturating_add(ep_limit).saturating_sub(1).min(m.key_epoch);
            let mut next_ep: u32 = if end_ep < m.key_epoch { end_ep + 1 } else { 0 };
            let mark = heap_mark();
            w_jk(c"pw_wraps".as_ptr()); w_u8(b'[');
            let mut first = true;
            let mut e = from_ep;
            let mut pw_done = end_ep;
            while e <= end_ep {
                heap_restore(mark);
                if !first && unsafe { W_LEN } >= 24576 {
                    pw_done = e - 1;
                    next_ep = e;
                    break;
                }
                k_num(b'P', e);
                let mut ok_k = false;
                let w = k_get_sl(&mut ok_k);
                if ok_k && !sl_empty(w) {
                    if !first { w_u8(b','); } first = false;
                    w_u8(b'{'); w_j32(c"epoch".as_ptr(), e); w_js(c"wrap".as_ptr(), w); w_u8(b'}');
                }
                e += 1;
            }
            w_u8(b']');
            w_jk(c"member_wraps".as_ptr()); w_u8(b'[');
            if !sl_empty(addr) && is_valid_addr(addr) {
                let mut first_m = true;
                let mut em = from_ep;
                while em <= pw_done {
                    heap_restore(mark);
                    if !first_m && unsafe { W_LEN } >= 48000 {
                        if next_ep == 0 || em < next_ep { next_ep = em; }
                        break;
                    }
                    k_num_sl(b'W', em, addr);
                    let mut ok_k = false;
                    let w = k_get_sl(&mut ok_k);
                    if ok_k && !sl_empty(w) {
                        if !first_m { w_u8(b','); } first_m = false;
                        w_u8(b'{'); w_j32(c"epoch".as_ptr(), em); w_js(c"wrap".as_ptr(), w); w_u8(b'}');
                    }
                    em += 1;
                }
            }
            w_u8(b']');
            w_j32(c"next_epoch".as_ptr(), next_ep);
            w_jclose();
        }

        2 => {
            let q = p_t(0); if !ok() { return; }
            let mut ok_p = is_valid_addr(q);
            let addr = if ok_p { q } else {
                let lh = norm_handle(q);
                if !sl_empty(lh) { k_pref(b'h', lh); k_get_sl(&mut ok_p) } else { EMPTY }
            };
            if ok_p {
                k_pref(b'k', addr);
                if r_kv() {
                    let (handle, vault) = (r_bs(), r_bs());
                    if r_ok() {
                        w_jopen();
                        w_jb(c"exists".as_ptr(), true);
                        w_js(c"addr".as_ptr(), addr);
                        w_js(c"handle".as_ptr(), handle);
                        w_js(c"vault".as_ptr(), vault);
                        w_jclose();
                        return;
                    }
                }
            }
            write_s(c_sl(c"{\"exists\":false}".as_ptr()));
        }

        3 => {
            let addr = p_t(0); if !ok() { return; }
            let u = unsafe { &mut *ptr::addr_of_mut!(MEM) };
            load_member_into(addr, u);
            w_new(); w_member_json(addr, u); write_w();
        }

        4 => {
            let (page, limit) = (p_opt_u32(0, 1).max(1), p_opt_u32(1, 50).clamp(1, 50));
            let total = member_index_count();
            let offset = (page - 1).checked_mul(limit);
            w_jopen_cap(65536);
            w_j32(c"total".as_ptr(), total); w_j32(c"page".as_ptr(), page); w_j32(c"limit".as_ptr(), limit);
            w_jk(c"members".as_ptr()); w_u8(b'[');
            let mut truncated = false;
            if let Some(off) = offset {
                if total > 0 && off < total {
                    let high = total - 1 - off;
                    let low = high.saturating_sub(limit - 1);
                    let mut first = true;
                    let mut cur_b = u32::MAX;
                    let mut cur_raw = EMPTY;
                    let u = unsafe { &mut *ptr::addr_of_mut!(MEM) };
                    let mut idx = high;
                    let mut bucket_mark = heap_mark();
                    loop {
                        let b = idx / MEMBER_BUCKET;
                        if b != cur_b {
                            heap_restore(bucket_mark);
                            cur_b = b;
                            k_num(b'U', b);
                            let mut ok_k = false;
                            cur_raw = k_get_sl(&mut ok_k);
                            bucket_mark = heap_mark();
                        } else {
                            heap_restore(bucket_mark);
                        }
                        if !first && unsafe { W_LEN } >= 48000 {
                            truncated = true;
                            break;
                        }
                        let slot = (idx % MEMBER_BUCKET) as usize * 47;
                        if slot + 47 <= sl_len(cur_raw) {
                            let addr = sl_sub(cur_raw, slot, slot + 47);
                            load_member_into(addr, u);
                            if !first { w_u8(b','); } first = false;
                            w_member_json(addr, u);
                        }
                        if idx == low { break; }
                        idx -= 1;
                    }
                }
            }
            w_u8(b']');
            w_jb(c"truncated".as_ptr(), truncated);
            w_jclose();
        }

        5 => {
            let q = p_t(0); if !ok() { return; }
            let cid = if is_hex_tag(q, 16, 64) {
                k_pref(b's', q);
                k_get_u32()
            } else {
                parse_u32_strict(q)
            };
            if cid == 0 || !load_ctx(cid) { write_s(c_sl(c"null".as_ptr())); return; }
            w_new(); w_ctx_json(false); write_w();
        }

        6 => {
            let (page, limit, inc_arch, omit_pl, before_id) = (
                p_opt_u32(0, 1).max(1),
                p_opt_u32(1, 25).clamp(1, 50),
                p_opt_u32(2, 0) != 0,
                p_opt_u32(3, 0) != 0,
                p_opt_u32(4, 0),
            );
            let total = m.ctx_count;
            let start = if before_id > 0 { 0 } else { (page - 1).saturating_mul(limit) };
            w_jopen_cap(65536);
            w_j32(c"total".as_ptr(), total); w_j32(c"page".as_ptr(), page); w_j32(c"limit".as_ptr(), limit);
            w_jk(c"contexts".as_ptr()); w_u8(b'[');
            let mut emitted: u32 = 0;
            let mut seen: u32 = 0;
            let mut scanned: u32 = 0;
            let mut truncated = false;
            let mut last_id: u32 = 0;
            let mut has_more = false;
            let mark = heap_mark();
            let mut cid = if before_id > 0 && before_id <= total { before_id - 1 } else if before_id > total { total } else { total };
            while cid > 0 {
                if scanned >= MAX_SCAN {
                    truncated = true;
                    has_more = true;
                    last_id = cid.saturating_add(1);
                    break;
                }
                scanned += 1;
                heap_restore(mark);
                if load_ctx(cid) {
                    let c = ctx_mut();
                    let arch = (c.flags & 2) != 0;
                    if inc_arch || !arch {
                        if seen >= start {
                            if emitted >= limit {
                                has_more = true;
                                break;
                            }
                            if emitted > 0 && unsafe { W_LEN } >= 24576 {
                                truncated = true;
                                has_more = true;
                                break;
                            }
                            if emitted > 0 { w_u8(b','); }
                            w_ctx_json(omit_pl);
                            last_id = cid;
                            emitted += 1;
                        }
                        seen += 1;
                    }
                }
                cid -= 1;
            }
            w_u8(b']');
            w_jb(c"truncated".as_ptr(), truncated);
            w_j32(c"next_cursor".as_ptr(), if has_more && last_id > 1 { last_id } else { 0 });
            w_jclose();
        }

        7 => {
            let hid = p_u32(0); if !ok() { return; }
            if hid == 0 || !load_handoff(hid) { write_s(c_sl(c"null".as_ptr())); return; }
            w_new(); w_handoff_json(ep); write_w();
        }

        8 => {
            let (st_filter, page, limit, before_id) = (
                p_opt_i64(0, -1),
                p_opt_u32(1, 1).max(1),
                p_opt_u32(2, 25).clamp(1, 50),
                p_opt_u32(3, 0),
            );
            let total = m.handoff_count;
            let start = if before_id > 0 { 0 } else { (page - 1).saturating_mul(limit) };
            w_jopen_cap(65536);
            w_j32(c"total".as_ptr(), total); w_j32(c"page".as_ptr(), page); w_j32(c"limit".as_ptr(), limit);
            w_ju(c"epoch".as_ptr(), ep);
            w_jk(c"handoffs".as_ptr()); w_u8(b'[');
            let mut emitted: u32 = 0;
            let mut seen: u32 = 0;
            let mut scanned: u32 = 0;
            let mut truncated = false;
            let mut last_id: u32 = 0;
            let mut has_more = false;
            let mark = heap_mark();
            let mut hid = if before_id > 0 && before_id <= total { before_id - 1 } else { total };
            while hid > 0 {
                if scanned >= MAX_SCAN {
                    truncated = true;
                    has_more = true;
                    last_id = hid.saturating_add(1);
                    break;
                }
                scanned += 1;
                heap_restore(mark);
                if load_handoff(hid) {
                    let h = hnd_mut();
                    let expired = h.status == 1 && h.lease_until <= ep;
                    let matches = if st_filter < 0 {
                        true
                    } else if st_filter == 0 {
                        h.status == 0 || expired
                    } else if st_filter == 1 {
                        h.status == 1 && !expired
                    } else {
                        (h.status as i64) == st_filter
                    };
                    if matches {
                        if seen >= start {
                            if emitted >= limit {
                                has_more = true;
                                break;
                            }
                            if emitted > 0 && unsafe { W_LEN } >= 24576 {
                                truncated = true;
                                has_more = true;
                                break;
                            }
                            if emitted > 0 { w_u8(b','); }
                            w_handoff_json(ep);
                            last_id = hid;
                            emitted += 1;
                        }
                        seen += 1;
                    }
                }
                hid -= 1;
            }
            w_u8(b']');
            w_jb(c"truncated".as_ptr(), truncated);
            w_j32(c"next_cursor".as_ptr(), if has_more && last_id > 1 { last_id } else { 0 });
            w_jclose();
        }

        9 => {
            let hid = p_u32(0); if !ok() { return; }
            let (offset, limit) = (p_opt_u32(1, 0), p_opt_u32(2, 50).clamp(1, 50));
            let total = if load_handoff(hid) { hnd_mut().notes } else { 0 };
            w_jopen();
            w_j32(c"hid".as_ptr(), hid); w_j32(c"total".as_ptr(), total);
            w_j32(c"offset".as_ptr(), offset); w_j32(c"limit".as_ptr(), limit);
            w_jk(c"notes".as_ptr()); w_u8(b'[');
            let mut next_off: u32 = 0;
            if total > 0 && offset < total {
                let width = handoff_note_width(hid);
                let first_seq = offset + 1;
                let last_seq = offset.saturating_add(limit).min(total);
                let mut first = true; let mut emitted: u32 = 0;
                let mut b = (first_seq - 1) / width;
                let b_end = (last_seq - 1) / width;
                'outer: while b <= b_end {
                    let cnt = load_notes_bucket(hid, b);
                    if cnt < 0 { break; }
                    for it in notes_slice(cnt as usize) {
                        if it.seq >= first_seq && it.seq <= last_seq {
                            if emitted > 0 && unsafe { W_LEN } >= 24576 {
                                next_off = offset.saturating_add(emitted);
                                break 'outer;
                            }
                            if !first { w_u8(b','); } first = false;
                            w_u8(b'{');
                            w_j32(c"seq".as_ptr(), it.seq); w_ju(c"created".as_ptr(), it.created);
                            w_js(c"author".as_ptr(), it.author); w_js(c"payload".as_ptr(), it.payload);
                            w_u8(b'}');
                            emitted += 1;
                        }
                    }
                    b += 1;
                }
                if next_off == 0 && offset.saturating_add(emitted) < total {
                    next_off = offset.saturating_add(emitted);
                }
            }
            w_u8(b']'); w_j32(c"next_offset".as_ptr(), next_off); w_jclose();
        }

        10 => {
            let bid = p_u32(0); if !ok() { return; }
            k_num(b'b', bid);
            if !r_kv() { write_s(c_sl(c"null".as_ptr())); return; }
            let (id, created, author, payload) = (r_u32(), r_u64(), r_bs(), r_bs());
            if !r_ok() { write_s(c_sl(c"null".as_ptr())); return; }
            w_jopen();
            w_j32(c"bid".as_ptr(), id); w_ju(c"created".as_ptr(), created);
            w_js(c"author".as_ptr(), author); w_js(c"payload".as_ptr(), payload);
            w_jclose();
        }

        11 => {
            if !sl_eq(caller_sl(), m.owner) || !m.initialized { return err(190); }
            let q = p_t(0); if !ok() { return; }
            let sid = if is_hex_tag(q, 16, 64) {
                k_pref(b'K', q);
                k_get_u32()
            } else {
                parse_u32_strict(q)
            };
            if sid == 0 || !load_secret(sid) { write_s(c_sl(c"null".as_ptr())); return; }
            w_new(); w_secret_json(true); write_w();
        }

        12 => {
            if !sl_eq(caller_sl(), m.owner) || !m.initialized { return err(190); }
            let (page, limit, inc_arch, kind_f, before_id) = (
                p_opt_u32(0, 1).max(1),
                p_opt_u32(1, 30).clamp(1, 50),
                p_opt_u32(2, 0) != 0,
                p_opt_i64(3, -1),
                p_opt_u32(4, 0),
            );
            let total = m.secret_count;
            let start = if before_id > 0 { 0 } else { (page - 1).saturating_mul(limit) };
            w_jopen_cap(65536);
            w_j32(c"total".as_ptr(), total); w_j32(c"page".as_ptr(), page); w_j32(c"limit".as_ptr(), limit);
            w_jk(c"secrets".as_ptr()); w_u8(b'[');
            let mut emitted: u32 = 0;
            let mut seen: u32 = 0;
            let mut scanned: u32 = 0;
            let mut truncated = false;
            let mut last_id: u32 = 0;
            let mut has_more = false;
            let mark = heap_mark();
            let mut sid = if before_id > 0 && before_id <= total { before_id - 1 } else { total };
            while sid > 0 {
                if scanned >= MAX_SCAN {
                    truncated = true;
                    has_more = true;
                    last_id = sid.saturating_add(1);
                    break;
                }
                scanned += 1;
                heap_restore(mark);
                if load_secret(sid) {
                    let s = sec_mut();
                    let arch = (s.flags & 1) != 0;
                    let kind_ok = kind_f < 0 || (s.kind as i64) == kind_f;
                    if kind_ok && (inc_arch || !arch) {
                        if seen >= start {
                            if emitted >= limit {
                                has_more = true;
                                break;
                            }
                            if emitted > 0 && unsafe { W_LEN } >= 24576 {
                                truncated = true;
                                has_more = true;
                                break;
                            }
                            if emitted > 0 { w_u8(b','); }
                            w_secret_json(false);
                            last_id = sid;
                            emitted += 1;
                        }
                        seen += 1;
                    }
                }
                sid -= 1;
            }
            w_u8(b']');
            w_jb(c"truncated".as_ptr(), truncated);
            w_j32(c"next_cursor".as_ptr(), if has_more && last_id > 1 { last_id } else { 0 });
            w_jclose();
        }

        _ => err(98),
    }
}
