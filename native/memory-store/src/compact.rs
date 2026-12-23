//! Compact SoA vector store (`.dshvec` v1).
//!
//! The store keeps vectors in a structure-of-arrays layout so a scan walks one
//! contiguous buffer per mode:
//! - `quantized == false`: pre-normalized `f32` rows (`dense_f32`).
//! - `quantized == true`: per-row `int8` SQ8 codes (`dense_i8`) plus one `f32`
//!   scale per row (`scales`).
//!
//! Mutations are in-memory until [`CompactStore::flush`]. Flush compacts
//! tombstones and atomically publishes the binary file under an advisory lock.
//! The on-disk header is fixed at 32 bytes and a standard IEEE CRC32 covers the
//! payload; see [`crc32`] for the pure-Rust implementation.

use fs2::FileExt;
use std::{
    cmp::Ordering,
    collections::{BTreeMap, BinaryHeap, HashMap, HashSet},
    fs::{self, File, OpenOptions},
    io::{self, Write},
    path::{Path, PathBuf},
    thread,
    time::{Duration, Instant, SystemTime},
};

/// File magic for the compact vector format.
pub const MAGIC: &[u8; 4] = b"DSHV";
/// Current compact format version.
pub const VERSION: u32 = 1;
/// Fixed header size in bytes.
pub const HEADER_LEN: usize = 32;
/// Header flag bit: rows are SQ8 quantized instead of pre-normalized `f32`.
pub const FLAG_QUANTIZED: u32 = 1;

/// Result of a successful [`CompactStore::flush`].
#[derive(Debug)]
pub struct Written {
    /// Total number of bytes written (header + payload).
    pub bytes: u64,
    /// Path of the previous file backup, if a previous file existed.
    pub bak: Option<PathBuf>,
    /// Temporary file that was renamed into place.
    pub tmp: PathBuf,
}

/// One ranked search result.
#[derive(Clone, Debug)]
pub struct CompactHit {
    pub id: String,
    /// Original cosine similarity between the query and this vector.
    pub score: f64,
}

/// Runtime statistics for a compact store.
#[derive(Clone, Copy, Debug)]
pub struct CompactStats {
    pub count: usize,
    pub dim: usize,
    pub quantized: bool,
    pub tombstones: usize,
    /// Approximate heap footprint, excluding allocator bookkeeping.
    pub memory_bytes: usize,
    /// Current on-disk file size (0 when the file does not exist).
    pub disk_bytes: u64,
    /// Wall-clock duration of the most recent `load` call, in milliseconds.
    pub load_ms: f64,
}

#[derive(Clone, PartialEq, Eq)]
struct Stamp {
    len: u64,
    modified: SystemTime,
    created: Option<SystemTime>,
}

fn stamp(path: &Path) -> io::Result<Option<Stamp>> {
    match fs::metadata(path) {
        Ok(m) if m.is_file() => Ok(Some(Stamp {
            len: m.len(),
            modified: m.modified()?,
            created: m.created().ok(),
        })),
        Ok(_) => Err(io::Error::other("dshvec index is not a regular file")),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e),
    }
}

fn suffixed(path: &Path, suffix: &str) -> PathBuf {
    let mut name = path.as_os_str().to_owned();
    name.push(suffix);
    PathBuf::from(name)
}

fn changed() -> io::Error {
    io::Error::other(
        "MEMORY_STORE_CHANGED: index changed externally; pending changes were not published",
    )
}

fn invalid(message: impl Into<String>) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidInput, message.into())
}

fn corrupt(message: impl Into<String>) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, message.into())
}

const CRC32_TABLE: [u32; 256] = crc32_table();

/// Build the standard reflected IEEE CRC32 lookup table at compile time.
const fn crc32_table() -> [u32; 256] {
    let mut table = [0u32; 256];
    let mut i = 0;
    while i < 256 {
        let mut value = i as u32;
        let mut bit = 0;
        while bit < 8 {
            value = if value & 1 != 0 {
                0xEDB8_8320 ^ (value >> 1)
            } else {
                value >> 1
            };
            bit += 1;
        }
        table[i] = value;
        i += 1;
    }
    table
}

/// Standard IEEE CRC32 (reflected polynomial `0xEDB88320`).
///
/// Pure Rust on purpose: the native crate has no external hashing dependency,
/// so `cargo build --locked` remains offline-friendly.
pub fn crc32(bytes: &[u8]) -> u32 {
    let mut crc = 0xFFFF_FFFFu32;
    for &byte in bytes {
        let index = ((crc ^ u32::from(byte)) & 0xFF) as usize;
        crc = (crc >> 8) ^ CRC32_TABLE[index];
    }
    !crc
}

/// Dot product with eight independent accumulators.
///
/// The independent chains remove the loop-carried dependency and let LLVM
/// auto-vectorize this into AVX2/SSE instructions in release builds.
pub fn dot_f32_unrolled(a: &[f32], b: &[f32]) -> f32 {
    let n = a.len().min(b.len());
    let (mut acc0, mut acc1, mut acc2, mut acc3) = (0.0f32, 0.0f32, 0.0f32, 0.0f32);
    let (mut acc4, mut acc5, mut acc6, mut acc7) = (0.0f32, 0.0f32, 0.0f32, 0.0f32);
    let mut i = 0;
    while i + 8 <= n {
        acc0 += a[i] * b[i];
        acc1 += a[i + 1] * b[i + 1];
        acc2 += a[i + 2] * b[i + 2];
        acc3 += a[i + 3] * b[i + 3];
        acc4 += a[i + 4] * b[i + 4];
        acc5 += a[i + 5] * b[i + 5];
        acc6 += a[i + 6] * b[i + 6];
        acc7 += a[i + 7] * b[i + 7];
        i += 8;
    }
    let mut tail = 0.0f32;
    while i < n {
        tail += a[i] * b[i];
        i += 1;
    }
    ((acc0 + acc1) + (acc2 + acc3)) + ((acc4 + acc5) + (acc6 + acc7)) + tail
}

/// Symmetric dot product between two SQ8-quantized rows using 8 independent `i32`
/// accumulators so LLVM auto-vectorizes into SIMD integer multiply-accumulate.
pub fn dot_i8_unrolled(a: &[i8], b: &[i8]) -> i32 {
    let n = a.len().min(b.len());
    let (mut acc0, mut acc1, mut acc2, mut acc3) = (0i32, 0i32, 0i32, 0i32);
    let (mut acc4, mut acc5, mut acc6, mut acc7) = (0i32, 0i32, 0i32, 0i32);
    let mut i = 0;
    while i + 8 <= n {
        acc0 += i32::from(a[i]) * i32::from(b[i]);
        acc1 += i32::from(a[i + 1]) * i32::from(b[i + 1]);
        acc2 += i32::from(a[i + 2]) * i32::from(b[i + 2]);
        acc3 += i32::from(a[i + 3]) * i32::from(b[i + 3]);
        acc4 += i32::from(a[i + 4]) * i32::from(b[i + 4]);
        acc5 += i32::from(a[i + 5]) * i32::from(b[i + 5]);
        acc6 += i32::from(a[i + 6]) * i32::from(b[i + 6]);
        acc7 += i32::from(a[i + 7]) * i32::from(b[i + 7]);
        i += 8;
    }
    let mut tail = 0i32;
    while i < n {
        tail += i32::from(a[i]) * i32::from(b[i]);
        i += 1;
    }
    ((acc0 + acc1) + (acc2 + acc3)) + ((acc4 + acc5) + (acc6 + acc7)) + tail
}

/// Asymmetric dot product: full-precision normalized `f32` query against an
/// SQ8-stored row. `stored_i8[i] * scale` dequantizes the stored component.
///
/// The final cosine is clamped to `[-1, 1]` because quantization can push the
/// dot product marginally above or below the exact range.
pub fn dot_f32_i8_unrolled(query_norm: &[f32], stored_i8: &[i8], scale: f32) -> f32 {
    let n = query_norm.len().min(stored_i8.len());
    let (mut acc0, mut acc1, mut acc2, mut acc3) = (0.0f32, 0.0f32, 0.0f32, 0.0f32);
    let (mut acc4, mut acc5, mut acc6, mut acc7) = (0.0f32, 0.0f32, 0.0f32, 0.0f32);
    let mut i = 0;
    while i + 8 <= n {
        acc0 += query_norm[i] * f32::from(stored_i8[i]);
        acc1 += query_norm[i + 1] * f32::from(stored_i8[i + 1]);
        acc2 += query_norm[i + 2] * f32::from(stored_i8[i + 2]);
        acc3 += query_norm[i + 3] * f32::from(stored_i8[i + 3]);
        acc4 += query_norm[i + 4] * f32::from(stored_i8[i + 4]);
        acc5 += query_norm[i + 5] * f32::from(stored_i8[i + 5]);
        acc6 += query_norm[i + 6] * f32::from(stored_i8[i + 6]);
        acc7 += query_norm[i + 7] * f32::from(stored_i8[i + 7]);
        i += 8;
    }
    let mut tail = 0.0f32;
    while i < n {
        tail += query_norm[i] * f32::from(stored_i8[i]);
        i += 1;
    }
    let dot = (((acc0 + acc1) + (acc2 + acc3)) + ((acc4 + acc5) + (acc6 + acc7)) + tail) * scale;
    dot.clamp(-1.0, 1.0)
}

/// L2-normalize one finite vector. Returns `(unit_vector, is_zero)`.
fn normalize_vector(vector: &[f32]) -> io::Result<(Vec<f32>, bool)> {
    if vector.iter().any(|value| !value.is_finite()) {
        return Err(invalid("vector contains NaN or Infinity"));
    }
    // Accumulate in f64 so very large/small finite f32 inputs keep a usable norm.
    let sum: f64 = vector.iter().map(|&v| f64::from(v) * f64::from(v)).sum();
    let norm = sum.sqrt();
    if norm == 0.0 {
        return Ok((vec![0.0; vector.len()], true));
    }
    Ok((
        vector
            .iter()
            .map(|&v| (f64::from(v) / norm) as f32)
            .collect(),
        false,
    ))
}

/// SQ8-quantize an already unit-length vector: `scale = max_abs / 127`.
fn quantize_unit(unit: &[f32]) -> (Vec<i8>, f32, bool) {
    let max_abs = unit
        .iter()
        .fold(0.0f32, |largest, &value| largest.max(value.abs()));
    if max_abs == 0.0 {
        return (vec![0i8; unit.len()], 0.0, true);
    }
    let scale = max_abs / 127.0;
    let codes = unit
        .iter()
        .map(|&value| (value / scale).round().clamp(-127.0, 127.0) as i8)
        .collect();
    (codes, scale, false)
}

/// Smallest normalized query used for cosine scoring.
fn normalize_query(query: &[f32]) -> io::Result<Option<Vec<f32>>> {
    if query.iter().any(|value| !value.is_finite()) {
        return Err(invalid("query contains NaN or Infinity"));
    }
    let sum: f64 = query.iter().map(|&v| f64::from(v) * f64::from(v)).sum();
    let norm = sum.sqrt();
    if norm == 0.0 {
        return Ok(None);
    }
    Ok(Some(
        query
            .iter()
            .map(|&v| (f64::from(v) / norm) as f32)
            .collect(),
    ))
}

/// Prepared, validated batch that can be applied without further fallible work.
struct Prepared {
    ids: Vec<String>,
    dim: usize,
    is_zero: Vec<bool>,
    dense_f32: Vec<f32>,
    dense_i8: Vec<i8>,
    scales: Vec<f32>,
}

/// A live-or-tombstoned slot plus its SoA vector row.
pub struct CompactStore {
    file: PathBuf,
    /// `false`: pre-normalized f32 rows; `true`: per-row SQ8 int8 rows.
    quantized: bool,
    /// Vector dimension. 0 means the store currently has no established rows.
    dim: usize,
    /// One id per slot, including tombstones. Order is stable across flushes.
    ids: Vec<String>,
    /// `false` marks a deleted (tombstoned) slot.
    live: Vec<bool>,
    /// True when the stored row is the all-zero vector; searches score it 0.
    is_zero: Vec<bool>,
    live_count: usize,
    /// Live id -> slot. Removed ids are removed from this map immediately.
    id_to_slot: HashMap<String, usize>,
    /// Live ids ordered by id; gives O(log N + m) prefix counts/removals.
    prefix_index: BTreeMap<String, usize>,
    dense_f32: Vec<f32>,
    dense_i8: Vec<i8>,
    scales: Vec<f32>,
    stamp: Option<Option<Stamp>>,
    loaded: bool,
    dirty: bool,
    last_load_ms: f64,
}

/// Binary decoding result; applied only after every check succeeds.
struct Decoded {
    quantized: bool,
    dim: usize,
    ids: Vec<String>,
    is_zero: Vec<bool>,
    dense_f32: Vec<f32>,
    dense_i8: Vec<i8>,
    scales: Vec<f32>,
}

impl CompactStore {
    pub fn new(file: PathBuf, quantized: bool) -> Self {
        Self {
            file,
            quantized,
            dim: 0,
            ids: Vec::new(),
            live: Vec::new(),
            is_zero: Vec::new(),
            live_count: 0,
            id_to_slot: HashMap::new(),
            prefix_index: BTreeMap::new(),
            dense_f32: Vec::new(),
            dense_i8: Vec::new(),
            scales: Vec::new(),
            stamp: None,
            loaded: false,
            dirty: false,
            last_load_ms: 0.0,
        }
    }

    fn lock(&self, write: bool) -> io::Result<Option<File>> {
        let path = suffixed(&self.file, ".lock");
        if write && let Some(parent) = path.parent() {
            fs::create_dir_all(parent)?;
        }
        let file = match OpenOptions::new()
            .read(true)
            .write(write)
            .create(write)
            .truncate(false)
            .open(path)
        {
            Ok(file) => file,
            Err(e) if !write && e.kind() == io::ErrorKind::NotFound => return Ok(None),
            Err(e) => return Err(e),
        };
        let begin = Instant::now();
        loop {
            match if write {
                FileExt::try_lock_exclusive(&file)
            } else {
                FileExt::try_lock_shared(&file)
            } {
                Ok(()) => return Ok(Some(file)),
                Err(e)
                    if e.raw_os_error() == fs2::lock_contended_error().raw_os_error()
                        && begin.elapsed() < Duration::from_secs(2) =>
                {
                    thread::sleep(Duration::from_millis(10))
                }
                Err(e) => return Err(e),
            }
        }
    }

    /// Reload the file when its [`Stamp`] changed.
    ///
    /// Returns `true` only when a disk reload actually replaced in-memory state.
    /// A dirty store refuses to reload (or be overwritten) after an external
    /// change and returns a `MEMORY_STORE_CHANGED:` error instead.
    pub fn load(&mut self) -> io::Result<bool> {
        let started = Instant::now();
        let result = self.load_inner();
        self.last_load_ms = started.elapsed().as_secs_f64() * 1000.0;
        result
    }

    fn load_inner(&mut self) -> io::Result<bool> {
        let _lock = self.lock(false)?;
        let current = stamp(&self.file)?;
        if self.loaded && self.stamp.as_ref() == Some(&current) {
            return Ok(false);
        }
        if self.dirty {
            return Err(changed());
        }
        let existed = current.is_some();
        let had_state = self.loaded;
        let bytes = if existed {
            let bytes = fs::read(&self.file)?;
            // The file may have been replaced between metadata and read.
            if stamp(&self.file)? != current {
                return Err(changed());
            }
            bytes
        } else {
            Vec::new()
        };
        let decoded = decode(&bytes, self.quantized)?;
        if stamp(&self.file)? != current {
            return Err(changed());
        }
        self.apply_decoded(decoded);
        self.stamp = Some(current);
        self.loaded = true;
        self.dirty = false;
        // A missing file on first load is not a disk reload; deleting an
        // already-loaded file is.
        Ok(existed || had_state)
    }

    fn apply_decoded(&mut self, decoded: Decoded) {
        self.quantized = decoded.quantized;
        self.dim = decoded.dim;
        self.ids = decoded.ids;
        self.is_zero = decoded.is_zero;
        self.dense_f32 = decoded.dense_f32;
        self.dense_i8 = decoded.dense_i8;
        self.scales = decoded.scales;
        self.live = vec![true; self.ids.len()];
        self.live_count = self.ids.len();
        self.rebuild_index();
    }

    fn rebuild_index(&mut self) {
        self.id_to_slot.clear();
        self.prefix_index.clear();
        for (slot, id) in self.ids.iter().enumerate() {
            if self.live[slot] {
                self.id_to_slot.insert(id.clone(), slot);
                self.prefix_index.insert(id.clone(), slot);
            }
        }
    }

    fn writable(&self) -> io::Result<()> {
        if self.loaded {
            Ok(())
        } else {
            Err(io::Error::other(
                "dshvec index must be loaded before mutation",
            ))
        }
    }

    /// Validate and normalize a whole batch before touching any store state.
    fn prepare_batch(
        &self,
        ids: Vec<String>,
        flat_vectors: &[f32],
        dim: usize,
    ) -> io::Result<Prepared> {
        let count = ids.len();
        if count == 0 {
            if !flat_vectors.is_empty() {
                return Err(invalid(
                    "flat_vectors length does not match ids.len() * dim",
                ));
            }
            return Ok(Prepared {
                ids,
                dim: self.dim,
                is_zero: Vec::new(),
                dense_f32: Vec::new(),
                dense_i8: Vec::new(),
                scales: Vec::new(),
            });
        }
        if dim == 0 {
            return Err(invalid("vector dimension must be positive"));
        }
        if self.live_count > 0 && self.dim != 0 && dim != self.dim {
            return Err(invalid(format!(
                "vector dimension {dim} does not match store dimension {}",
                self.dim
            )));
        }
        let expected = count
            .checked_mul(dim)
            .ok_or_else(|| invalid("vector dimension overflow"))?;
        if flat_vectors.len() != expected {
            return Err(invalid(format!(
                "flat_vectors length {} does not match ids.len() * dim = {expected}",
                flat_vectors.len()
            )));
        }
        let mut prepared = Prepared {
            ids,
            dim,
            is_zero: Vec::with_capacity(count),
            dense_f32: Vec::with_capacity(if self.quantized { 0 } else { expected }),
            dense_i8: Vec::with_capacity(if self.quantized { expected } else { 0 }),
            scales: Vec::with_capacity(if self.quantized { count } else { 0 }),
        };
        for index in 0..count {
            let row = &flat_vectors[index * dim..(index + 1) * dim];
            let (unit, is_zero) = normalize_vector(row)?;
            prepared.is_zero.push(is_zero);
            if self.quantized {
                let (codes, scale, _) = quantize_unit(&unit);
                prepared.dense_i8.extend(codes);
                prepared.scales.push(scale);
            } else {
                prepared.dense_f32.extend(unit);
            }
        }
        Ok(prepared)
    }

    fn apply_prepared(&mut self, prepared: Prepared) -> usize {
        // With no live rows the old dimension no longer constrains the store
        // ("the first non-empty vector decides the dimension"). Drop stale
        // tombstones/storage before rebuilding with the new dimension.
        if self.live_count == 0
            && (!self.ids.is_empty() || (self.dim != 0 && self.dim != prepared.dim))
        {
            self.reset_slots();
        }
        if self.dim == 0 {
            self.dim = prepared.dim;
        }
        let count = prepared.ids.len();
        let dim = prepared.dim;
        for index in 0..count {
            let id = &prepared.ids[index];
            let slot = match self.id_to_slot.get(id).copied() {
                Some(slot) => slot,
                None => {
                    let slot = self.ids.len();
                    self.ids.push(id.clone());
                    self.live.push(false);
                    self.is_zero.push(false);
                    if self.quantized {
                        self.dense_i8.resize(self.dense_i8.len() + dim, 0);
                        self.scales.push(0.0);
                    } else {
                        self.dense_f32.resize(self.dense_f32.len() + dim, 0.0);
                    }
                    self.id_to_slot.insert(id.clone(), slot);
                    slot
                }
            };
            if !self.live[slot] {
                self.live[slot] = true;
                self.live_count += 1;
                self.prefix_index.insert(id.clone(), slot);
            }
            self.is_zero[slot] = prepared.is_zero[index];
            if self.quantized {
                self.dense_i8[slot * dim..(slot + 1) * dim]
                    .copy_from_slice(&prepared.dense_i8[index * dim..(index + 1) * dim]);
                self.scales[slot] = prepared.scales[index];
            } else {
                self.dense_f32[slot * dim..(slot + 1) * dim]
                    .copy_from_slice(&prepared.dense_f32[index * dim..(index + 1) * dim]);
            }
        }
        self.dirty = true;
        count
    }

    /// Insert or overwrite a batch. Returns the number of input records applied.
    pub fn upsert_batch(
        &mut self,
        ids: Vec<String>,
        flat_vectors: &[f32],
        dim: usize,
    ) -> io::Result<usize> {
        self.writable()?;
        let prepared = self.prepare_batch(ids, flat_vectors, dim)?;
        if prepared.ids.is_empty() {
            return Ok(0);
        }
        Ok(self.apply_prepared(prepared))
    }

    /// Remove specific live ids. Missing/dead ids are ignored. Returns removed count.
    pub fn remove_ids(&mut self, ids: &[String]) -> io::Result<usize> {
        self.writable()?;
        let mut removed = 0;
        for id in ids {
            let Some(slot) = self.id_to_slot.remove(id) else {
                continue;
            };
            if self.live.get(slot).copied().unwrap_or(false) {
                self.live[slot] = false;
                self.prefix_index.remove(id);
                self.live_count -= 1;
                removed += 1;
            }
        }
        if removed > 0 {
            self.dirty = true;
            // An empty logical store has dimension 0; reclaim tombstones now so
            // stats and the next batch's dimension check agree immediately.
            if self.live_count == 0 {
                self.compact();
            }
        }
        Ok(removed)
    }

    /// Remove every live id starting with `prefix`. Returns removed count.
    pub fn remove_prefix(&mut self, prefix: &str) -> io::Result<usize> {
        self.writable()?;
        Ok(self.remove_prefix_unchecked(prefix))
    }

    fn remove_prefix_unchecked(&mut self, prefix: &str) -> usize {
        // BTreeMap range + take_while visits only the matching prefix block.
        let targets: Vec<String> = self
            .prefix_index
            .range(prefix.to_owned()..)
            .take_while(|(id, _)| id.starts_with(prefix))
            .map(|(id, _)| id.clone())
            .collect();
        let mut removed = 0;
        for id in targets {
            let Some(slot) = self.prefix_index.remove(&id) else {
                continue;
            };
            self.id_to_slot.remove(&id);
            if self.live.get(slot).copied().unwrap_or(false) {
                self.live[slot] = false;
                self.live_count -= 1;
                removed += 1;
            }
        }
        if removed > 0 {
            self.dirty = true;
            if self.live_count == 0 {
                self.compact();
            }
        }
        removed
    }

    /// Replace every live id under `prefix` with `ids`.
    ///
    /// All replacement ids and vectors are validated before the first deletion,
    /// so a validation failure leaves the store exactly as it was. Returns the
    /// number of replacement records written.
    pub fn replace_prefix(
        &mut self,
        prefix: &str,
        ids: Vec<String>,
        flat_vectors: &[f32],
        dim: usize,
    ) -> io::Result<usize> {
        self.writable()?;
        if let Some(id) = ids.iter().find(|id| !id.starts_with(prefix)) {
            return Err(invalid(format!(
                "replacement id {id:?} does not start with prefix {prefix:?}"
            )));
        }
        let prepared = self.prepare_batch(ids, flat_vectors, dim)?;
        let written = prepared.ids.len();
        self.remove_prefix_unchecked(prefix);
        if written > 0 {
            self.apply_prepared(prepared);
        }
        Ok(written)
    }

    /// Count live ids under `prefix` in O(log N + m).
    pub fn count_prefix(&self, prefix: &str) -> usize {
        self.prefix_index
            .range(prefix.to_owned()..)
            .take_while(|(id, _)| id.starts_with(prefix))
            .count()
    }

    pub fn count(&self) -> usize {
        self.live_count
    }

    /// Live ids in slot order.
    pub fn ids(&self) -> Vec<String> {
        self.ids
            .iter()
            .enumerate()
            .filter(|(slot, _)| self.live[*slot])
            .map(|(_, id)| id.clone())
            .collect()
    }

    /// All live ids are removed and the dimension is reset to 0.
    pub fn clear(&mut self) {
        let had_slots = !self.ids.is_empty();
        let was_loaded = self.loaded;
        self.reset_slots();
        if had_slots && was_loaded {
            self.dirty = true;
        }
    }

    fn reset_slots(&mut self) {
        self.dim = 0;
        self.ids.clear();
        self.live.clear();
        self.is_zero.clear();
        self.live_count = 0;
        self.id_to_slot.clear();
        self.prefix_index.clear();
        self.dense_f32.clear();
        self.dense_i8.clear();
        self.scales.clear();
    }

    /// Cosine similarity between two stored slots (exact f32 or SQ8 space).
    /// Used by in-Rust MMR re-ranking; dead/zero/out-of-range slots score 0.
    pub fn vec_sim_slots(&self, slot_a: usize, slot_b: usize) -> f32 {
        if slot_a >= self.ids.len()
            || slot_b >= self.ids.len()
            || !self.live[slot_a]
            || !self.live[slot_b]
            || self.is_zero[slot_a]
            || self.is_zero[slot_b]
        {
            return 0.0;
        }
        let dim = self.dim;
        if self.quantized {
            let a = &self.dense_i8[slot_a * dim..(slot_a + 1) * dim];
            let b = &self.dense_i8[slot_b * dim..(slot_b + 1) * dim];
            let dot = f64::from(dot_i8_unrolled(a, b));
            let score = dot * f64::from(self.scales[slot_a]) * f64::from(self.scales[slot_b]);
            score.clamp(-1.0, 1.0) as f32
        } else {
            let a = &self.dense_f32[slot_a * dim..(slot_a + 1) * dim];
            let b = &self.dense_f32[slot_b * dim..(slot_b + 1) * dim];
            dot_f32_unrolled(a, b).clamp(-1.0, 1.0)
        }
    }

    /// Exact top-k search with optional id pre-filtering and MMR re-ranking.
    ///
    /// Candidate selection keeps only O(k) ranking state. Equal scores are
    /// ordered by id ascending. When `allowed_ids` is `Some`, only those live
    /// ids are scored (pre-filtering); `Some(&[])` returns immediately.
    pub fn search(
        &self,
        query: &[f32],
        k: usize,
        allowed_ids: Option<&[String]>,
        mmr_lambda: Option<f64>,
    ) -> io::Result<Vec<CompactHit>> {
        if k == 0 || self.live_count == 0 {
            return Ok(Vec::new());
        }
        if allowed_ids.is_some_and(|ids| ids.is_empty()) {
            return Ok(Vec::new());
        }
        if self.dim > 0 && query.len() != self.dim {
            return Err(invalid(format!(
                "query dimension {} does not match store dimension {}",
                query.len(),
                self.dim
            )));
        }
        let query_unit = normalize_query(query)?;
        let query_zero = query_unit.is_none();
        let query_unit = query_unit.unwrap_or_else(|| vec![0.0; query.len()]);

        // Pre-filter before scoring: an allowed id resolves through the hash
        // map and is scored only when it is still live.
        let slots: Vec<usize> = match allowed_ids {
            Some(ids) => {
                let mut seen = HashSet::with_capacity(ids.len());
                let mut slots = Vec::new();
                for id in ids {
                    if !seen.insert(id.as_str()) {
                        continue;
                    }
                    if let Some(&slot) = self.id_to_slot.get(id)
                        && self.live.get(slot).copied().unwrap_or(false)
                    {
                        slots.push(slot);
                    }
                }
                slots
            }
            None => (0..self.ids.len())
                .filter(|&slot| self.live[slot])
                .collect(),
        };
        if slots.is_empty() {
            return Ok(Vec::new());
        }

        let mmr =
            mmr_lambda.is_some_and(|lambda| lambda.is_finite() && lambda > 0.0 && lambda < 1.0);
        // MMR needs a wider candidate pool; the clamp keeps k > 200 usable.
        let candidates = if mmr {
            k.saturating_mul(4).clamp(k, 200.max(k))
        } else {
            k
        };
        let mut heap = BinaryHeap::<Rank<'_>>::with_capacity(candidates.min(slots.len()));
        for slot in slots {
            let score = if query_zero || self.is_zero[slot] {
                0.0
            } else if self.quantized {
                f64::from(dot_f32_i8_unrolled(
                    &query_unit,
                    &self.dense_i8[slot * self.dim..(slot + 1) * self.dim],
                    self.scales[slot],
                ))
            } else {
                f64::from(
                    dot_f32_unrolled(
                        &query_unit,
                        &self.dense_f32[slot * self.dim..(slot + 1) * self.dim],
                    )
                    .clamp(-1.0, 1.0),
                )
            };
            let rank = Rank {
                score,
                id: &self.ids[slot],
                slot,
            };
            if heap.len() < candidates {
                heap.push(rank);
            } else if heap.peek().is_some_and(|worst| rank < *worst) {
                heap.pop();
                heap.push(rank);
            }
        }
        let mut ranked = heap.into_sorted_vec();
        if !mmr || ranked.len() <= 1 {
            ranked.truncate(k);
            return Ok(ranked
                .into_iter()
                .map(|rank| CompactHit {
                    id: rank.id.to_owned(),
                    score: rank.score,
                })
                .collect());
        }

        // Greedy MMR: the first result is fixed to the most relevant candidate;
        // each later pick maximizes lambda*relevance - (1-lambda)*max_sim.
        let lambda = mmr_lambda.expect("MMR requires a lambda");
        let mut selected: Vec<Rank<'_>> = Vec::with_capacity(k.min(ranked.len()));
        selected.push(ranked[0]);
        let mut remaining = ranked[1..].to_vec();
        while selected.len() < k && !remaining.is_empty() {
            let mut best = 0usize;
            let mut best_mmr = f64::NEG_INFINITY;
            for (index, candidate) in remaining.iter().enumerate() {
                let max_sim = selected.iter().fold(0.0f64, |largest, chosen| {
                    largest.max(f64::from(self.vec_sim_slots(candidate.slot, chosen.slot)))
                });
                let mmr_score = lambda * candidate.score - (1.0 - lambda) * max_sim;
                let current = &remaining[best];
                let better = mmr_score > best_mmr
                    || (mmr_score == best_mmr
                        && (candidate.score > current.score
                            || (candidate.score == current.score && candidate.id < current.id)));
                if better {
                    best = index;
                    best_mmr = mmr_score;
                }
            }
            selected.push(remaining.remove(best));
        }
        selected.truncate(k);
        Ok(selected
            .into_iter()
            .map(|rank| CompactHit {
                id: rank.id.to_owned(),
                score: rank.score,
            })
            .collect())
    }

    pub fn stats(&self) -> CompactStats {
        let id_bytes: usize = self
            .ids
            .iter()
            .map(|id| id.len() + std::mem::size_of::<String>())
            .sum();
        let vector_bytes = if self.quantized {
            self.dense_i8.len() + self.scales.len() * std::mem::size_of::<f32>()
        } else {
            self.dense_f32.len() * std::mem::size_of::<f32>()
        };
        let flag_bytes = self.live.len() + self.is_zero.len();
        let index_bytes: usize = self
            .id_to_slot
            .keys()
            .map(|id| id.len() + std::mem::size_of::<String>() + 16)
            .sum::<usize>()
            + self
                .prefix_index
                .keys()
                .map(|id| id.len() + std::mem::size_of::<String>() + 8)
                .sum::<usize>();
        CompactStats {
            count: self.live_count,
            dim: self.dim,
            quantized: self.quantized,
            tombstones: self.ids.len() - self.live_count,
            memory_bytes: id_bytes + vector_bytes + flag_bytes + index_bytes,
            disk_bytes: fs::metadata(&self.file).map(|m| m.len()).unwrap_or(0),
            load_ms: self.last_load_ms,
        }
    }

    /// Reclaim tombstoned slots. Called under the write lock before persistence.
    fn compact(&mut self) {
        let live_slots: Vec<usize> = (0..self.ids.len())
            .filter(|&slot| self.live[slot])
            .collect();
        if live_slots.len() == self.ids.len() {
            return;
        }
        let old_dim = self.dim;
        let mut ids = Vec::with_capacity(live_slots.len());
        let mut is_zero = Vec::with_capacity(live_slots.len());
        let mut dense_f32 = Vec::with_capacity(if self.quantized {
            0
        } else {
            live_slots.len() * old_dim
        });
        let mut dense_i8 = Vec::with_capacity(if self.quantized {
            live_slots.len() * old_dim
        } else {
            0
        });
        let mut scales = Vec::with_capacity(if self.quantized { live_slots.len() } else { 0 });
        for &slot in &live_slots {
            ids.push(self.ids[slot].clone());
            is_zero.push(self.is_zero[slot]);
            if self.quantized {
                dense_i8.extend_from_slice(&self.dense_i8[slot * old_dim..(slot + 1) * old_dim]);
                scales.push(self.scales[slot]);
            } else {
                dense_f32.extend_from_slice(&self.dense_f32[slot * old_dim..(slot + 1) * old_dim]);
            }
        }
        self.ids = ids;
        self.is_zero = is_zero;
        self.dense_f32 = dense_f32;
        self.dense_i8 = dense_i8;
        self.scales = scales;
        self.live = vec![true; self.ids.len()];
        self.live_count = self.ids.len();
        if self.live_count == 0 {
            self.dim = 0;
        }
        self.rebuild_index();
    }

    fn encode_payload(&self) -> io::Result<Vec<u8>> {
        let live_slots: Vec<usize> = (0..self.ids.len())
            .filter(|&slot| self.live[slot])
            .collect();
        let mut payload = Vec::new();
        for &slot in &live_slots {
            let id = self.ids[slot].as_bytes();
            let id_len =
                u32::try_from(id.len()).map_err(|_| invalid("id too long for dshvec v1"))?;
            payload.extend_from_slice(&id_len.to_le_bytes());
            payload.extend_from_slice(id);
            payload.push(u8::from(self.is_zero[slot]));
        }
        if self.quantized {
            for &slot in &live_slots {
                payload.extend_from_slice(&self.scales[slot].to_le_bytes());
            }
            for &slot in &live_slots {
                let row = &self.dense_i8[slot * self.dim..(slot + 1) * self.dim];
                payload.extend(row.iter().map(|&code| code as u8));
            }
        } else {
            for &slot in &live_slots {
                let row = &self.dense_f32[slot * self.dim..(slot + 1) * self.dim];
                for &value in row {
                    payload.extend_from_slice(&value.to_le_bytes());
                }
            }
        }
        Ok(payload)
    }

    /// Persist compacted live rows atomically.
    ///
    /// Flow: write `.tmp-<pid>` -> `sync_all` -> copy old file to `.bak` ->
    /// rename temp over the target. Failures remove temp artifacts and leave
    /// the store dirty so the caller can retry or discard.
    pub fn flush(&mut self) -> io::Result<Option<Written>> {
        if !self.dirty {
            return Ok(None);
        }
        let _lock = self.lock(true)?;
        if self.stamp.as_ref() != Some(&stamp(&self.file)?) {
            return Err(changed());
        }
        self.compact();
        let payload = self.encode_payload()?;
        let checksum = crc32(&payload);
        let count =
            u32::try_from(self.live_count).map_err(|_| invalid("too many rows for dshvec v1"))?;
        let dim =
            u32::try_from(self.dim).map_err(|_| invalid("dimension too large for dshvec v1"))?;
        let flags = if self.quantized { FLAG_QUANTIZED } else { 0 };
        let mut header = [0u8; HEADER_LEN];
        header[0..4].copy_from_slice(MAGIC);
        header[4..8].copy_from_slice(&VERSION.to_le_bytes());
        header[8..12].copy_from_slice(&flags.to_le_bytes());
        header[12..16].copy_from_slice(&dim.to_le_bytes());
        header[16..20].copy_from_slice(&count.to_le_bytes());
        header[20..24].copy_from_slice(&checksum.to_le_bytes());
        // header[24..32] stays zero (reserved u64).

        let tmp = suffixed(&self.file, &format!(".tmp-{}", std::process::id()));
        let bak = self
            .stamp
            .as_ref()
            .is_some_and(Option::is_some)
            .then(|| suffixed(&self.file, ".bak"));
        let bak_tmp = suffixed(&tmp, ".bak");
        let mut created_tmp = false;
        let mut created_bak_tmp = false;
        let result = (|| {
            let mut file = File::create(&tmp)?;
            created_tmp = true;
            {
                let mut out = io::BufWriter::new(&mut file);
                out.write_all(&header)?;
                out.write_all(&payload)?;
                out.flush()?;
            }
            file.sync_all()?;
            drop(file);

            // Detect a cooperating writer that slipped in while we serialized.
            if self.stamp.as_ref() != Some(&stamp(&self.file)?) {
                return Err(changed());
            }
            if let Some(bak) = &bak {
                fs::copy(&self.file, &bak_tmp)?;
                created_bak_tmp = true;
                OpenOptions::new().write(true).open(&bak_tmp)?.sync_all()?;
                fs::rename(&bak_tmp, bak)?;
                created_bak_tmp = false;
            }
            fs::rename(&tmp, &self.file)?;
            created_tmp = false;
            self.stamp = Some(stamp(&self.file)?);
            self.dirty = false;
            Ok(Some(Written {
                bytes: (HEADER_LEN + payload.len()) as u64,
                bak,
                tmp: tmp.clone(),
            }))
        })();
        if created_tmp && tmp.exists() {
            let _ = fs::remove_file(&tmp);
        }
        if created_bak_tmp && bak_tmp.exists() {
            let _ = fs::remove_file(&bak_tmp);
        }
        result
    }

    /// Drop all in-memory state, including unsaved changes, and force a reload
    /// on the next [ensure][Self::load] call.
    pub fn discard(&mut self) {
        self.reset_slots();
        self.loaded = false;
        self.dirty = false;
        self.stamp = None;
        self.last_load_ms = 0.0;
    }
}

/// Rank keeps the WORST selected candidate at the heap root.
///
/// Higher score is better; for equal scores the lexicographically smaller id is
/// better, so `into_sorted_vec` yields score-descending, id-ascending order.
#[derive(Clone, Copy)]
struct Rank<'a> {
    score: f64,
    id: &'a str,
    slot: usize,
}

impl PartialEq for Rank<'_> {
    fn eq(&self, other: &Self) -> bool {
        self.score == other.score && self.id == other.id
    }
}
impl Eq for Rank<'_> {}
impl PartialOrd for Rank<'_> {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}
impl Ord for Rank<'_> {
    fn cmp(&self, other: &Self) -> Ordering {
        other
            .score
            .partial_cmp(&self.score)
            .unwrap_or(Ordering::Equal)
            .then_with(|| self.id.cmp(other.id))
    }
}

fn u32_at(data: &[u8], at: usize) -> u32 {
    u32::from_le_bytes([data[at], data[at + 1], data[at + 2], data[at + 3]])
}

fn u64_at(data: &[u8], at: usize) -> u64 {
    u64::from_le_bytes([
        data[at],
        data[at + 1],
        data[at + 2],
        data[at + 3],
        data[at + 4],
        data[at + 5],
        data[at + 6],
        data[at + 7],
    ])
}

fn need(data: &[u8], at: usize, len: usize, what: &str) -> io::Result<()> {
    match at.checked_add(len) {
        Some(end) if end <= data.len() => Ok(()),
        _ => Err(corrupt(format!("truncated dshvec {what}"))),
    }
}

/// Decode a `.dshvec` v1 file.
///
/// An empty file initializes an empty store using `fallback_quantized`. A
/// non-empty file must have a valid header, matching CRC, exact payload length,
/// UTF-8 unique ids and finite numeric data; otherwise this returns a clear
/// `InvalidData` error without mutating the live store.
fn decode(data: &[u8], fallback_quantized: bool) -> io::Result<Decoded> {
    if data.is_empty() {
        return Ok(Decoded {
            quantized: fallback_quantized,
            dim: 0,
            ids: Vec::new(),
            is_zero: Vec::new(),
            dense_f32: Vec::new(),
            dense_i8: Vec::new(),
            scales: Vec::new(),
        });
    }
    if data.len() < HEADER_LEN {
        return Err(corrupt("truncated dshvec header"));
    }
    if &data[0..4] != MAGIC {
        return Err(corrupt("invalid dshvec magic"));
    }
    let version = u32_at(data, 4);
    if version != VERSION {
        return Err(corrupt(format!("unsupported dshvec version {version}")));
    }
    let flags = u32_at(data, 8);
    if flags & !FLAG_QUANTIZED != 0 {
        return Err(corrupt(format!("unsupported dshvec flags 0x{flags:x}")));
    }
    let quantized = flags & FLAG_QUANTIZED != 0;
    let dim = u32_at(data, 12) as usize;
    let count = u32_at(data, 16) as usize;
    let checksum = u32_at(data, 20);
    if u64_at(data, 24) != 0 {
        return Err(corrupt("nonzero dshvec reserved field"));
    }
    let payload = &data[HEADER_LEN..];
    if crc32(payload) != checksum {
        return Err(corrupt("dshvec checksum mismatch"));
    }
    if count > 0 && dim == 0 {
        return Err(corrupt("dshvec rows present with zero dimension"));
    }

    let mut ids = Vec::with_capacity(count);
    let mut is_zero = Vec::with_capacity(count);
    let mut seen = HashSet::with_capacity(count);
    let mut at = 0usize;
    for _ in 0..count {
        need(payload, at, 4, "id length")?;
        let id_len = u32_at(payload, at) as usize;
        at += 4;
        need(payload, at, id_len + 1, "id")?;
        let id = std::str::from_utf8(&payload[at..at + id_len])
            .map_err(|_| corrupt("dshvec id is not valid UTF-8"))?
            .to_owned();
        at += id_len;
        let zero = match payload[at] {
            0 => false,
            1 => true,
            other => return Err(corrupt(format!("invalid dshvec is_zero byte {other}"))),
        };
        at += 1;
        if !seen.insert(id.clone()) {
            return Err(corrupt(format!("duplicate dshvec id {id:?}")));
        }
        ids.push(id);
        is_zero.push(zero);
    }

    let elements = count
        .checked_mul(dim)
        .ok_or_else(|| corrupt("dshvec dimension overflow"))?;
    let expected = if quantized {
        count
            .checked_mul(std::mem::size_of::<f32>())
            .and_then(|scales| scales.checked_add(elements))
            .ok_or_else(|| corrupt("dshvec payload length overflow"))?
    } else {
        elements
            .checked_mul(std::mem::size_of::<f32>())
            .ok_or_else(|| corrupt("dshvec payload length overflow"))?
    };
    if payload.len() - at != expected {
        return Err(corrupt(format!(
            "dshvec payload length mismatch: expected {expected} vector bytes, got {}",
            payload.len() - at
        )));
    }

    let mut dense_f32 = Vec::new();
    let mut dense_i8 = Vec::new();
    let mut scales = Vec::new();
    if quantized {
        scales.reserve(count);
        for _ in 0..count {
            let scale = f32::from_le_bytes([
                payload[at],
                payload[at + 1],
                payload[at + 2],
                payload[at + 3],
            ]);
            at += 4;
            if !scale.is_finite() || scale < 0.0 {
                return Err(corrupt("dshvec quantized scale is not finite/non-negative"));
            }
            scales.push(scale);
        }
        dense_i8 = payload[at..].iter().map(|&byte| byte as i8).collect();
    } else {
        dense_f32.reserve(elements);
        for _ in 0..elements {
            let value = f32::from_le_bytes([
                payload[at],
                payload[at + 1],
                payload[at + 2],
                payload[at + 3],
            ]);
            at += 4;
            if !value.is_finite() {
                return Err(corrupt("dshvec vector contains NaN or Infinity"));
            }
            dense_f32.push(value);
        }
    }

    Ok(Decoded {
        quantized,
        dim,
        ids,
        is_zero,
        dense_f32,
        dense_i8,
        scales,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::Path;
    use tempfile::tempdir;

    fn open(dir: &Path, name: &str, quantized: bool) -> CompactStore {
        let mut store = CompactStore::new(dir.join(name), quantized);
        store.load().unwrap();
        store
    }

    fn str_ids(values: &[&str]) -> Vec<String> {
        values.iter().map(|value| (*value).to_string()).collect()
    }

    fn hits(
        store: &CompactStore,
        query: &[f32],
        k: usize,
        allowed: Option<&[String]>,
        mmr: Option<f64>,
    ) -> Vec<(String, f64)> {
        store
            .search(query, k, allowed, mmr)
            .unwrap()
            .into_iter()
            .map(|hit| (hit.id, hit.score))
            .collect()
    }

    fn close(actual: f64, expected: f64, epsilon: f64) {
        assert!(
            (actual - expected).abs() <= epsilon,
            "expected {expected}, got {actual} (epsilon {epsilon})"
        );
    }

    fn next_rand(seed: &mut u64) -> f32 {
        *seed = seed
            .wrapping_mul(6_364_136_223_846_793_005)
            .wrapping_add(1_442_695_040_888_963_407);
        let bits = (*seed >> 40) as u32;
        (bits as f32 / ((1u32 << 24) - 1) as f32) * 2.0 - 1.0
    }

    #[test]
    fn crc32_matches_ieee_reference() {
        assert_eq!(crc32(b""), 0);
        assert_eq!(crc32(b"123456789"), 0xCBF4_3926);
        assert_eq!(
            crc32(b"The quick brown fox jumps over the lazy dog"),
            0x414F_A339
        );
        // One flipped byte must change the checksum.
        assert_ne!(crc32(b"payload"), crc32(b"payloae"));
    }

    #[test]
    fn dot_products_are_correct_and_clamped() {
        let a = [
            0.5f32, -0.25, 0.75, 1.0, -1.0, 0.125, 0.0, 0.3, 0.2, 0.1, -0.4,
        ];
        let b = [
            0.2f32, 0.8, -0.5, 0.25, 0.5, -0.75, 0.9, 0.1, 0.6, -0.2, 0.7,
        ];
        let expected: f32 = a.iter().zip(b).map(|(x, y)| x * y).sum();
        close(
            f64::from(dot_f32_unrolled(&a, &b)),
            f64::from(expected),
            1e-6,
        );
        assert_eq!(dot_f32_unrolled(&[], &[]), 0.0);
        assert_eq!(dot_f32_unrolled(&[1.0, 2.0], &[3.0]), 3.0);

        // 1*127 + 0 + (-1)*(-127) = 254; * (1/127) = 2 -> clamp to 1.
        let query = [1.0f32, 0.0, -1.0];
        let stored = [127i8, 0, -127];
        assert_eq!(dot_f32_i8_unrolled(&query, &stored, 1.0 / 127.0), 1.0);
        assert_eq!(dot_f32_i8_unrolled(&[1.0, 0.0], &[1, 0], 1.0), 1.0);
    }

    #[test]
    fn normalizes_vectors_and_scores_cosine() {
        let dir = tempdir().unwrap();
        let mut store = open(dir.path(), "normalize.dshvec", false);
        store.upsert_batch(str_ids(&["a"]), &[3.0, 4.0], 2).unwrap();
        close(f64::from(store.dense_f32[0]), 0.6, 1e-6);
        close(f64::from(store.dense_f32[1]), 0.8, 1e-6);
        let ranked = hits(&store, &[6.0, 8.0], 1, None, None);
        assert_eq!(ranked[0].0, "a");
        close(ranked[0].1, 1.0, 1e-6);
    }

    #[test]
    fn zero_vector_scores_zero() {
        let dir = tempdir().unwrap();
        let mut store = open(dir.path(), "zero.dshvec", false);
        store
            .upsert_batch(str_ids(&["zero", "unit"]), &[0.0, 0.0, 1.0, 0.0], 2)
            .unwrap();
        assert!(store.is_zero[0]);
        let ranked = hits(&store, &[1.0, 0.0], 2, None, None);
        assert_eq!(ranked[0].0, "unit");
        close(ranked[0].1, 1.0, 1e-6);
        assert_eq!(ranked[1].0, "zero");
        assert_eq!(ranked[1].1, 0.0);
        // A zero query is a valid (all-zero) cosine query.
        let zero_query = hits(&store, &[0.0, 0.0], 2, None, None);
        assert_eq!(zero_query.len(), 2);
        assert!(zero_query.iter().all(|(_, score)| *score == 0.0));
    }

    #[test]
    fn rejects_nan_and_infinity_without_mutating() {
        let dir = tempdir().unwrap();
        let mut store = open(dir.path(), "finite.dshvec", false);
        store
            .upsert_batch(str_ids(&["ok"]), &[1.0, 0.0], 2)
            .unwrap();
        for bad in [f32::NAN, f32::INFINITY, f32::NEG_INFINITY] {
            let error = store
                .upsert_batch(str_ids(&["bad"]), &[1.0, bad], 2)
                .unwrap_err();
            assert!(error.to_string().contains("NaN or Infinity"), "{error}");
            assert_eq!(store.count(), 1);
            assert_eq!(store.ids(), str_ids(&["ok"]));
        }
        let error = store.search(&[f32::NAN, 1.0], 1, None, None).unwrap_err();
        assert!(error.to_string().contains("NaN or Infinity"), "{error}");
    }

    #[test]
    fn f32_scores_match_f64_cosine() {
        let dir = tempdir().unwrap();
        let mut store = open(dir.path(), "precision.dshvec", false);
        let vector = [0.23f32, -0.7, 0.43, 0.1, 0.5, -0.2, 0.9, 0.33];
        let query = [-0.11f32, 0.42, 0.8, -0.3, 0.25, 0.9, -0.4, 0.05];
        store
            .upsert_batch(str_ids(&["p"]), &vector, vector.len())
            .unwrap();
        let dot: f64 = vector
            .iter()
            .zip(query)
            .map(|(a, b)| f64::from(*a) * f64::from(b))
            .sum();
        let na: f64 = vector.iter().map(|v| f64::from(*v).powi(2)).sum();
        let nb: f64 = query.iter().map(|v| f64::from(*v).powi(2)).sum();
        let expected = dot / (na.sqrt() * nb.sqrt());
        let ranked = hits(&store, &query, 1, None, None);
        close(ranked[0].1, expected, 1e-5);
    }

    #[test]
    fn sq8_quantization_error_and_top_k_recall() {
        let dir = tempdir().unwrap();
        let dim = 32usize;
        let count = 128usize;
        let mut seed = 0x1234_5678_9ABC_DEF0u64;
        let mut ids = Vec::with_capacity(count);
        let mut flat = Vec::with_capacity(count * dim);
        for index in 0..count {
            ids.push(format!("v{index:03}"));
            for _ in 0..dim {
                flat.push(next_rand(&mut seed));
            }
        }
        let query = flat[42 * dim..43 * dim].to_vec();

        let mut exact = open(dir.path(), "exact.dshvec", false);
        exact.upsert_batch(ids.clone(), &flat, dim).unwrap();
        let mut quantized = open(dir.path(), "sq8.dshvec", true);
        quantized.upsert_batch(ids.clone(), &flat, dim).unwrap();

        // SQ8's component error is at most half its per-row scale.
        let scale = quantized.scales[42];
        let mut max_error = 0.0f32;
        for component in 0..dim {
            let approx = f32::from(quantized.dense_i8[42 * dim + component]) * quantized.scales[42];
            max_error = max_error.max((approx - exact.dense_f32[42 * dim + component]).abs());
        }
        assert!(
            max_error <= scale / 2.0 + 1e-6,
            "max component error {max_error} exceeds half-scale {}",
            scale / 2.0
        );

        let exact_hits = hits(&exact, &query, count, None, None);
        let quantized_hits = hits(&quantized, &query, count, None, None);
        assert_eq!(exact_hits[0].0, "v042");
        assert_eq!(quantized_hits[0].0, "v042");
        close(quantized_hits[0].1, exact_hits[0].1, 0.02);
        let top3_exact: HashSet<_> = exact_hits[0..3].iter().map(|(id, _)| id).collect();
        let top3_quantized: HashSet<_> = quantized_hits[0..3].iter().map(|(id, _)| id).collect();
        assert!(
            top3_exact.intersection(&top3_quantized).count() >= 2,
            "top-3 recall dropped: {top3_exact:?} vs {top3_quantized:?}"
        );
        assert!(quantized_hits[0].1 <= 1.0);
    }

    #[test]
    fn persists_f32_format_and_reloads() {
        let dir = tempdir().unwrap();
        let path = dir.path().join("f32.dshvec");
        {
            let mut store = CompactStore::new(path.clone(), false);
            assert!(!store.load().unwrap());
            store
                .upsert_batch(str_ids(&["a", "b"]), &[1.0, 0.0, 0.0, 1.0], 2)
                .unwrap();
            let written = store.flush().unwrap().unwrap();
            assert!(written.bytes >= HEADER_LEN as u64);
            assert!(path.is_file());
        }
        let bytes = fs::read(&path).unwrap();
        assert_eq!(&bytes[0..4], MAGIC);
        assert_eq!(u32_at(&bytes, 4), VERSION);
        assert_eq!(u32_at(&bytes, 8), 0);
        assert_eq!(u32_at(&bytes, 12), 2);
        assert_eq!(u32_at(&bytes, 16), 2);
        assert_eq!(u32_at(&bytes, 20), crc32(&bytes[HEADER_LEN..]));
        assert_eq!(u64_at(&bytes, 24), 0);

        // A different constructor fallback must be overridden by the header.
        let mut store = CompactStore::new(path, true);
        assert!(store.load().unwrap());
        assert!(!store.stats().quantized);
        assert_eq!(store.count(), 2);
        assert_eq!(store.ids(), str_ids(&["a", "b"]));
        close(hits(&store, &[1.0, 0.0], 1, None, None)[0].1, 1.0, 1e-6);
    }

    #[test]
    fn persists_quantized_format_and_reloads() {
        let dir = tempdir().unwrap();
        let path = dir.path().join("sq8.dshvec");
        {
            let mut store = CompactStore::new(path.clone(), true);
            store.load().unwrap();
            store
                .upsert_batch(str_ids(&["a", "b"]), &[3.0, 4.0, 0.0, 2.0], 2)
                .unwrap();
            store.flush().unwrap().unwrap();
        }
        let bytes = fs::read(&path).unwrap();
        assert_eq!(u32_at(&bytes, 8), FLAG_QUANTIZED);
        let mut store = CompactStore::new(path, false);
        assert!(store.load().unwrap());
        assert!(store.stats().quantized);
        assert_eq!(store.count(), 2);
        let ranked = hits(&store, &[6.0, 8.0], 1, None, None);
        assert_eq!(ranked[0].0, "a");
        assert!(ranked[0].1 > 0.99);
    }

    #[test]
    fn empty_file_initializes_empty_store() {
        let dir = tempdir().unwrap();
        let path = dir.path().join("empty.dshvec");
        fs::write(&path, []).unwrap();
        let mut store = CompactStore::new(path, false);
        assert!(store.load().unwrap());
        assert_eq!(store.count(), 0);
        assert_eq!(store.stats().dim, 0);
        assert_eq!(store.stats().disk_bytes, 0);
    }

    #[test]
    fn rejects_corrupt_truncated_and_bad_crc_files() {
        let dir = tempdir().unwrap();
        let path = dir.path().join("corrupt.dshvec");
        {
            let mut store = CompactStore::new(path.clone(), false);
            store.load().unwrap();
            store.upsert_batch(str_ids(&["a"]), &[1.0, 0.0], 2).unwrap();
            store.flush().unwrap().unwrap();
        }
        let original = fs::read(&path).unwrap();

        let check = |bytes: &[u8], needle: &str| {
            fs::write(&path, bytes).unwrap();
            let mut store = CompactStore::new(path.clone(), false);
            let error = store.load().unwrap_err();
            assert!(
                error.to_string().contains(needle),
                "expected {needle:?}, got {error}"
            );
        };

        let mut truncated = original.clone();
        truncated.truncate(10);
        check(&truncated, "truncated dshvec header");

        let mut magic = original.clone();
        magic[0] = b'X';
        check(&magic, "magic");

        let mut version = original.clone();
        version[4..8].copy_from_slice(&2u32.to_le_bytes());
        check(&version, "version");

        let mut flags = original.clone();
        flags[8..12].copy_from_slice(&2u32.to_le_bytes());
        check(&flags, "flags");

        // Flip a payload byte without updating the header checksum.
        let mut crc = original.clone();
        crc[HEADER_LEN] ^= 0xFF;
        check(&crc, "checksum");

        // Append a byte but keep the checksum consistent: length must fail.
        let mut trailing = original.clone();
        trailing.push(0);
        let checksum = crc32(&trailing[HEADER_LEN..]);
        trailing[20..24].copy_from_slice(&checksum.to_le_bytes());
        check(&trailing, "payload length");

        // Corrupt an id length while keeping CRC valid.
        let mut id_len = original.clone();
        id_len[HEADER_LEN..HEADER_LEN + 4].copy_from_slice(&99u32.to_le_bytes());
        let checksum = crc32(&id_len[HEADER_LEN..]);
        id_len[20..24].copy_from_slice(&checksum.to_le_bytes());
        check(&id_len, "id");
    }

    #[test]
    fn prefiltering_only_scores_allowed_ids() {
        let dir = tempdir().unwrap();
        let mut store = open(dir.path(), "allowed.dshvec", false);
        store
            .upsert_batch(
                str_ids(&["a", "b", "c"]),
                &[1.0, 0.0, 0.9, 0.435_889_9, 0.0, 1.0],
                2,
            )
            .unwrap();
        let allowed = str_ids(&["c", "a", "c", "missing"]);
        let ranked = hits(&store, &[1.0, 0.0], 2, Some(&allowed), None);
        assert_eq!(ranked.len(), 2);
        assert_eq!(ranked[0].0, "a");
        assert_eq!(ranked[1].0, "c");
        assert_eq!(ranked[0].1, 1.0);

        let empty: Vec<String> = Vec::new();
        assert!(hits(&store, &[1.0, 0.0], 5, Some(&empty), None).is_empty());
        // Empty pre-filter wins before dimension validation.
        assert!(hits(&store, &[1.0], 5, Some(&empty), None).is_empty());
        assert!(store.search(&[1.0], 5, None, None).is_err());

        store.remove_ids(&str_ids(&["b"])).unwrap();
        let dead = str_ids(&["b"]);
        assert!(hits(&store, &[1.0, 0.0], 5, Some(&dead), None).is_empty());
    }

    #[test]
    fn mmr_reorders_for_diversity_and_keeps_query_scores() {
        let dir = tempdir().unwrap();
        let mut store = open(dir.path(), "mmr.dshvec", false);
        store
            .upsert_batch(
                str_ids(&["a", "b", "c"]),
                &[
                    0.8, 0.6, // a: score 0.8
                    0.8, 0.6, // b: duplicate of a, so redundancy cancels its gain
                    0.8, -0.6, // c: same score but on the other side of the query
                ],
                2,
            )
            .unwrap();

        let plain = hits(&store, &[1.0, 0.0], 2, None, None);
        assert_eq!(plain[0].0, "a");
        assert_eq!(plain[1].0, "b");

        let diversified = hits(&store, &[1.0, 0.0], 2, None, Some(0.5));
        assert_eq!(diversified[0].0, "a");
        assert_eq!(diversified[1].0, "c");
        close(diversified[0].1, 0.8, 1e-6);
        close(diversified[1].1, 0.8, 1e-6);

        // Out-of-range lambda is treated as "no MMR".
        let ignored = hits(&store, &[1.0, 0.0], 2, None, Some(1.5));
        assert_eq!(ignored[1].0, "b");
        assert_eq!(
            hits(&store, &[1.0, 0.0], 0, None, Some(0.5)),
            Vec::<(String, f64)>::new()
        );
    }

    #[test]
    fn prefix_removal_replacement_and_tombstone_compaction() {
        let dir = tempdir().unwrap();
        let mut store = open(dir.path(), "prefix.dshvec", false);
        store
            .upsert_batch(
                str_ids(&["a/1", "a/2", "b/1"]),
                &[1.0, 0.0, 0.0, 1.0, 0.5, 0.5],
                2,
            )
            .unwrap();
        assert_eq!(store.count_prefix("a/"), 2);
        assert_eq!(store.remove_prefix("a/").unwrap(), 2);
        assert_eq!(store.count(), 1);
        assert_eq!(store.ids(), str_ids(&["b/1"]));
        assert_eq!(store.stats().tombstones, 2);
        assert_eq!(store.count_prefix("a/"), 0);

        let written = store
            .replace_prefix("b/", str_ids(&["b/2", "b/3"]), &[1.0, 0.0, 0.0, 1.0], 2)
            .unwrap();
        assert_eq!(written, 2);
        assert_eq!(store.ids(), str_ids(&["b/2", "b/3"]));
        assert_eq!(store.count_prefix("b/"), 2);

        store.flush().unwrap().unwrap();
        assert_eq!(store.stats().tombstones, 0);
        assert_eq!(store.count(), 2);
        let mut reloaded = CompactStore::new(dir.path().join("prefix.dshvec"), false);
        assert!(reloaded.load().unwrap());
        assert_eq!(reloaded.ids(), str_ids(&["b/2", "b/3"]));
        assert_eq!(reloaded.count_prefix("b/"), 2);
    }

    #[test]
    fn replace_prefix_validation_is_atomic() {
        let dir = tempdir().unwrap();
        let mut store = open(dir.path(), "atomic.dshvec", false);
        store
            .upsert_batch(str_ids(&["a/1", "b/1"]), &[1.0, 0.0, 0.0, 1.0], 2)
            .unwrap();
        let before = store.ids();

        // Replacement id outside the prefix.
        let error = store
            .replace_prefix("a/", str_ids(&["b/2"]), &[1.0, 0.0], 2)
            .unwrap_err();
        assert!(error.to_string().contains("prefix"), "{error}");
        assert_eq!(store.ids(), before);

        // Flat vector length mismatch.
        let error = store
            .replace_prefix("a/", str_ids(&["a/2"]), &[1.0], 2)
            .unwrap_err();
        assert!(error.to_string().contains("flat_vectors"), "{error}");
        assert_eq!(store.ids(), before);

        // Non-finite replacement vector.
        let error = store
            .replace_prefix("a/", str_ids(&["a/2"]), &[f32::NAN, 0.0], 2)
            .unwrap_err();
        assert!(error.to_string().contains("NaN"), "{error}");
        assert_eq!(store.ids(), before);

        // Dimension mismatch is rejected before deletion.
        let error = store
            .replace_prefix("a/", str_ids(&["a/2"]), &[1.0, 0.0, 0.0], 3)
            .unwrap_err();
        assert!(error.to_string().contains("dimension"), "{error}");
        assert_eq!(store.ids(), before);
        assert_eq!(store.count(), 2);

        // A valid replacement removes only the prefix block.
        assert_eq!(
            store
                .replace_prefix("a/", str_ids(&["a/2"]), &[0.0, 1.0], 2)
                .unwrap(),
            1
        );
        assert_eq!(store.ids(), str_ids(&["b/1", "a/2"]));
    }

    #[test]
    fn reloads_external_changes_when_clean() {
        let dir = tempdir().unwrap();
        let path = dir.path().join("reload.dshvec");
        let mut first = CompactStore::new(path.clone(), false);
        first.load().unwrap();
        first
            .upsert_batch(str_ids(&["first"]), &[1.0, 0.0], 2)
            .unwrap();
        first.flush().unwrap().unwrap();
        assert!(!first.load().unwrap(), "unchanged file must not reload");

        let mut second = CompactStore::new(path.clone(), false);
        second.load().unwrap();
        second
            .upsert_batch(str_ids(&["second"]), &[0.0, 1.0], 2)
            .unwrap();
        second.flush().unwrap().unwrap();

        assert_eq!(first.ids(), str_ids(&["first"]));
        assert!(first.load().unwrap());
        assert_eq!(first.ids(), str_ids(&["first", "second"]));
        assert_eq!(first.count(), 2);
    }

    #[test]
    fn detects_external_stamp_conflict() {
        let dir = tempdir().unwrap();
        let path = dir.path().join("stamp.dshvec");
        let mut first = CompactStore::new(path.clone(), false);
        first.load().unwrap();
        first
            .upsert_batch(str_ids(&["first"]), &[1.0, 0.0], 2)
            .unwrap();
        first.flush().unwrap().unwrap();

        let mut second = CompactStore::new(path.clone(), false);
        second.load().unwrap();
        second
            .upsert_batch(str_ids(&["external-with-a-much-longer-id"]), &[0.0, 1.0], 2)
            .unwrap();
        second.flush().unwrap().unwrap();

        first
            .upsert_batch(str_ids(&["local"]), &[0.5, 0.5], 2)
            .unwrap();
        let error = first.load().unwrap_err();
        assert!(
            error.to_string().contains("MEMORY_STORE_CHANGED:"),
            "{error}"
        );
        let error = first.flush().unwrap_err();
        assert!(
            error.to_string().contains("MEMORY_STORE_CHANGED:"),
            "{error}"
        );
        // The failed flush must not have overwritten the external writer.
        // The second writer loaded the original row and appended its own, so
        // the external file legitimately contains both ids.
        let mut reloaded = CompactStore::new(path, false);
        reloaded.load().unwrap();
        assert_eq!(
            reloaded.ids(),
            str_ids(&["first", "external-with-a-much-longer-id"])
        );
    }

    #[test]
    fn stats_reports_layout_and_disk_size() {
        let dir = tempdir().unwrap();
        let path = dir.path().join("stats.dshvec");
        let mut store = CompactStore::new(path.clone(), true);
        store.load().unwrap();
        store
            .upsert_batch(str_ids(&["a", "b"]), &[1.0, 0.0, 0.0, 1.0], 2)
            .unwrap();
        let before = store.stats();
        assert_eq!(before.count, 2);
        assert_eq!(before.dim, 2);
        assert!(before.quantized);
        assert_eq!(before.tombstones, 0);
        assert!(before.memory_bytes > 0);
        assert_eq!(before.disk_bytes, 0);
        assert!(before.load_ms >= 0.0);
        store.flush().unwrap().unwrap();
        let after = store.stats();
        assert_eq!(after.disk_bytes, fs::metadata(path).unwrap().len());
        assert_eq!(after.count, 2);
    }

    #[test]
    fn removing_last_row_resets_dimension_and_reclaims_tombstones() {
        let dir = tempdir().unwrap();
        let mut store = open(dir.path(), "empty-again.dshvec", false);
        store
            .upsert_batch(str_ids(&["a/1", "b/1"]), &[1.0, 0.0, 0.0, 1.0], 2)
            .unwrap();
        assert_eq!(store.remove_ids(&str_ids(&["a/1"])).unwrap(), 1);
        assert_eq!(store.stats().dim, 2);
        assert_eq!(store.stats().tombstones, 1);
        assert_eq!(store.remove_prefix("b/").unwrap(), 1);
        assert_eq!(store.count(), 0);
        assert_eq!(store.stats().dim, 0);
        assert_eq!(store.stats().tombstones, 0);
        // The next non-empty vector decides the new dimension.
        store
            .upsert_batch(str_ids(&["c"]), &[1.0, 0.0, 0.0], 3)
            .unwrap();
        assert_eq!(store.stats().dim, 3);
        assert_eq!(store.count(), 1);
    }

    #[test]
    fn clear_resets_dimension_and_allows_new_dim() {
        let dir = tempdir().unwrap();
        let mut store = open(dir.path(), "clear.dshvec", false);
        store.upsert_batch(str_ids(&["a"]), &[1.0, 0.0], 2).unwrap();
        store.clear();
        assert_eq!(store.count(), 0);
        assert_eq!(store.stats().dim, 0);
        assert_eq!(store.stats().tombstones, 0);
        assert!(store.ids().is_empty());
        store
            .upsert_batch(str_ids(&["b"]), &[1.0, 0.0, 0.0], 3)
            .unwrap();
        assert_eq!(store.stats().dim, 3);
        assert_eq!(store.count(), 1);
        store.flush().unwrap().unwrap();
        let mut reloaded = CompactStore::new(dir.path().join("clear.dshvec"), false);
        reloaded.load().unwrap();
        assert_eq!(reloaded.count(), 1);
        assert_eq!(reloaded.stats().dim, 3);
    }
}
