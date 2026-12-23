pub mod compact;
pub mod store;
pub mod text;

#[cfg(feature = "addon")]
mod addon {
    use crate::{compact, store, text};
    use napi_derive::napi;

    #[napi(object)]
    pub struct Vector {
        pub kind: u32,
        pub dense: napi::bindgen_prelude::Float64Array,
        pub keys: Vec<Vec<u16>>,
        pub values: Vec<f64>,
        pub norm: f64,
    }

    #[napi(object)]
    pub struct Row {
        pub key: Vec<u16>,
        pub json: String,
        pub vector: Vector,
    }

    #[napi(object)]
    pub struct Hit {
        pub json: String,
        pub score: f64,
    }

    #[napi(object)]
    pub struct SearchResult {
        pub hits: Vec<Hit>,
        pub needs_js_sort: bool,
    }

    #[napi(object)]
    pub struct Written {
        pub bytes: f64,
        pub bak: Option<String>,
        pub tmp: String,
    }

    #[napi(object)]
    pub struct CompactHit {
        pub id: String,
        pub score: f64,
    }

    #[napi(object)]
    pub struct CompactStats {
        pub count: u32,
        pub dim: u32,
        pub quantized: bool,
        pub tombstones: u32,
        pub memory_bytes: f64,
        pub disk_bytes: f64,
        pub load_ms: f64,
    }

    fn error(e: std::io::Error) -> napi::Error {
        napi::Error::from_reason(e.to_string())
    }
    fn vector(v: Vector) -> napi::Result<store::Vector> {
        if v.keys.len() != v.values.len() {
            return Err(napi::Error::from_reason(
                "Sparse keys/values length mismatch",
            ));
        }
        Ok(match v.kind {
            1 => store::Vector::Dense(v.dense.to_vec()),
            2 => store::Vector::sparse(v.keys.into_iter().zip(v.values).collect(), v.norm),
            _ => store::Vector::Other,
        })
    }
    fn row(r: Row) -> napi::Result<store::Row> {
        Ok(store::Row {
            key: r.key,
            json: r.json,
            vector: vector(r.vector)?,
        })
    }

    #[napi]
    pub struct MemoryStore {
        inner: store::Store,
    }

    #[napi]
    impl MemoryStore {
        #[napi(constructor)]
        pub fn new(file: String) -> Self {
            Self {
                inner: store::Store::new(file.into()),
            }
        }
        #[napi]
        pub fn load(&mut self) -> napi::Result<Option<String>> {
            self.inner.load().map_err(error)
        }
        #[napi]
        pub fn hydrate(&mut self, rows: Vec<Row>) -> napi::Result<()> {
            self.inner
                .hydrate(rows.into_iter().map(row).collect::<napi::Result<_>>()?)
                .map_err(error)
        }
        #[napi]
        pub fn upsert(&mut self, value: Row) -> napi::Result<()> {
            self.inner.upsert(row(value)?).map_err(error)
        }
        #[napi]
        pub fn remove_prefix(&mut self, prefix: Vec<u16>, exact: bool) -> napi::Result<u32> {
            self.inner
                .remove_prefix(&prefix, exact)
                .map(|n| n as u32)
                .map_err(error)
        }
        #[napi]
        pub fn replace_prefix(&mut self, prefix: Vec<u16>, rows: Vec<Row>) -> napi::Result<()> {
            self.inner
                .replace_prefix(
                    &prefix,
                    rows.into_iter().map(row).collect::<napi::Result<_>>()?,
                )
                .map_err(error)
        }
        #[napi]
        pub fn count_prefix(&self, prefix: Vec<u16>) -> u32 {
            self.inner.count_prefix(&prefix) as u32
        }
        #[napi]
        pub fn ids(&self) -> Vec<Vec<u16>> {
            self.inner.ids()
        }
        #[napi]
        pub fn rows(&self) -> Vec<String> {
            self.inner.rows()
        }
        #[napi]
        pub fn count(&self) -> u32 {
            self.inner.count() as u32
        }
        #[napi]
        pub fn search(&self, query: Vector, k: u32) -> napi::Result<SearchResult> {
            let result = self.inner.search(&vector(query)?, k as usize);
            Ok(SearchResult {
                needs_js_sort: result.needs_js_sort,
                hits: result
                    .hits
                    .into_iter()
                    .map(|h| Hit {
                        json: h.json,
                        score: h.score,
                    })
                    .collect(),
            })
        }
        #[napi]
        pub fn flush(&mut self) -> napi::Result<Option<Written>> {
            Ok(self.inner.flush().map_err(error)?.map(|r| Written {
                bytes: r.bytes as f64,
                bak: r.bak.map(|p| p.to_string_lossy().into_owned()),
                tmp: r.tmp.to_string_lossy().into_owned(),
            }))
        }
        #[napi]
        pub fn discard(&mut self) {
            self.inner.discard();
        }
    }

    /// Node-API facade over [`compact::CompactStore`].
    #[napi]
    pub struct CompactVectorIndex {
        inner: compact::CompactStore,
    }

    #[napi]
    impl CompactVectorIndex {
        #[napi(constructor)]
        pub fn new(file: String, quantized: Option<bool>) -> Self {
            Self {
                inner: compact::CompactStore::new(file.into(), quantized.unwrap_or(false)),
            }
        }

        #[napi]
        pub fn load(&mut self) -> napi::Result<bool> {
            self.inner.load().map_err(error)
        }

        #[napi]
        pub fn upsert_batch(
            &mut self,
            ids: Vec<String>,
            flat_vectors: napi::bindgen_prelude::Float32Array,
            dim: u32,
        ) -> napi::Result<u32> {
            self.inner
                .upsert_batch(ids, flat_vectors.as_ref(), dim as usize)
                .map(|n| n as u32)
                .map_err(error)
        }

        #[napi]
        pub fn remove_ids(&mut self, ids: Vec<String>) -> napi::Result<u32> {
            self.inner.remove_ids(&ids).map(|n| n as u32).map_err(error)
        }

        #[napi]
        pub fn remove_prefix(&mut self, prefix: String) -> napi::Result<u32> {
            self.inner
                .remove_prefix(&prefix)
                .map(|n| n as u32)
                .map_err(error)
        }

        #[napi]
        pub fn replace_prefix(
            &mut self,
            prefix: String,
            ids: Vec<String>,
            flat_vectors: napi::bindgen_prelude::Float32Array,
            dim: u32,
        ) -> napi::Result<u32> {
            self.inner
                .replace_prefix(&prefix, ids, flat_vectors.as_ref(), dim as usize)
                .map(|n| n as u32)
                .map_err(error)
        }

        #[napi]
        pub fn count_prefix(&self, prefix: String) -> u32 {
            self.inner.count_prefix(&prefix) as u32
        }

        #[napi]
        pub fn ids(&self) -> Vec<String> {
            self.inner.ids()
        }

        #[napi]
        pub fn count(&self) -> u32 {
            self.inner.count() as u32
        }

        #[napi]
        pub fn clear(&mut self) {
            self.inner.clear();
        }

        #[napi]
        pub fn search(
            &self,
            query: napi::bindgen_prelude::Float32Array,
            k: u32,
            allowed_ids: Option<Vec<String>>,
            mmr_lambda: Option<f64>,
        ) -> napi::Result<Vec<CompactHit>> {
            let hits = self
                .inner
                .search(
                    query.as_ref(),
                    k as usize,
                    allowed_ids.as_deref(),
                    mmr_lambda,
                )
                .map_err(error)?;
            Ok(hits
                .into_iter()
                .map(|hit| CompactHit {
                    id: hit.id,
                    score: hit.score,
                })
                .collect())
        }

        #[napi]
        pub fn stats(&self) -> CompactStats {
            let stats = self.inner.stats();
            CompactStats {
                count: stats.count as u32,
                dim: stats.dim as u32,
                quantized: stats.quantized,
                tombstones: stats.tombstones as u32,
                memory_bytes: stats.memory_bytes as f64,
                disk_bytes: stats.disk_bytes as f64,
                load_ms: stats.load_ms,
            }
        }

        #[napi]
        pub fn flush(&mut self) -> napi::Result<Option<Written>> {
            Ok(self.inner.flush().map_err(error)?.map(|written| Written {
                bytes: written.bytes as f64,
                bak: written.bak.map(|path| path.to_string_lossy().into_owned()),
                tmp: written.tmp.to_string_lossy().into_owned(),
            }))
        }

        #[napi]
        pub fn discard(&mut self) {
            self.inner.discard();
        }
    }

    #[napi(object)]
    pub struct DuplicatePair {
        pub winner_index: u32,
        pub loser_index: u32,
        pub similarity: f64,
    }

    #[napi]
    pub fn tokenize_for_index_native(input: String) -> String {
        text::tokenize_for_index(&input)
    }

    #[napi]
    pub fn tokenize_batch_native(inputs: Vec<String>) -> Vec<String> {
        text::tokenize_batch(&inputs)
    }

    #[napi]
    pub fn build_fts_query_native(
        raw_query: String,
        mode_and: bool,
        max_terms: u32,
    ) -> Option<String> {
        text::build_fts_query(&raw_query, mode_and, max_terms as usize)
    }

    #[napi]
    pub fn token_hashes_f64_native(input: String) -> napi::bindgen_prelude::Float64Array {
        napi::bindgen_prelude::Float64Array::new(text::token_hashes_f64(&input))
    }

    #[napi]
    pub fn consolidate_duplicates_native(
        texts: Vec<String>,
        classes: Vec<String>,
        preclaimed: Vec<bool>,
        threshold: f64,
    ) -> Vec<DuplicatePair> {
        text::consolidate_duplicates(&texts, &classes, &preclaimed, threshold)
            .into_iter()
            .map(|p| DuplicatePair {
                winner_index: p.winner_index,
                loser_index: p.loser_index,
                similarity: p.similarity,
            })
            .collect()
    }

    #[napi]
    pub fn lexical_similarities_native(
        query: String,
        candidates: Vec<String>,
    ) -> napi::bindgen_prelude::Float64Array {
        napi::bindgen_prelude::Float64Array::new(text::lexical_similarities(&query, &candidates))
    }
}
