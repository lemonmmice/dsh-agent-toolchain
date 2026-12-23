//! High-throughput deterministic CJK + code tokenizer and set-similarity kernels.
//!
//! Matches `plugins/dsh-memory/lib/tokenizer.mjs` and `ranker.mjs` 1-for-1:
//! - UTF-16 code-unit input cap (`200_000`) and output token cap (`200_000`)
//! - CJK runs (`U+3400..=U+4DBF`, `U+4E00..=U+9FFF`, `U+F900..=U+FAFF`) emit
//!   all unigrams followed by adjacent bigrams (index mode), or bigrams-only
//!   for runs of length >= 2 (query mode)
//! - Code/identifier runs (`[A-Za-z0-9_$]+(?:[./\:@#-]+[A-Za-z0-9_$]+)*`) emit
//!   lowercased full token plus `[._/\:@#-]+` and camelCase subwords
//! - Exact collision-free interned `u32` sorted-set + 128-bit bloom-filter
//!   pairwise Jaccard for O(N^2) memory consolidation, dedupe, and MMR.

use std::collections::HashMap;
use std::hash::{BuildHasherDefault, Hasher};

const MAX_INPUT_UTF16_UNITS: usize = 200_000;
const MAX_OUTPUT_TOKENS: usize = 200_000;

/// Fast non-cryptographic 64-bit FxHasher for internal string interning.
#[derive(Default)]
struct FxHasher64(u64);

impl Hasher for FxHasher64 {
    #[inline]
    fn finish(&self) -> u64 {
        self.0
    }
    #[inline]
    fn write(&mut self, bytes: &[u8]) {
        const K: u64 = 0x517c_c1b7_2722_0a95;
        let mut h = self.0;
        let mut i = 0;
        while i + 8 <= bytes.len() {
            let word = u64::from_le_bytes(bytes[i..i + 8].try_into().unwrap());
            h = (h.rotate_left(5) ^ word).wrapping_mul(K);
            i += 8;
        }
        if i + 4 <= bytes.len() {
            let word = u32::from_le_bytes(bytes[i..i + 4].try_into().unwrap()) as u64;
            h = (h.rotate_left(5) ^ word).wrapping_mul(K);
            i += 4;
        }
        while i < bytes.len() {
            h = (h.rotate_left(5) ^ (bytes[i] as u64)).wrapping_mul(K);
            i += 1;
        }
        self.0 = h;
    }
}

type FastMap<K, V> = HashMap<K, V, BuildHasherDefault<FxHasher64>>;

#[inline]
fn truncate_utf16(text: &str, max_units: usize) -> &str {
    // Every UTF-8 byte contributes at most 1 UTF-16 code unit.
    if text.len() <= max_units {
        return text;
    }
    let mut units = 0usize;
    for (idx, ch) in text.char_indices() {
        let next = units + ch.len_utf16();
        if next > max_units {
            return &text[..idx];
        }
        units = next;
    }
    text
}

#[inline]
fn is_cjk_range(ch: char) -> bool {
    matches!(
        ch as u32,
        0x3400..=0x4DBF | 0x4E00..=0x9FFF | 0xF900..=0xFAFF
    )
}

#[inline]
fn is_cjk_meaningful(ch: char) -> bool {
    let code = ch as u32;
    if (0x3400..=0x4DBF).contains(&code) || (0x4E00..=0x9FFF).contains(&code) {
        true
    } else {
        ch.is_alphanumeric()
    }
}

#[inline]
fn is_ascii_word(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_' || b == b'$'
}

#[inline]
fn is_ascii_sep(b: u8) -> bool {
    matches!(b, b'.' | b'/' | b'\\' | b':' | b'@' | b'#' | b'-')
}

#[inline]
fn is_split_delim(b: u8) -> bool {
    b == b'_' || is_ascii_sep(b)
}

#[inline]
fn has_ascii_alnum(bytes: &[u8]) -> bool {
    bytes.iter().any(|b| b.is_ascii_alphanumeric())
}

/// Core single-pass scanner invoking `emit` on each lowercased token in exact JS order.
fn scan_tokens<F>(raw_text: &str, query_mode: bool, mut emit: F)
where
    F: FnMut(&str) -> bool,
{
    let source = truncate_utf16(raw_text, MAX_INPUT_UTF16_UNITS);
    let bytes = source.as_bytes();
    let len = bytes.len();
    let mut pos = 0usize;
    let mut cjk_buf: Vec<char> = Vec::new();
    let mut lower_buf: Vec<u8> = Vec::with_capacity(64);

    while pos < len {
        let b0 = bytes[pos];
        if b0 < 0x80 {
            if is_ascii_word(b0) {
                let start = pos;
                pos += 1;
                while pos < len && is_ascii_word(bytes[pos]) {
                    pos += 1;
                }
                loop {
                    let mut sep_end = pos;
                    while sep_end < len && is_ascii_sep(bytes[sep_end]) {
                        sep_end += 1;
                    }
                    if sep_end > pos && sep_end < len && is_ascii_word(bytes[sep_end]) {
                        pos = sep_end + 1;
                        while pos < len && is_ascii_word(bytes[pos]) {
                            pos += 1;
                        }
                    } else {
                        break;
                    }
                }
                let piece = &bytes[start..pos];
                lower_buf.clear();
                lower_buf.extend(piece.iter().map(|b| b.to_ascii_lowercase()));
                let full_len = lower_buf.len();

                if has_ascii_alnum(piece) {
                    // SAFETY: piece is pure ASCII, so lowercased bytes are valid UTF-8.
                    let full_str = unsafe { std::str::from_utf8_unchecked(&lower_buf[..full_len]) };
                    if !emit(full_str) {
                        return;
                    }
                }

                // Split piece on [._/\:@#-]+ and camelCase boundaries:
                //   ([a-z0-9])([A-Z]) -> $1 $2
                //   ([A-Z]+)([A-Z][a-z]) -> $1 $2
                let mut p_idx = 0usize;
                while p_idx < piece.len() {
                    while p_idx < piece.len() && is_split_delim(piece[p_idx]) {
                        p_idx += 1;
                    }
                    let part_start = p_idx;
                    while p_idx < piece.len() && !is_split_delim(piece[p_idx]) {
                        p_idx += 1;
                    }
                    let part = &piece[part_start..p_idx];
                    if part.is_empty() {
                        continue;
                    }
                    let plen = part.len();
                    let mut sub_start = 0usize;
                    for i in 1..=plen {
                        let split_here = if i == plen {
                            true
                        } else {
                            let prev = part[i - 1];
                            let curr = part[i];
                            let pass1 = (prev.is_ascii_lowercase() || prev.is_ascii_digit())
                                && curr.is_ascii_uppercase();
                            let pass2 = prev.is_ascii_uppercase()
                                && curr.is_ascii_uppercase()
                                && i + 1 < plen
                                && part[i + 1].is_ascii_lowercase();
                            pass1 || pass2
                        };
                        if split_here {
                            let sub = &part[sub_start..i];
                            sub_start = i;
                            if !sub.is_empty() && sub.len() != full_len && has_ascii_alnum(sub) {
                                let sub_lower =
                                    &lower_buf[part_start + (i - sub.len())..part_start + i];
                                let sub_str =
                                    unsafe { std::str::from_utf8_unchecked(sub_lower) };
                                if !emit(sub_str) {
                                    return;
                                }
                            }
                        }
                    }
                }
            } else {
                pos += 1;
            }
            continue;
        }

        // Non-ASCII UTF-8 char
        let rest = &source[pos..];
        let mut iter = rest.char_indices();
        let Some((_, first_ch)) = iter.next() else {
            break;
        };
        if !is_cjk_range(first_ch) {
            pos += first_ch.len_utf8();
            continue;
        }

        cjk_buf.clear();
        cjk_buf.push(first_ch);
        let mut consumed = first_ch.len_utf8();
        for (rel_idx, ch) in iter {
            if is_cjk_range(ch) {
                cjk_buf.push(ch);
                consumed = rel_idx + ch.len_utf8();
            } else {
                break;
            }
        }
        pos += consumed;

        let mut tmp = [0u8; 8];
        if query_mode {
            if cjk_buf.len() == 1 {
                let c = cjk_buf[0];
                if is_cjk_meaningful(c) && !emit(c.encode_utf8(&mut tmp)) {
                    return;
                }
            } else {
                for i in 0..cjk_buf.len() - 1 {
                    let c0 = cjk_buf[i];
                    let c1 = cjk_buf[i + 1];
                    if is_cjk_meaningful(c0) || is_cjk_meaningful(c1) {
                        let l0 = c0.encode_utf8(&mut tmp[..4]).len();
                        let l1 = c1.encode_utf8(&mut tmp[l0..]).len();
                        let bi = unsafe { std::str::from_utf8_unchecked(&tmp[..l0 + l1]) };
                        if !emit(bi) {
                            return;
                        }
                    }
                }
            }
        } else {
            for &c in &cjk_buf {
                if is_cjk_meaningful(c) && !emit(c.encode_utf8(&mut tmp)) {
                    return;
                }
            }
            if cjk_buf.len() >= 2 {
                for i in 0..cjk_buf.len() - 1 {
                    let c0 = cjk_buf[i];
                    let c1 = cjk_buf[i + 1];
                    if is_cjk_meaningful(c0) || is_cjk_meaningful(c1) {
                        let l0 = c0.encode_utf8(&mut tmp[..4]).len();
                        let l1 = c1.encode_utf8(&mut tmp[l0..]).len();
                        let bi = unsafe { std::str::from_utf8_unchecked(&tmp[..l0 + l1]) };
                        if !emit(bi) {
                            return;
                        }
                    }
                }
            }
        }
    }
}

/// Space-joined index tokens matching `tokenizeForIndex(text)`.
pub fn tokenize_for_index(text: &str) -> String {
    if text.is_empty() {
        return String::new();
    }
    let mut out = String::with_capacity(text.len().saturating_mul(2).min(512 * 1024));
    let mut count = 0usize;
    scan_tokens(text, false, |tok| {
        if count >= MAX_OUTPUT_TOKENS {
            return false;
        }
        if count > 0 {
            out.push(' ');
        }
        out.push_str(tok);
        count += 1;
        true
    });
    out
}

/// Batch version of [`tokenize_for_index`] reducing N-API boundary crossings to 1 per file/batch.
pub fn tokenize_batch(texts: &[String]) -> Vec<String> {
    texts.iter().map(|t| tokenize_for_index(t)).collect()
}

/// Safe FTS5 MATCH query matching `buildFtsQuery(rawQuery, { mode, maxTerms })`.
pub fn build_fts_query(raw_query: &str, mode_and: bool, max_terms: usize) -> Option<String> {
    let cap = max_terms.clamp(1, 64);
    let mut seen: FastMap<String, ()> = FastMap::default();
    let mut terms: Vec<String> = Vec::with_capacity(cap);
    scan_tokens(raw_query, true, |tok| {
        if !seen.contains_key(tok) {
            seen.insert(tok.to_owned(), ());
            terms.push(tok.to_owned());
            if terms.len() >= cap {
                // Keep scanning? Wait: JS collects all unique query tokens first, then `.slice(0, cap)`.
                // Stopping at `cap` unique tokens produces the exact same first `cap` elements!
                return false;
            }
        }
        true
    });
    if terms.is_empty() {
        return None;
    }
    let sep = if mode_and { " AND " } else { " OR " };
    let mut out = String::with_capacity(terms.len() * 12);
    let mut emitted = 0usize;
    for term in terms {
        let clean: String = term
            .chars()
            .filter(|&c| {
                let u = c as u32;
                u > 0x1F && u != 0x7F && c != '"'
            })
            .collect();
        if clean.is_empty() || !clean.chars().any(|c| c.is_alphanumeric()) {
            continue;
        }
        if emitted > 0 {
            out.push_str(sep);
        }
        out.push('"');
        out.push_str(&clean);
        out.push('"');
        emitted += 1;
    }
    if emitted == 0 { None } else { Some(out) }
}

/// Returns sorted, deduplicated 53-bit double-precision token hashes for fast JS `tokenSet` compatibility.
pub fn token_hashes_f64(text: &str) -> Vec<f64> {
    const MASK_53: u64 = (1u64 << 53) - 1;
    let mut hashes: Vec<u64> = Vec::new();
    let mut count = 0usize;
    scan_tokens(text, false, |tok| {
        if count >= MAX_OUTPUT_TOKENS {
            return false;
        }
        count += 1;
        // SplitMix64 finalizer over FNV-1a/FxHash64 for uniform 53-bit distribution
        let mut h = 0xcbf2_9ce4_8422_2325u64;
        for &b in tok.as_bytes() {
            h ^= b as u64;
            h = h.wrapping_mul(0x0100_0000_01b3);
        }
        h ^= h >> 30;
        h = h.wrapping_mul(0xbf58_476d_1ce4_e5b9);
        h ^= h >> 27;
        h = h.wrapping_mul(0x94d0_49bb_1331_11eb);
        h ^= h >> 31;
        hashes.push(h & MASK_53);
        true
    });
    hashes.sort_unstable();
    hashes.dedup();
    hashes.into_iter().map(|h| h as f64).collect()
}

struct InternedSet {
    ids: Vec<u32>,
    bloom: u128,
}

struct Interner {
    map: FastMap<String, u32>,
}

impl Interner {
    fn with_capacity(cap: usize) -> Self {
        let mut map = FastMap::default();
        map.reserve(cap);
        Self { map }
    }

    fn encode(&mut self, text: &str) -> InternedSet {
        let mut ids: Vec<u32> = Vec::new();
        let mut count = 0usize;
        scan_tokens(text, false, |tok| {
            if count >= MAX_OUTPUT_TOKENS {
                return false;
            }
            count += 1;
            let id = if let Some(&existing) = self.map.get(tok) {
                existing
            } else {
                let next = self.map.len() as u32;
                self.map.insert(tok.to_owned(), next);
                next
            };
            ids.push(id);
            true
        });
        ids.sort_unstable();
        ids.dedup();
        let mut bloom = 0u128;
        for &id in &ids {
            bloom |= 1u128 << (id & 127);
        }
        InternedSet { ids, bloom }
    }
}

#[inline]
fn jaccard_interned(a: &InternedSet, b: &InternedSet) -> f64 {
    let la = a.ids.len();
    let lb = b.ids.len();
    if la == 0 || lb == 0 {
        return 0.0;
    }
    if (a.bloom & b.bloom) == 0 {
        return 0.0;
    }
    let (mut i, mut j, mut inter) = (0usize, 0usize, 0usize);
    let sa = &a.ids;
    let sb = &b.ids;
    while i < la && j < lb {
        let va = unsafe { *sa.get_unchecked(i) };
        let vb = unsafe { *sb.get_unchecked(j) };
        if va == vb {
            inter += 1;
            i += 1;
            j += 1;
        } else if va < vb {
            i += 1;
        } else {
            j += 1;
        }
    }
    let union = la + lb - inter;
    if union > 0 {
        (inter as f64) / (union as f64)
    } else {
        0.0
    }
}

#[inline]
fn jaccard_interned_threshold(a: &InternedSet, b: &InternedSet, threshold: f64) -> Option<f64> {
    let la = a.ids.len();
    let lb = b.ids.len();
    if la == 0 || lb == 0 {
        return if threshold <= 0.0 { Some(0.0) } else { None };
    }
    let min_len = la.min(lb);
    let max_len = la.max(lb);
    if (min_len as f64) + 1e-12 < threshold * (max_len as f64) {
        return None;
    }
    let shared_bits = (a.bloom & b.bloom).count_ones() as usize;
    if shared_bits == 0 {
        return if threshold <= 0.0 { Some(0.0) } else { None };
    }
    // Note: multiple token IDs can alias onto one bloom bit, so shared_bits is
    // NOT an upper bound on `inter` unless `la <= 128 && lb <= 128`? Even then two IDs
    // congruent mod 128 share a bit! So only `shared_bits == 0` is an exact zero check.
    let sim = jaccard_interned(a, b);
    if sim >= threshold { Some(sim) } else { None }
}

pub struct DuplicatePair {
    pub winner_index: u32,
    pub loser_index: u32,
    pub similarity: f64,
}

/// Exact collision-free O(N^2) consolidation duplicate finder matching `consolidateMemories`.
pub fn consolidate_duplicates(
    texts: &[String],
    classes: &[String],
    preclaimed: &[bool],
    threshold: f64,
) -> Vec<DuplicatePair> {
    let n = texts.len();
    if n <= 1 || classes.len() != n || preclaimed.len() != n {
        return Vec::new();
    }
    let mut interner = Interner::with_capacity(n * 16);
    let sets: Vec<InternedSet> = texts.iter().map(|t| interner.encode(t)).collect();
    let mut assigned = preclaimed.to_vec();
    let mut out = Vec::new();

    for i in 0..n {
        if assigned[i] {
            continue;
        }
        let class_i = &classes[i];
        let set_i = &sets[i];
        for j in (i + 1)..n {
            if assigned[j] || &classes[j] != class_i {
                continue;
            }
            if let Some(sim) = jaccard_interned_threshold(set_i, &sets[j], threshold) {
                assigned[j] = true;
                out.push(DuplicatePair {
                    winner_index: i as u32,
                    loser_index: j as u32,
                    similarity: sim,
                });
            }
        }
    }
    out
}

/// Batch 1-vs-N exact lexical Jaccard similarities (`detectMemoryConflicts` & `findDedupeTarget`).
pub fn lexical_similarities(query: &str, candidates: &[String]) -> Vec<f64> {
    if candidates.is_empty() {
        return Vec::new();
    }
    let mut interner = Interner::with_capacity((candidates.len() + 1) * 16);
    let q_set = interner.encode(query);
    if q_set.ids.is_empty() {
        return vec![0.0; candidates.len()];
    }
    candidates
        .iter()
        .map(|cand| {
            let c_set = interner.encode(cand);
            jaccard_interned(&q_set, &c_set)
        })
        .collect()
}
