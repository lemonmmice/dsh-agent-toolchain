//! Zero-regex SIMD (`memchr::memmem`) parser for Windows `tracerpt` CLR & JIT XML dumps.

use memchr::memmem;
use std::fs::File;
use std::io::{self, BufRead, BufReader};
use std::path::Path;

const CLR_RUNTIME_GUID: &[u8] = b"e13c0d23-ccbc-4e12-931b-d9cc2eee27e4";

#[derive(Clone, Debug)]
pub struct ClrEventRow {
    pub time_ms: f64,
    pub raw_time: String,
    pub kind: String,
    pub task: String,
    pub opcode: String,
    pub process_id: Option<f64>,
    pub clr_instance_id: Option<f64>,
    pub block: String,
}

#[derive(Clone, Debug)]
pub struct ClrStreamOutput {
    pub events: Vec<ClrEventRow>,
    pub original_parsed_events: u32,
    pub available_process_ids: Vec<f64>,
}

#[derive(Clone, Debug)]
pub struct JitMethodRow {
    pub pid: String,
    pub start_hex: String,
    pub end_hex: String,
    pub name: String,
}

#[inline]
fn is_ident_byte(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_'
}

#[inline]
fn is_event_tag_at(hay: &[u8], pos: usize) -> bool {
    // Matches `<Event\b`
    if pos + 6 > hay.len() || &hay[pos..pos + 6] != b"<Event" {
        return false;
    }
    pos + 6 == hay.len() || !is_ident_byte(hay[pos + 6])
}

fn find_next_event_tag(finder: &memmem::Finder<'_>, hay: &[u8], mut from: usize) -> Option<usize> {
    while from < hay.len() {
        let rel = finder.find(&hay[from..])?;
        let idx = from + rel;
        if is_event_tag_at(hay, idx) {
            return Some(idx);
        }
        from = idx + 6;
    }
    None
}

fn days_from_civil(y: i32, m: u32, d: u32) -> i64 {
    let y = i64::from(y) - if m <= 2 { 1 } else { 0 };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = (y - era * 400) as u64;
    let mp = if m > 2 { m - 3 } else { m + 9 } as u64;
    let doy = (153 * mp + 2) / 5 + u64::from(d) - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + (doe as i64) - 719_468
}

fn is_leap(y: i32) -> bool {
    (y % 4 == 0 && y % 100 != 0) || (y % 400 == 0)
}

fn max_day(y: i32, m: u32) -> u32 {
    match m {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 => if is_leap(y) { 29 } else { 28 },
        _ => 0,
    }
}

fn parse_2d(b: &[u8]) -> Option<u32> {
    if b.len() != 2 || !b[0].is_ascii_digit() || !b[1].is_ascii_digit() {
        return None;
    }
    Some(u32::from(b[0] - b'0') * 10 + u32::from(b[1] - b'0'))
}

fn parse_4d(b: &[u8]) -> Option<i32> {
    if b.len() != 4 || !b.iter().all(|c| c.is_ascii_digit()) {
        return None;
    }
    Some(
        i32::from(b[0] - b'0') * 1000
            + i32::from(b[1] - b'0') * 100
            + i32::from(b[2] - b'0') * 10
            + i32::from(b[3] - b'0'),
    )
}

/// Fast path for ISO-8601 `YYYY-MM-DDTHH:MM:SS[.fffffffff][Z|+HH:MM|-HH:MM]`.
/// Returns `f64::NAN` on non-ISO shapes so JS fallback can run `Date.parse` if needed.
pub fn parse_system_time_fast(raw: &str) -> f64 {
    let s = raw.trim().as_bytes();
    if s.len() < 19 || s[4] != b'-' || s[7] != b'-' || (s[10] != b'T' && s[10] != b' ') || s[13] != b':' || s[16] != b':' {
        return f64::NAN;
    }
    let Some(year) = parse_4d(&s[0..4]) else { return f64::NAN };
    let Some(month) = parse_2d(&s[5..7]) else { return f64::NAN };
    let Some(day) = parse_2d(&s[8..10]) else { return f64::NAN };
    if month == 0 || month > 12 || day == 0 || day > max_day(year, month) {
        return f64::NAN;
    }
    let Some(hour) = parse_2d(&s[11..13]) else { return f64::NAN };
    let Some(min) = parse_2d(&s[14..16]) else { return f64::NAN };
    let Some(sec) = parse_2d(&s[17..19]) else { return f64::NAN };
    if hour > 23 || min > 59 || sec > 59 {
        return f64::NAN;
    }

    let mut rest = &s[19..];
    let mut ms_int: i64 = 0;
    let mut sub_ms: f64 = 0.0;

    if !rest.is_empty() && rest[0] == b'.' {
        rest = &rest[1..];
        let mut digits_end = 0usize;
        while digits_end < rest.len() && rest[digits_end].is_ascii_digit() {
            digits_end += 1;
        }
        let frac = &rest[..digits_end];
        rest = &rest[digits_end..];
        let d0 = frac.first().map_or(0, |b| i64::from(b - b'0'));
        let d1 = frac.get(1).map_or(0, |b| i64::from(b - b'0'));
        let d2 = frac.get(2).map_or(0, |b| i64::from(b - b'0'));
        ms_int = d0 * 100 + d1 * 10 + d2;
        if frac.len() > 3 {
            if let Ok(sub_str) = std::str::from_utf8(&frac[3..]) {
                let mut buf = String::with_capacity(2 + sub_str.len());
                buf.push_str("0.");
                buf.push_str(sub_str);
                sub_ms = buf.parse::<f64>().unwrap_or(0.0);
            }
        }
    }

    let tz_offset_ms: i64 = if rest.is_empty() || rest == b"Z" || rest == b"z" {
        0
    } else if (rest[0] == b'+' || rest[0] == b'-') && rest.len() == 6 && rest[3] == b':' {
        let sign = if rest[0] == b'+' { 1i64 } else { -1i64 };
        let Some(th) = parse_2d(&rest[1..3]) else { return f64::NAN };
        let Some(tm) = parse_2d(&rest[4..6]) else { return f64::NAN };
        if th > 23 || tm > 59 {
            return f64::NAN;
        }
        sign * (i64::from(th) * 3_600_000 + i64::from(tm) * 60_000)
    } else {
        return f64::NAN;
    };

    let days = days_from_civil(year, month, day);
    let base_ms = days * 86_400_000
        + i64::from(hour) * 3_600_000
        + i64::from(min) * 60_000
        + i64::from(sec) * 1_000
        + ms_int
        - tz_offset_ms;
    (base_ms as f64) + sub_ms
}

fn hex_or_num(raw: &str) -> Option<f64> {
    let s = raw.trim();
    if s.is_empty() {
        return None;
    }
    if let Some(hex) = s.strip_prefix("0x").or_else(|| s.strip_prefix("0X")) {
        u128::from_str_radix(hex, 16).ok().map(|v| v as f64)
    } else {
        s.parse::<f64>().ok().filter(|n| n.is_finite())
    }
}

fn extract_attr<'a>(hay: &'a [u8], key_eq: &[u8]) -> Option<&'a str> {
    let pos = memmem::find(hay, key_eq)?;
    let rest = &hay[pos + key_eq.len()..];
    let quote = *rest.first()?;
    if quote != b'"' && quote != b'\'' {
        return None;
    }
    let val_bytes = &rest[1..];
    let end = memchr::memchr(quote, val_bytes)?;
    std::str::from_utf8(&val_bytes[..end]).ok()
}

fn extract_tag_inner<'a>(hay: &'a [u8], open_prefix: &[u8], close_tag: &[u8]) -> Option<&'a str> {
    let start = memmem::find(hay, open_prefix)?;
    let after_prefix = &hay[start + open_prefix.len()..];
    // Tag may be `<Task>` or `<Task attr="...">`
    let first = *after_prefix.first()?;
    if first != b'>' && !first.is_ascii_whitespace() {
        return None;
    }
    let gt = memchr::memchr(b'>', after_prefix)?;
    let content = &after_prefix[gt + 1..];
    let end = memmem::find(content, close_tag)?;
    std::str::from_utf8(&content[..end]).ok().map(str::trim)
}

fn extract_data_field<'a>(block: &'a [u8], field_double: &[u8], field_single: &[u8], direct_open: &[u8], direct_close: &[u8]) -> Option<&'a str> {
    for pat in [field_double, field_single] {
        if let Some(pos) = memmem::find(block, pat) {
            let after = &block[pos + pat.len()..];
            let gt = memchr::memchr(b'>', after)?;
            // Ensure only whitespace before '>'
            if after[..gt].iter().all(|b| b.is_ascii_whitespace()) {
                let inner = &after[gt + 1..];
                let lt = memchr::memchr(b'<', inner)?;
                if inner[lt..].starts_with(b"</Data>") {
                    return std::str::from_utf8(&inner[..lt]).ok().map(str::trim);
                }
            }
        }
    }
    if let Some(pos) = memmem::find(block, direct_open) {
        let inner = &block[pos + direct_open.len()..];
        let lt = memchr::memchr(b'<', inner)?;
        if inner[lt..].starts_with(direct_close) {
            return std::str::from_utf8(&inner[..lt]).ok().map(str::trim);
        }
    }
    None
}

fn parse_one_clr_block(block_str: &str, guid_finder: &memmem::Finder<'_>) -> Option<ClrEventRow> {
    let b = block_str.as_bytes();
    guid_finder.find(b)?;

    let raw_time = extract_attr(b, b"SystemTime=").unwrap_or("");
    let time_ms = parse_system_time_fast(raw_time);

    let (task, opcode) = if let Some(ri_start) = memmem::find(b, b"<RenderingInfo") {
        let ri_tail = &b[ri_start..];
        let ri_slice = if let Some(ri_end) = memmem::find(ri_tail, b"</RenderingInfo>") {
            &ri_tail[..ri_end + 16]
        } else {
            &b[..0]
        };
        let t = extract_tag_inner(ri_slice, b"<Task", b"</Task>")
            .filter(|s| !s.is_empty())
            .unwrap_or("Unknown");
        let o = extract_tag_inner(ri_slice, b"<Opcode", b"</Opcode>")
            .filter(|s| !s.is_empty())
            .unwrap_or("Unknown");
        (t.to_owned(), o.to_owned())
    } else {
        ("Unknown".to_owned(), "Unknown".to_owned())
    };

    let process_id = if let Some(ex_start) = memmem::find(b, b"<Execution") {
        let after = &b[ex_start + 10..];
        if after.first().is_some_and(|&c| !is_ident_byte(c)) {
            if let Some(gt) = memchr::memchr(b'>', after) {
                let attrs = &after[..gt];
                extract_attr(attrs, b"ProcessID=").and_then(hex_or_num)
            } else {
                None
            }
        } else {
            None
        }
    } else {
        None
    };

    let clr_instance_id = extract_data_field(
        b,
        b"<Data Name=\"ClrInstanceID\"",
        b"<Data Name='ClrInstanceID'",
        b"<ClrInstanceID>",
        b"</ClrInstanceID>",
    )
    .and_then(hex_or_num);

    let kind = format!("{task}/{opcode}");
    Some(ClrEventRow {
        time_ms,
        raw_time: if time_ms.is_nan() && !raw_time.is_empty() {
            raw_time.to_owned()
        } else {
            String::new()
        },
        kind,
        task,
        opcode,
        process_id,
        clr_instance_id,
        block: block_str.to_owned(),
    })
}

/// Fast batch CLR `<Event>` parser matching `parseClrEvents(xmlText)`.
pub fn parse_clr_events_text(xml_text: &str) -> Vec<ClrEventRow> {
    let bytes = xml_text.as_bytes();
    let event_finder = memmem::Finder::new(b"<Event");
    let guid_finder = memmem::Finder::new(CLR_RUNTIME_GUID);

    let Some(mut cur) = find_next_event_tag(&event_finder, bytes, 0) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    loop {
        let next = find_next_event_tag(&event_finder, bytes, cur + 6);
        let end = next.unwrap_or(bytes.len());
        let block_str = &xml_text[cur..end];
        if let Some(row) = parse_one_clr_block(block_str, &guid_finder) {
            out.push(row);
        }
        match next {
            Some(n) => cur = n,
            None => break,
        }
    }
    out
}

/// Streaming file CLR `<Event>` reader matching `readClrEvents(xmlPath, options)` in `clr-stream.mjs`.
pub fn read_clr_events_file(
    xml_path: &Path,
    pid_filter: Option<f64>,
    max_bytes: Option<f64>,
    max_event_bytes: usize,
    max_events: usize,
    max_retained_bytes: usize,
) -> io::Result<ClrStreamOutput> {
    let file = File::open(xml_path)?;
    let mut reader = BufReader::with_capacity(256 * 1024, file);
    let event_finder = memmem::Finder::new(b"<Event");
    let close_finder = memmem::Finder::new(b"</Event>");

    let mut events = Vec::new();
    let mut pids: Vec<f64> = Vec::new();
    let mut original_parsed_events: u32 = 0;
    let mut total_bytes: u64 = 0;
    let mut retained_bytes: usize = 0;
    let mut pending: Vec<u8> = Vec::with_capacity(128 * 1024);
    let max_bytes_u64 = max_bytes.filter(|b| b.is_finite() && *b >= 0.0).map(|b| b as u64);

    loop {
        let buf = reader.fill_buf()?;
        if buf.is_empty() {
            break;
        }
        let n = buf.len();
        total_bytes += n as u64;
        if let Some(limit) = max_bytes_u64
            && total_bytes > limit
        {
            return Err(io::Error::other("XML 实际大小超过读取上限"));
        }
        pending.extend_from_slice(buf);
        reader.consume(n);

        let mut cursor = 0usize;
        loop {
            let slice = &pending[cursor..];
            let Some(rel_start) = find_next_event_tag(&event_finder, slice, 0) else {
                // Keep last 16 bytes so a split `<Event` across chunk boundary is never missed
                let keep_from = pending.len().saturating_sub(16).max(cursor);
                pending.drain(..keep_from);
                break;
            };
            cursor += rel_start;
            let after_start = &pending[cursor..];
            let Some(rel_end) = close_finder.find(after_start) else {
                if after_start.len() > max_event_bytes {
                    return Err(io::Error::other("单条 XML 事件超过读取上限"));
                }
                if cursor > 0 {
                    pending.drain(..cursor);
                }
                break;
            };
            let block_len = rel_end + 8;
            if block_len > max_event_bytes {
                return Err(io::Error::other("单条 XML 事件超过读取上限"));
            }
            let block_bytes = &pending[cursor..cursor + block_len];
            let block_cow = String::from_utf8_lossy(block_bytes);
            // Parse any `<Event\b` sub-blocks inside `[cursor .. cursor+block_len]`
            for row in parse_clr_events_text(&block_cow) {
                original_parsed_events = original_parsed_events.saturating_add(1);
                if let Some(p) = row.process_id
                    && !pids.iter().any(|&x| (x - p).abs() == 0.0)
                {
                    pids.push(p);
                }
                if let Some(wanted) = pid_filter
                    && row.process_id != Some(wanted)
                {
                    continue;
                }
                if events.len() >= max_events {
                    return Err(io::Error::other("CLR 事件数超过分析上限"));
                }
                retained_bytes += row.block.len();
                if retained_bytes > max_retained_bytes {
                    return Err(io::Error::other(
                        "CLR 事件内存预算超过上限，请指定 PID 或缩短采集",
                    ));
                }
                events.push(row);
            }
            cursor += block_len;
        }
    }

    if find_next_event_tag(&event_finder, &pending, 0).is_some() {
        return Err(io::Error::other("XML 事件不完整"));
    }

    pids.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
    Ok(ClrStreamOutput {
        events,
        original_parsed_events,
        available_process_ids: pids,
    })
}

fn unescape_xml(s: &str) -> String {
    if !s.as_bytes().contains(&b'&') {
        return s.to_owned();
    }
    s.replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&#39;", "'")
        .replace("&amp;", "&")
}

fn extract_hex_tag<'a>(b: &'a [u8], open: &[u8], close: &[u8]) -> Option<&'a str> {
    let start = memmem::find(b, open)?;
    let rest = &b[start + open.len()..];
    let end = memchr::memchr(b'<', rest)?;
    if end == 0 || !rest[end..].starts_with(close) {
        return None;
    }
    let hex = &rest[..end];
    if !hex.iter().all(|c| c.is_ascii_hexdigit()) {
        return None;
    }
    std::str::from_utf8(hex).ok()
}

fn extract_simple_tag<'a>(b: &'a [u8], open: &[u8], close: &[u8]) -> Option<&'a str> {
    let start = memmem::find(b, open)?;
    let rest = &b[start + open.len()..];
    let end = memchr::memchr(b'<', rest)?;
    if !rest[end..].starts_with(close) {
        return None;
    }
    std::str::from_utf8(&rest[..end]).ok().map(str::trim)
}

fn extract_pid_digits<'a>(b: &'a [u8]) -> Option<&'a str> {
    let pos = memmem::find(b, b"ProcessID=\"")?;
    let rest = &b[pos + 11..];
    let end = memchr::memchr(b'"', rest)?;
    if end == 0 || !rest[..end].iter().all(|c| c.is_ascii_digit()) {
        return None;
    }
    std::str::from_utf8(&rest[..end]).ok()
}

fn parse_method_from_bytes(b: &[u8]) -> Option<(String, String, String)> {
    let start_hex = extract_hex_tag(b, b"<MethodStartAddress>0x", b"</MethodStartAddress>")?;
    let size_hex = extract_hex_tag(b, b"<MethodSize>0x", b"</MethodSize>")?;
    let size_val = u128::from_str_radix(size_hex, 16).ok()?;
    if size_val == 0 {
        return None;
    }
    let start_val = u128::from_str_radix(start_hex, 16).ok()?;
    let end_val = start_val.checked_add(size_val)?;

    let nsv = extract_simple_tag(b, b"<MethodNamespace>", b"</MethodNamespace>").unwrap_or("");
    let nmv = extract_simple_tag(b, b"<MethodName>", b"</MethodName>").unwrap_or("");
    let nm_part = if nmv.is_empty() { "?" } else { nmv };
    let raw_name = if !nsv.is_empty() && nsv != "dynamicClass" {
        let mut s = String::with_capacity(nsv.len() + 1 + nm_part.len());
        s.push_str(nsv);
        s.push('.');
        s.push_str(nm_part);
        s
    } else {
        nm_part.to_owned()
    };
    Some((
        format!("{start_val:x}"),
        format!("{end_val:x}"),
        unescape_xml(&raw_name),
    ))
}

/// Fast batch JIT method rundown parser matching `parseJitMethodsText(xmlText)`.
pub fn parse_jit_methods_text(xml_text: &str) -> Vec<JitMethodRow> {
    let bytes = xml_text.as_bytes();
    let event_finder = memmem::Finder::new(b"<Event");
    let msa_finder = memmem::Finder::new(b"MethodStartAddress");

    let Some(mut cur) = find_next_event_tag(&event_finder, bytes, 0) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    loop {
        let next = find_next_event_tag(&event_finder, bytes, cur + 6);
        let end = next.unwrap_or(bytes.len());
        let b = &bytes[cur..end];
        if msa_finder.find(b).is_some()
            && let Some(pid) = extract_pid_digits(b)
            && let Some((start_hex, end_hex, name)) = parse_method_from_bytes(b)
        {
            out.push(JitMethodRow {
                pid: pid.to_owned(),
                start_hex,
                end_hex,
                name,
            });
        }
        match next {
            Some(n) => cur = n,
            None => break,
        }
    }
    out
}

/// Streaming line-by-line JIT rundown parser matching `buildJitMapStreaming(xmlPath)`.
pub fn read_jit_methods_file(xml_path: &Path) -> io::Result<Vec<JitMethodRow>> {
    let file = File::open(xml_path)?;
    let mut reader = BufReader::with_capacity(256 * 1024, file);
    let msa_finder = memmem::Finder::new(b"<MethodStartAddress>");
    let pid_finder = memmem::Finder::new(b"ProcessID=\"");

    let mut cur_pid: Option<String> = None;
    let mut line_buf: Vec<u8> = Vec::with_capacity(4096);
    let mut out = Vec::new();

    loop {
        line_buf.clear();
        let n = reader.read_until(b'\n', &mut line_buf)?;
        if n == 0 {
            break;
        }
        if pid_finder.find(&line_buf).is_some()
            && let Some(pid) = extract_pid_digits(&line_buf)
        {
            cur_pid = Some(pid.to_owned());
        }
        if let Some(ref pid) = cur_pid
            && msa_finder.find(&line_buf).is_some()
            && let Some((start_hex, end_hex, name)) = parse_method_from_bytes(&line_buf)
        {
            out.push(JitMethodRow {
                pid: pid.clone(),
                start_hex,
                end_hex,
                name,
            });
        }
    }
    Ok(out)
}
