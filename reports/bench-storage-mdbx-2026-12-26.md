# Pi Pocket Storage Benchmark: Stock SQLite vs. Group-Commit SQLite vs. `libmdbx`

- **Date:** 2026-12-26 (UTC 2026-12-27T03:38–03:40Z)
- **Repo / Branch:** `BlankMauser/pi-pocket` (`pocket/cold-store` base, branch `feat/storage-mdbx-group-commit`)
- **Host:** Linux Ubuntu 24.04 VM, 4 vCPU, Node.js `v22.23.5`, `@earendil-works/pi-durable` `1.5.0`, `Mithril-mine/libmdbx` `v0.14.4-253-g7ef781eb` (`stable`, release `MDBX_DEBUG=0`)
- **Host load during suite:** `load1` ranged `0.70` → `3.53` (recorded per sample in raw JSONL)
- **Raw data:** `bench/results/2026-12-26/results.jsonl` (106 raw samples)
- **Verification:**
  - Official `@earendil-works/pi-durable` `createStorageConformance()`: **32/32 PASS** on `MdbxStorage`, **32/32 PASS** on `GroupCommitSqliteStorage`
  - End-to-end `PocketApp` restart, tool-call, 10-session concurrency, and SQLite→MDBX migration tests (`test/storage-e2e.test.ts`): **6/6 PASS**
  - `SIGKILL` crash durability (`Bench D`): **5/5 rounds, 110/110 ACKed commits survived, 0 lost** on both `sqlite-group` and `mdbx`

---

## Executive Summary

Stock Pi Pocket opens `pocket.sqlite` via `@earendil-works/pi-durable`'s `openNodeSqliteStorage` (`node:sqlite` `DatabaseSync` on the **Node.js main event-loop thread**, `PRAGMA synchronous = NORMAL`, serialized through a single `SerialOperationQueue`).

Under multi-session agent concurrency (`S = 25` concurrent sessions running real tool-call turns through `PocketApp`), two bottlenecks dominate:
1. **Main-thread event-loop stalls:** Stock `sqlite` (`synchronous = NORMAL`) freezes the Node.js event loop for **120 ms p99 / 181 ms max** during synchronous WAL writes and checkpoints. Enabling real per-commit crash durability (`sqlite-full`, `PRAGMA synchronous = FULL`) collapses stock throughput to **7.9 turns/s** with **699 ms p99 / 942 ms max** event-loop stalls (nearly 1 second freezes!).
2. **No concurrent write coalescing across `fdatasync`:** Because stock `DatabaseSync.exec("COMMIT")` blocks the main thread synchronously, other sessions cannot enqueue batches while an `fdatasync` is in flight.

Moving commits off the Node.js main thread with **async group commit** (coalescing all batches queued while `fdatasync` is running into one atomic durable transaction) transforms both engines:

| Backend | Durability | S=25 Turns/s | S=25 Turn p50 / p99 | S=25 Event-Loop Stall p99 / max | Coalescing (batches / syncs) | Disk (`S=25`) |
|---|---|---:|---:|---:|---:|---:|
| `sqlite` (stock) | WAL `NORMAL` (no per-commit fsync) | 40.3 | 614 / 756 ms | 120.4 / 180.6 ms | n/a | 5.32 MB |
| `sqlite-full` (stock + FULL) | WAL `FULL` (crash-safe) | 7.9 | 3161 / 4001 ms | 699.4 / 942.1 ms | n/a (1×) | 5.35 MB |
| **`sqlite-group`** (new) | **WAL `FULL` (crash-safe)** | **32.9** (**4.2×** vs `sqlite-full`) | **773 / 811 ms** | **11.8 / 35.6 ms** (**59×** lower p99) | **4.72×** (`897 / 190`) | 5.39 MB |
| **`mdbx`** (new) | **`MDBX_SYNC_DURABLE` (crash-safe)** | **36.2** (**4.6×** vs `sqlite-full`) | **680 / 737 ms** | **10.5 / 27.4 ms** (**66×** lower p99) | **4.69×** (`901 / 192`) | **4.21 MB** |
| **`mdbx-nometasync`** (new) | **`MDBX_NOMETASYNC`** (≈ WAL `NORMAL`) | **47.5** (**1.18×** vs stock `sqlite`) | **509 / 569 ms** | **11.4 / 26.3 ms** (**10.6×** lower p99) | **4.56×** (`899 / 197`) | **4.21 MB** |

**Key takeaways for Pi Pocket right now:**
- **`--storage mdbx` is the fastest fully crash-durable backend:** It achieves **4.6× the throughput** of durable stock SQLite (`sqlite-full`), cuts main-thread event-loop stalls by **66×** (`10.5 ms` vs `699.4 ms`), actually **beats stock `sqlite` (`NORMAL`) on S=25 turn p99 (`737 ms` vs `756 ms`) while giving full crash durability**, uses **21% less disk** (`4.21 MB` vs `5.32 MB`, no WAL/SHM files), and delivers **2×–6.9× faster point/head/document reads** (`5.4 µs` entry lookup, `9.3 µs` doc base read).
- **`--storage sqlite-group` is the zero-migration drop-in win:** Works directly on an existing `pocket.sqlite` file with no native addon build and no migration step, delivering **4.2× higher durable throughput** than `sqlite-full` and **59× lower event-loop p99 stalls** (`11.8 ms`).
- **Multi-process tail latency (`P = 8` writer processes):** `sqlite-full` suffers **738 ms p99 / 3,570 ms max** write stalls from SQLite WAL lock polling and checkpoint contention. `mdbx` eliminates the tail cliff completely (**65.8 ms p99 / 74.2 ms max** — **11.2× lower p99, 48× lower max**), using `mdbx.lck`'s kernel futex FIFO mutex.
- **Honest trade-off (`filtered task scan`):** `MdbxStorage.scanTasks` currently scans the `tasks` DBI in JS for multi-predicate filters (`kind + status + background`), taking `1,515 µs` on 300 tasks vs `62 µs` in SQLite. Adding a composite task-filter index DBI would close that gap if task counts grow large.
- **Default backend (`sqlite-group`) & ColdStore support:** `sqlite-group` is now the default backend for Pi Pocket. It exposes a worker-proxied `SqliteDatabase` serialized with Durable commits, so `ColdStore` (`PI_POCKET_COLD_STORE_URL`, 33/33 tests) works identically on `sqlite-group` with zero migration and zero native dependencies. Use `--storage sqlite` to fall back to the legacy main-thread `NORMAL` connection.
- **ColdStore note for `mdbx`:** `PI_POCKET_COLD_STORE_URL` currently accesses SQLite directly; when the optional `--storage mdbx` / `--storage mdbx-nometasync` backend is selected, cold-store is safely disabled with a startup log message.

---

## Quick Start: Using It on Pi Pocket

### Default: Off-thread group-commit SQLite (`sqlite-group`, default)
Uses your existing `pocket.sqlite` directly with `PRAGMA synchronous = FULL` + off-thread group commit + unblocked WAL reader + full `ColdStore` support:
```bash
pi-pocket
# Legacy fallback (main-thread WAL NORMAL):
pi-pocket --storage sqlite
```

### Optional: Native `libmdbx` (`mdbx` or `mdbx-nometasync`)
1. Build the native Node N-API addon (fetches and builds `Mithril-mine/libmdbx` `stable` release automatically if not already cached):
   ```bash
   ./native/mdbx-node/build.sh
   ```
2. Migrate your existing `pocket.sqlite` into `pocket.mdbx` (read-only on `pocket.sqlite`, leaves the original untouched as backup):
   ```bash
   node src/server/main.ts --migrate-to-mdbx --data ~/.pi-pocket
   ```
3. Launch Pi Pocket on `libmdbx`:
   ```bash
   # Full crash durability (recommended):
   pi-pocket --storage mdbx --data ~/.pi-pocket
   # Or comparable to SQLite NORMAL (data synced, meta page deferred):
   pi-pocket --storage mdbx-nometasync --data ~/.pi-pocket
   ```

---

## Detailed Benchmark Results

### Bench A — Official `@earendil-works/pi-durable` Storage Benchmarks

#### A1. Read Benchmarks (`TIMING_SCALE`: 1,000 entries, 300 tasks, 300 docs, replay tails 0–1024, 8-deep fork)

| Benchmark (`p50 µs` / `p99 µs`) | `sqlite` | `sqlite-full` | `sqlite-group` | `mdbx` | `mdbx-nometasync` |
|---|---:|---:|---:|---:|---:|
| Exact entry lookup | 11.5 / 57.3 | 15.4 / 63.9 | 11.1 / 228.0 | **5.4 / 45.2** | **5.2 / 16.5** |
| Entry page scan (100) | 267.2 / 534.0 | 287.7 / 849.6 | 272.2 / 2421.7 | 440.7 / 2690.3 | 411.9 / 1217.8 |
| Filtered task scan (50) | **62.2 / 137.6** | 66.3 / 250.3 | **55.7 / 191.4** | 1514.9 / 3858.2 | 1492.9 / 4007.3 |
| Exact document address among many | 35.8 / 98.7 | 32.8 / 91.2 | 32.3 / 169.6 | **12.0 / 61.2** | **11.6 / 33.8** |
| Document replay tail (0) | 64.4 / 145.3 | 57.9 / 258.8 | 53.4 / 292.5 | **9.3 / 47.1** | **9.2 / 19.1** |
| Document replay tail (16) | 152.1 / 397.1 | 116.6 / 322.8 | 129.4 / 1355.8 | 142.6 / 240.1 | **50.6 / 111.1** |
| Document replay tail (128) | 489.6 / 776.2 | 484.9 / 754.0 | 543.0 / 934.5 | **352.9 / 805.2** | 363.1 / 932.3 |
| Document replay tail (1024) | 3024.3 / 5024.7 | 3122.4 / 4427.4 | 3187.7 / 4299.2 | **2695.1 / 5124.6** | 2829.6 / 5943.5 |
| Ancient historical read (before base) | 487.6 / 1177.5 | 462.0 / 878.8 | 457.4 / 1158.8 | **349.1 / 884.5** | 355.8 / 932.2 |
| Recent historical read (after base) | 465.4 / 704.5 | 467.5 / 1695.7 | 447.4 / 826.0 | **349.8 / 1162.3** | 350.5 / 1073.1 |
| Fork-depth history scan (100) | **345.2 / 678.2** | 374.3 / 885.1 | 346.8 / 1053.4 | 417.6 / 1607.5 | 404.0 / 1269.2 |
| Fork-depth head lookup | 249.4 / 607.0 | 241.7 / 425.2 | 234.1 / 769.1 | **52.9 / 116.3** | **49.6 / 280.6** |

#### A2. Sequential Write Benchmarks & A3. Concurrent Burst Writes (`C = 16`, `C = 64`)

| Benchmark | `sqlite` (NORMAL) | `sqlite-full` (FULL) | `sqlite-group` (FULL) | `mdbx` (DURABLE) | `mdbx-nometasync` |
|---|---:|---:|---:|---:|---:|
| Seed `TIMING_SCALE` (~1,300 seq commits) | 464 ms (4.89 MB) | 9,168 ms (4.89 MB) | 10,368 ms (4.89 MB) | **7,600 ms (4.21 MB)** | **4,668 ms (4.21 MB)** |
| Commit 1 entry (p50 / p99 ms) | 0.09 / 0.21 | 7.06 / 8.33 | 7.75 / 19.31 | **5.81 / 9.27** | **3.06 / 6.59** |
| Commit 100 entries (p50 / p99 ms) | 1.86 / 3.12 | 8.73 / 11.83 | 10.02 / 18.11 | 11.27 / 12.99 | 8.69 / 10.55 |
| Commit mixed 4-record tx (p50 / p99 ms) | 0.34 / 0.60 | 7.11 / 8.19 | 7.29 / 8.52 | **6.79 / 10.98** | **3.94 / 8.80** |
| **Burst `C=16` concurrent commits** | 2,398/s (p99 28.1 ms) | 140/s (p99 122.7 ms) | **1,097/s** (p99 15.8 ms, `12/96` syncs) | **992/s** (p99 21.8 ms, `12/96` syncs) | **1,509/s** (p99 17.7 ms, `12/96` syncs) |
| **Burst `C=64` concurrent commits** | 4,004/s (p99 33.4 ms) | 145/s (p99 478.7 ms) | **3,059/s** (p99 30.6 ms, `12/384` syncs) | **3,001/s** (p99 26.3 ms, `12/384` syncs) | **4,662/s** (p99 15.5 ms, `12/384` syncs) |

---

### Bench B — Real `PocketApp` Multi-Session Agent Workload

Each session executes 3 real end-to-end turns through `PocketApp` + `Harness` + `artifact` tool call + model reply (~12–15 Durable commits per turn), while a background UI reader polls `conv.context()` every 5 ms and `perf_hooks.monitorEventLoopDelay({ resolution: 1 })` tracks main-thread stalls.

| Sessions | Backend | Wall (ms) | Turns/s | Turn p50 / p99 (ms) | Event-Loop Stall p99 / max (ms) | Syncs / Batches | Coalesce | `load1` |
|---:|---|---:|---:|---:|---:|---:|---:|---:|
| **S = 1** | `sqlite` | 218 | 13.7 | 72.5 / 72.5 | 18.3 / 21.0 | — | — | 1.13 |
| **S = 1** | `sqlite-full` | 519 | 5.8 | 175.1 / 175.1 | 79.5 / 80.9 | — | — | 1.13 |
| **S = 1** | `sqlite-group` | 529 | 5.7 | 178.0 / 178.0 | **4.2 / 5.7** | 42 / 45 | 1.07× | 1.13 |
| **S = 1** | `mdbx` | **488** | **6.1** | **164.4 / 164.4** | **4.7 / 5.4** | 42 / 45 | 1.07× | 1.13 |
| **S = 1** | `mdbx-nometasync` | 352 | 8.5 | 121.5 / 121.5 | **4.2 / 4.5** | 42 / 45 | 1.07× | 1.12 |
| **S = 10** | `sqlite` | 961 | 31.2 | 311.2 / 429.8 | 66.9 / 76.5 | — | — | 1.12 |
| **S = 10** | `sqlite-full` | 3,917 | 7.7 | 1276.2 / 1633.5 | 412.9 / 673.7 | — | — | 1.19 |
| **S = 10** | `sqlite-group` | 1,627 | 18.4 | 530.2 / 567.2 | **6.0 / 18.5** | 152 / 386 | 2.54× | 1.19 |
| **S = 10** | `mdbx` | **1,512** | **19.8** | **484.6 / 536.7** | **6.4 / 12.3** | 156 / 386 | 2.47× | 1.19 |
| **S = 10** | `mdbx-nometasync` | 1,220 | 24.6 | 425.1 / 491.8 | **6.3 / 16.2** | 141 / 378 | 2.68× | 1.17 |
| **S = 25** | `sqlite` | 1,859 | 40.3 | 614.3 / 756.1 | 120.4 / 180.6 | — | — | 1.17 |
| **S = 25** | `sqlite-full` | 9,489 | 7.9 | 3161.4 / 4000.5 | 699.4 / 942.1 | — | — | 1.30 |
| **S = 25** | `sqlite-group` | 2,280 | 32.9 | 773.3 / 811.1 | **11.8 / 35.6** | 190 / 897 | 4.72× | 1.27 |
| **S = 25** | `mdbx` | **2,073** | **36.2** | **680.1 / 736.8** | **10.5 / 27.4** | 192 / 901 | 4.69× | 1.27 |
| **S = 25** | `mdbx-nometasync` | **1,580** | **47.5** | **509.4 / 569.4** | **11.4 / 26.3** | 197 / 899 | 4.56× | 1.17 |

*Note on `conv.context()` UI reader metric:* `@earendil-works/pi-durable`'s `Conversation.context()` routes through `Harness.readOnLine()`, which intentionally places linearizable reads on `Writer`'s commit barrier. On `sqlite-full` at `S=25`, the 5 ms reader loop was starved by main-thread freezes (firing only 43 times across 9,489 ms — ~220 ms/tick), whereas on `mdbx` the event loop never stalled (55 ticks in 2,073 ms) and waited only on the `readOnLine` barrier. Direct lock-free reads (`Storage.entry`, `Storage.scanEntries`, `Storage.document`) bypass `readOnLine` and run in microseconds without blocking on writers.

---

### Bench C — Multi-Process Concurrent Writers + 2 Reader Processes

Independent Node.js processes (`P = 4` and `P = 8` writers × 100 transactions each, plus 2 concurrent reader processes scanning latest 50 rows continuously) against the same on-disk database:

| Writers | Engine | Write txn/s | Write p50 / p99 / max (ms) | Busy Retries / Errors | Reader Queries | Read p99 (µs) | `load1` |
|---:|---|---:|---:|---:|---:|---:|---:|
| **P = 4** | `sqlite-normal` | 484 | 0.03 / 0.16 / 10.7 | 0 / 0 | 14,241 | 85 | 1.17 |
| **P = 4** | `sqlite-full` | 123 | 6.02 / 17.13 / **1,441.5** | 0 / 0 | 97,694 | 208 | 1.40 |
| **P = 4** | **`mdbx`** | **134** | 21.09 / 33.42 / **35.7** | 0 / 0 | 29,212 | 745 | 1.40 |
| **P = 4** | **`mdbx-nometasync`** | **176** | 14.75 / 25.03 / **29.2** | 0 / 0 | 14,039 | 780 | 1.69 |
| **P = 8** | `sqlite-normal` | 564 | 0.05 / 11.54 / 24.6 | 0 / 0 | 4,874 | 342 | 1.69 |
| **P = 8** | `sqlite-full` | 133 | 5.67 / **737.98** / **3,569.7** | 0 / 0 | 170,194 | 170 | 1.87 |
| **P = 8** | **`mdbx`** | 131 | 48.18 / **65.81** / **74.2** | 0 / 0 | 33,926 | 880 | 3.53 |
| **P = 8** | **`mdbx-nometasync`** | **195** | 28.06 / **41.85** / **46.3** | 0 / 0 | 19,266 | 1,013 | 3.53 |

`sqlite-full` exhibits classic unfair lock-polling starvation under 8 concurrent writer processes (`p50 = 5.7 ms`, but `p99 = 738 ms` and `max = 3.57 s`). `mdbx` serializes writers fairly through the kernel futex in `mdbx.lck`, keeping `max` latency bounded at **74.2 ms** (**48× lower max latency**) with zero `SQLITE_BUSY` retries.

---

### Bench D — `SIGKILL` Crash Durability

Each round spawns an isolated Node.js writer process committing Durable entries and printing `ACK <entryId>` strictly after `Storage.commit()` resolves, then terminates the child with `kill -9` (`SIGKILL`) mid-flight, reopens the database from disk, and verifies every acknowledged entry:

| Backend | Sync Mode | Rounds | ACKed Commits | Lost Commits | Result |
|---|---|---:|---:|---:|---|
| `sqlite-group` | `PRAGMA synchronous = FULL` | 5 / 5 | 110 | **0** | PASS |
| `mdbx` | `MDBX_SYNC_DURABLE` | 5 / 5 | 110 | **0** | PASS |
