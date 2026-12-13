//! Bounded LRU gzip MVT tile cache with single-flight coalescing and
//! generation-based active query cancellation (`rusqlite` / DuckDB interrupt
//! handles).

use crate::local_media_protocol::FileIdentity;
use flate2::read::GzDecoder;
use flate2::write::GzEncoder;
use flate2::Compression;
use std::collections::hash_map::DefaultHasher;
use std::collections::{BTreeMap, HashMap};
use std::hash::{Hash, Hasher};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex, OnceLock};
use std::time::UNIX_EPOCH;

/// Default maximum total compressed bytes stored in the MVT tile LRU cache (64 MiB).
pub(super) const DEFAULT_TILE_CACHE_MAX_BYTES: usize = 64 * 1024 * 1024;
/// Default maximum number of tile entries stored in the MVT tile LRU cache.
pub(super) const DEFAULT_TILE_CACHE_MAX_ENTRIES: usize = 4096;
/// Safety upper bound when decompressing a cached gzip MVT payload (64 MiB).
/// Tiles whose raw PBF exceeds this threshold bypass gzip caching and are
/// served directly as raw bytes so gzip and non-gzip transports behave identically.
pub(super) const MAX_DECOMPRESSED_MVT_BYTES: u64 = 64 * 1024 * 1024;
/// Maximum supported viewport generation counter (JavaScript `Number.MAX_SAFE_INTEGER`),
/// shared by both `cancel_local_vector_tiles` and `local-vector://` `gen=` URLs.
pub(crate) const MAX_GENERATION: u64 = (1u64 << 53) - 1;
/// Per-entry fixed accounting overhead (key metadata + map nodes) so empty tiles
/// also count toward the byte budget.
const ENTRY_OVERHEAD_BYTES: usize = 128;

/// Error returned while rendering or fetching a local vector tile.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum TileQueryError {
    /// The viewport generation advanced and interrupted/superseded this query.
    Cancelled,
    /// Query or encoding failed with a human-readable error message.
    Failed(String),
}

impl TileQueryError {
    pub(crate) fn into_message(self) -> String {
        match self {
            Self::Cancelled => "Local vector tile query was cancelled".to_string(),
            Self::Failed(msg) => msg,
        }
    }
}

impl From<String> for TileQueryError {
    fn from(message: String) -> Self {
        Self::Failed(message)
    }
}

// ---------------------------------------------------------------------------
// Generation-based query cancellation registry
// ---------------------------------------------------------------------------

struct ActiveQueryEntry {
    generation: u64,
    cancelled: Arc<AtomicBool>,
    /// Coordinates interrupt invocation with [`ActiveTileQueryGuard::drop`] so a
    /// stale callback can never fire on a pooled/thread-local connection after
    /// the query has finished and released that connection.
    finished: Arc<Mutex<bool>>,
    interrupt: Box<dyn Fn(&Arc<Mutex<bool>>) + Send + Sync>,
}

/// Tracks active SQLite/DuckDB tile queries tagged by viewport generation so
/// advancing the generation immediately interrupts stale in-flight queries.
pub(crate) struct VectorTileCancelRegistry {
    current_generation: AtomicU64,
    next_query_id: AtomicU64,
    active: Mutex<HashMap<u64, ActiveQueryEntry>>,
}

impl Default for VectorTileCancelRegistry {
    fn default() -> Self {
        Self::new()
    }
}

impl VectorTileCancelRegistry {
    pub(crate) fn new() -> Self {
        Self {
            current_generation: AtomicU64::new(0),
            next_query_id: AtomicU64::new(1),
            active: Mutex::new(HashMap::new()),
        }
    }

    /// Return the current viewport generation.
    #[cfg(test)]
    pub(crate) fn current_generation(&self) -> u64 {
        self.current_generation.load(Ordering::SeqCst)
    }

    /// Advance the viewport generation monotonically (saturating at
    /// [`MAX_GENERATION`] so it never wraps or panics) and interrupt every
    /// active query belonging to an older generation.
    pub(crate) fn advance_generation(&self, target: Option<u64>) -> u64 {
        let effective = match target {
            Some(gen) => {
                let clamped = gen.min(MAX_GENERATION);
                let prev = self.current_generation.fetch_max(clamped, Ordering::SeqCst);
                prev.max(clamped)
            }
            None => loop {
                let cur = self.current_generation.load(Ordering::SeqCst);
                let next = cur.saturating_add(1).min(MAX_GENERATION);
                if self
                    .current_generation
                    .compare_exchange_weak(cur, next, Ordering::SeqCst, Ordering::SeqCst)
                    .is_ok()
                {
                    break next;
                }
            },
        };

        let stale: Vec<ActiveQueryEntry> = {
            let mut guard = self
                .active
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            let stale_ids: Vec<u64> = guard
                .iter()
                .filter(|(_, entry)| entry.generation < effective)
                .map(|(&id, _)| id)
                .collect();
            stale_ids
                .into_iter()
                .filter_map(|id| guard.remove(&id))
                .collect()
        };

        // Invoke interrupt callbacks strictly outside the registry lock, but
        // synchronized with each query's `finished` mutex so a retired guard
        // can never receive a delayed interrupt on a reused connection.
        for entry in stale {
            let finished = entry
                .finished
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            if !*finished {
                entry.cancelled.store(true, Ordering::SeqCst);
                (entry.interrupt)(&entry.finished);
            }
        }

        effective
    }

    /// Bind an incoming tile request's optional `gen` query parameter to an
    /// active generation, advancing the registry when `requested_gen` is newer
    /// and rejecting immediately when it is already stale.
    pub(crate) fn bind_request_generation(
        &self,
        requested_gen: Option<u64>,
    ) -> Result<u64, TileQueryError> {
        if let Some(gen) = requested_gen {
            if gen > MAX_GENERATION {
                return Err(TileQueryError::Failed(
                    "Invalid gen query parameter: exceeds maximum supported generation".to_string(),
                ));
            }
            let current = self.current_generation.load(Ordering::SeqCst);
            if gen < current {
                return Err(TileQueryError::Cancelled);
            }
            if gen > current {
                self.advance_generation(Some(gen));
            }
            Ok(gen)
        } else {
            Ok(self.current_generation.load(Ordering::SeqCst))
        }
    }

    pub(crate) fn is_stale(&self, generation: u64) -> bool {
        generation < self.current_generation.load(Ordering::SeqCst)
    }

    /// Register a simple one-shot interrupt callback for an in-flight query.
    pub(crate) fn register_interrupt(
        &self,
        generation: u64,
        interrupt: impl Fn() + Send + Sync + 'static,
    ) -> Result<ActiveTileQueryGuard<'_>, TileQueryError> {
        self.register_interrupt_with_state(generation, move |_finished| interrupt())
    }

    /// Register an interrupt callback that also receives the query's `finished`
    /// mutex handle (already locked during the synchronous invocation), allowing
    /// backends like DuckDB to safely pulse follow-up interrupts only while
    /// `*finished == false`.
    pub(crate) fn register_interrupt_with_state(
        &self,
        generation: u64,
        interrupt: impl Fn(&Arc<Mutex<bool>>) + Send + Sync + 'static,
    ) -> Result<ActiveTileQueryGuard<'_>, TileQueryError> {
        let query_id = self.next_query_id.fetch_add(1, Ordering::Relaxed);
        let cancelled = Arc::new(AtomicBool::new(false));
        let finished = Arc::new(Mutex::new(false));
        {
            let mut guard = self
                .active
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            if generation < self.current_generation.load(Ordering::SeqCst) {
                return Err(TileQueryError::Cancelled);
            }
            guard.insert(
                query_id,
                ActiveQueryEntry {
                    generation,
                    cancelled: Arc::clone(&cancelled),
                    finished: Arc::clone(&finished),
                    interrupt: Box::new(interrupt),
                },
            );
        }
        Ok(ActiveTileQueryGuard {
            registry: self,
            query_id,
            cancelled,
            finished,
        })
    }

    #[cfg(test)]
    pub(super) fn active_count(&self) -> usize {
        self.active
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .len()
    }
}

/// Borrowed cancellation context passed through tile rendering backends.
#[derive(Clone, Copy)]
pub(crate) struct TileCancelContext<'a> {
    pub(crate) registry: &'a VectorTileCancelRegistry,
    pub(crate) generation: u64,
}

impl<'a> TileCancelContext<'a> {
    pub(crate) fn is_stale(&self) -> bool {
        self.registry.is_stale(self.generation)
    }

    pub(crate) fn register_interrupt(
        &self,
        interrupt: impl Fn() + Send + Sync + 'static,
    ) -> Result<ActiveTileQueryGuard<'a>, TileQueryError> {
        self.registry.register_interrupt(self.generation, interrupt)
    }

    #[cfg(feature = "native-duckdb")]
    pub(crate) fn register_interrupt_with_state(
        &self,
        interrupt: impl Fn(&Arc<Mutex<bool>>) + Send + Sync + 'static,
    ) -> Result<ActiveTileQueryGuard<'a>, TileQueryError> {
        self.registry
            .register_interrupt_with_state(self.generation, interrupt)
    }
}

/// RAII guard that marks a query finished under its `finished` mutex and removes
/// it from the active registry BEFORE any pooled/thread-local connection is
/// reused, preventing delayed stale interrupts from aborting successor queries.
pub(crate) struct ActiveTileQueryGuard<'a> {
    registry: &'a VectorTileCancelRegistry,
    query_id: u64,
    cancelled: Arc<AtomicBool>,
    finished: Arc<Mutex<bool>>,
}

impl ActiveTileQueryGuard<'_> {
    pub(crate) fn is_cancelled(&self) -> bool {
        self.cancelled.load(Ordering::Acquire)
    }
}

impl Drop for ActiveTileQueryGuard<'_> {
    fn drop(&mut self) {
        // Wait for any in-flight synchronous interrupt callback to finish and
        // seal `finished = true` before releasing the underlying DB connection.
        {
            let mut finished = self
                .finished
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            *finished = true;
        }
        let mut guard = self
            .registry
            .active
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        guard.remove(&self.query_id);
    }
}

static GLOBAL_CANCEL_REGISTRY: OnceLock<VectorTileCancelRegistry> = OnceLock::new();

pub(crate) fn global_cancel_registry() -> &'static VectorTileCancelRegistry {
    GLOBAL_CANCEL_REGISTRY.get_or_init(VectorTileCancelRegistry::default)
}

// ---------------------------------------------------------------------------
// File identity, cache key, and gzip tile representation
// ---------------------------------------------------------------------------

/// Filesystem identity used in the tile cache key so editing or replacing a
/// dataset (including SQLite `-wal` or Shapefile sidecars) automatically
/// invalidates cached tiles.
#[derive(Clone, Copy, Debug, Hash, PartialEq, Eq)]
pub(super) struct TileFileIdentity {
    primary: FileIdentity,
    sidecar_hash: u64,
}

impl TileFileIdentity {
    pub(super) fn from_path(canonical: &Path) -> Result<Self, String> {
        let ext = canonical.extension().and_then(|e| e.to_str()).unwrap_or("");
        let primary = if ext.eq_ignore_ascii_case("gpkg") {
            FileIdentity::from_sqlite_path(canonical, "GeoPackage")?
        } else {
            let meta = std::fs::symlink_metadata(canonical)
                .map_err(|error| format!("Could not inspect local vector file: {error}"))?;
            if meta.file_type().is_symlink() || !meta.is_file() {
                return Err("Local vector path is not a regular file".to_string());
            }
            FileIdentity::from_metadata(&meta)
        };

        let sidecar_hash = if ext.eq_ignore_ascii_case("shp") {
            let mut hasher = DefaultHasher::new();
            for sidecar_ext in ["dbf", "shx", "prj", "cpg", "DBF", "SHX", "PRJ"] {
                let candidate = canonical.with_extension(sidecar_ext);
                if let Ok(meta) = std::fs::metadata(&candidate) {
                    sidecar_ext.hash(&mut hasher);
                    meta.len().hash(&mut hasher);
                    let mtime_ns = meta
                        .modified()
                        .ok()
                        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                        .map(|d| d.as_nanos())
                        .unwrap_or(0);
                    mtime_ns.hash(&mut hasher);
                }
            }
            hasher.finish()
        } else {
            0
        };

        Ok(Self {
            primary,
            sidecar_hash,
        })
    }
}

/// Cache key uniquely identifying one rendered MVT tile for a given dataset version.
#[derive(Clone, Debug, Hash, PartialEq, Eq)]
pub(super) struct VectorTileCacheKey {
    pub(super) canonical_path: PathBuf,
    pub(super) file_identity: TileFileIdentity,
    pub(super) layer: Option<String>,
    pub(super) override_crs: Option<String>,
    pub(super) z: u32,
    pub(super) x: u32,
    pub(super) y: u32,
}

/// Rendered MVT tile payload: empty (HTTP 204), gzip-compressed for compact LRU
/// caching, or raw uncached bytes when a single rendered tile exceeds
/// [`MAX_DECOMPRESSED_MVT_BYTES`].
#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) enum CachedVectorTile {
    Empty,
    Gzipped(Arc<[u8]>),
    RawUncached(Arc<[u8]>),
}

impl CachedVectorTile {
    pub(super) fn from_raw_pbf(pbf: Option<Vec<u8>>) -> Result<Self, String> {
        let Some(raw) = pbf else {
            return Ok(Self::Empty);
        };
        if raw.is_empty() {
            return Ok(Self::Empty);
        }
        // Keep the decompression guard for gzipped cache entries, and bypass
        // gzip caching for oversized raw tiles so gzip and non-gzip transports
        // serve them consistently rather than failing only on decompression.
        if raw.len() as u64 > MAX_DECOMPRESSED_MVT_BYTES {
            return Ok(Self::RawUncached(Arc::from(raw.into_boxed_slice())));
        }
        let mut encoder = GzEncoder::new(Vec::with_capacity(raw.len() / 2), Compression::fast());
        encoder
            .write_all(&raw)
            .map_err(|error| format!("Could not gzip-compress MVT tile: {error}"))?;
        let compressed = encoder
            .finish()
            .map_err(|error| format!("Could not finalize gzip MVT tile: {error}"))?;
        Ok(Self::Gzipped(Arc::from(compressed.into_boxed_slice())))
    }

    pub(super) fn is_cacheable(&self) -> bool {
        !matches!(self, Self::RawUncached(_))
    }

    pub(super) fn gzip_bytes(&self) -> Option<&[u8]> {
        match self {
            Self::Gzipped(bytes) => Some(bytes.as_ref()),
            Self::Empty | Self::RawUncached(_) => None,
        }
    }

    pub(super) fn decompress(&self) -> Result<Option<Vec<u8>>, String> {
        match self {
            Self::Empty => Ok(None),
            Self::RawUncached(raw) => Ok(Some(raw.to_vec())),
            Self::Gzipped(compressed) => {
                let decoder = GzDecoder::new(compressed.as_ref());
                let mut out = Vec::with_capacity(compressed.len().saturating_mul(2));
                decoder
                    .take(MAX_DECOMPRESSED_MVT_BYTES + 1)
                    .read_to_end(&mut out)
                    .map_err(|error| format!("Could not decompress cached MVT tile: {error}"))?;
                if out.len() as u64 > MAX_DECOMPRESSED_MVT_BYTES {
                    return Err("Decompressed cached MVT tile exceeds size limit".to_string());
                }
                Ok(Some(out))
            }
        }
    }

    pub(super) fn approx_bytes(&self) -> usize {
        match self {
            Self::Empty => ENTRY_OVERHEAD_BYTES,
            Self::Gzipped(bytes) | Self::RawUncached(bytes) => {
                ENTRY_OVERHEAD_BYTES.saturating_add(bytes.len())
            }
        }
    }
}

// ---------------------------------------------------------------------------
// Bounded LRU tile cache with single-flight coalescing
// ---------------------------------------------------------------------------

struct CacheEntry {
    tile: CachedVectorTile,
    size_bytes: usize,
    tick: u64,
}

struct InFlightSlot {
    result: Mutex<Option<Result<CachedVectorTile, TileQueryError>>>,
    condvar: Condvar,
}

impl InFlightSlot {
    fn new() -> Self {
        Self {
            result: Mutex::new(None),
            condvar: Condvar::new(),
        }
    }

    fn complete(&self, outcome: Result<CachedVectorTile, TileQueryError>) {
        let mut guard = self
            .result
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if guard.is_none() {
            *guard = Some(outcome);
            self.condvar.notify_all();
        }
    }

    fn wait(&self) -> Result<CachedVectorTile, TileQueryError> {
        let mut guard = self
            .result
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        loop {
            if let Some(outcome) = guard.as_ref() {
                return outcome.clone();
            }
            guard = self
                .condvar
                .wait(guard)
                .unwrap_or_else(|poisoned| poisoned.into_inner());
        }
    }
}

struct CacheState {
    entries: HashMap<VectorTileCacheKey, CacheEntry>,
    lru_order: BTreeMap<u64, VectorTileCacheKey>,
    in_flight: HashMap<VectorTileCacheKey, Arc<InFlightSlot>>,
    total_bytes: usize,
    next_tick: u64,
}

impl CacheState {
    fn new() -> Self {
        Self {
            entries: HashMap::new(),
            lru_order: BTreeMap::new(),
            in_flight: HashMap::new(),
            total_bytes: 0,
            next_tick: 1,
        }
    }

    fn alloc_tick(&mut self) -> u64 {
        let tick = self.next_tick;
        self.next_tick = self.next_tick.wrapping_add(1);
        tick
    }

    fn get_and_touch(&mut self, key: &VectorTileCacheKey) -> Option<CachedVectorTile> {
        let old_tick = self.entries.get(key)?.tick;
        let new_tick = self.alloc_tick();
        self.lru_order.remove(&old_tick);
        let entry = self.entries.get_mut(key)?;
        entry.tick = new_tick;
        let tile = entry.tile.clone();
        self.lru_order.insert(new_tick, key.clone());
        Some(tile)
    }

    fn insert_bounded(
        &mut self,
        key: VectorTileCacheKey,
        tile: CachedVectorTile,
        max_bytes: usize,
        max_entries: usize,
    ) {
        if !tile.is_cacheable() {
            return;
        }
        let size_bytes = tile.approx_bytes();
        if size_bytes > max_bytes || max_entries == 0 {
            return;
        }
        if let Some(existing) = self.entries.remove(&key) {
            self.lru_order.remove(&existing.tick);
            self.total_bytes = self.total_bytes.saturating_sub(existing.size_bytes);
        }
        while self.entries.len() >= max_entries
            || self.total_bytes.saturating_add(size_bytes) > max_bytes
        {
            let Some((_, oldest_key)) = self.lru_order.pop_first() else {
                break;
            };
            if let Some(evicted) = self.entries.remove(&oldest_key) {
                self.total_bytes = self.total_bytes.saturating_sub(evicted.size_bytes);
            }
        }
        let tick = self.alloc_tick();
        self.total_bytes = self.total_bytes.saturating_add(size_bytes);
        self.lru_order.insert(tick, key.clone());
        self.entries.insert(
            key,
            CacheEntry {
                tile,
                size_bytes,
                tick,
            },
        );
    }

    fn invalidate_path(&mut self, path: &Path) {
        let matching: Vec<VectorTileCacheKey> = self
            .entries
            .keys()
            .filter(|k| k.canonical_path == path)
            .cloned()
            .collect();
        for key in matching {
            if let Some(removed) = self.entries.remove(&key) {
                self.lru_order.remove(&removed.tick);
                self.total_bytes = self.total_bytes.saturating_sub(removed.size_bytes);
            }
        }
    }
}

struct InFlightLeaderGuard<'a> {
    cache: &'a VectorTileCache,
    key: VectorTileCacheKey,
    slot: Arc<InFlightSlot>,
    completed: bool,
}

impl<'a> InFlightLeaderGuard<'a> {
    fn finish(mut self, outcome: Result<CachedVectorTile, TileQueryError>) {
        self.completed = true;
        {
            let mut state = self
                .cache
                .state
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            if let Ok(ref tile) = outcome {
                state.insert_bounded(
                    self.key.clone(),
                    tile.clone(),
                    self.cache.max_bytes,
                    self.cache.max_entries,
                );
            }
            if state
                .in_flight
                .get(&self.key)
                .is_some_and(|existing| Arc::ptr_eq(existing, &self.slot))
            {
                state.in_flight.remove(&self.key);
            }
        }
        self.slot.complete(outcome);
    }
}

impl Drop for InFlightLeaderGuard<'_> {
    fn drop(&mut self) {
        if self.completed {
            return;
        }
        {
            let mut state = self
                .cache
                .state
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            if state
                .in_flight
                .get(&self.key)
                .is_some_and(|existing| Arc::ptr_eq(existing, &self.slot))
            {
                state.in_flight.remove(&self.key);
            }
        }
        self.slot.complete(Err(TileQueryError::Failed(
            "Tile render aborted unexpectedly".to_string(),
        )));
    }
}

/// Bounded-byte, bounded-entry LRU cache storing gzip-compressed MVT tiles with
/// single-flight coalescing so concurrent requests for the same tile execute at
/// most one database query.
pub(super) struct VectorTileCache {
    max_bytes: usize,
    max_entries: usize,
    state: Mutex<CacheState>,
}

impl Default for VectorTileCache {
    fn default() -> Self {
        Self::with_limits(DEFAULT_TILE_CACHE_MAX_BYTES, DEFAULT_TILE_CACHE_MAX_ENTRIES)
    }
}

impl VectorTileCache {
    pub(super) fn with_limits(max_bytes: usize, max_entries: usize) -> Self {
        Self {
            max_bytes,
            max_entries,
            state: Mutex::new(CacheState::new()),
        }
    }

    pub(super) fn get_or_render<F>(
        &self,
        key: VectorTileCacheKey,
        cancel_ctx: Option<TileCancelContext<'_>>,
        mut render: F,
    ) -> Result<CachedVectorTile, TileQueryError>
    where
        F: FnMut() -> Result<Option<Vec<u8>>, TileQueryError>,
    {
        for _attempt in 0..8 {
            if cancel_ctx.is_some_and(|ctx| ctx.is_stale()) {
                return Err(TileQueryError::Cancelled);
            }

            enum Action {
                Hit(CachedVectorTile),
                Follow(Arc<InFlightSlot>),
                Lead(Arc<InFlightSlot>),
            }

            let action = {
                let mut state = self
                    .state
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner());
                if let Some(hit) = state.get_and_touch(&key) {
                    Action::Hit(hit)
                } else if let Some(slot) = state.in_flight.get(&key) {
                    Action::Follow(Arc::clone(slot))
                } else {
                    let slot = Arc::new(InFlightSlot::new());
                    state.in_flight.insert(key.clone(), Arc::clone(&slot));
                    Action::Lead(slot)
                }
            };

            match action {
                Action::Hit(tile) => return Ok(tile),
                Action::Follow(slot) => match slot.wait() {
                    Ok(tile) => return Ok(tile),
                    Err(TileQueryError::Cancelled)
                        if cancel_ctx.is_none_or(|ctx| !ctx.is_stale()) =>
                    {
                        // The previous leader belonged to a superseded viewport
                        // generation, while this request is still current; retry.
                        continue;
                    }
                    Err(err) => return Err(err),
                },
                Action::Lead(slot) => {
                    let guard = InFlightLeaderGuard {
                        cache: self,
                        key: key.clone(),
                        slot,
                        completed: false,
                    };
                    let outcome = match render() {
                        Ok(raw) => {
                            CachedVectorTile::from_raw_pbf(raw).map_err(TileQueryError::Failed)
                        }
                        Err(err) => Err(err),
                    };
                    guard.finish(outcome.clone());
                    return outcome;
                }
            }
        }
        Err(TileQueryError::Cancelled)
    }

    pub(super) fn invalidate_path(&self, path: &Path) {
        let mut state = self
            .state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        state.invalidate_path(path);
    }

    #[cfg(test)]
    pub(super) fn entry_count(&self) -> usize {
        self.state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .entries
            .len()
    }

    #[cfg(test)]
    pub(super) fn total_bytes(&self) -> usize {
        self.state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .total_bytes
    }
}

static GLOBAL_TILE_CACHE: OnceLock<VectorTileCache> = OnceLock::new();

pub(super) fn global_tile_cache() -> &'static VectorTileCache {
    GLOBAL_TILE_CACHE.get_or_init(VectorTileCache::default)
}

pub(crate) fn invalidate_tile_cache_for_path(path: &Path) {
    if let Some(cache) = GLOBAL_TILE_CACHE.get() {
        cache.invalidate_path(path);
    }
}
