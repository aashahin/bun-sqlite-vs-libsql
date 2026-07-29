# bun-sqlite-vs-libsql

Benchmark comparing three SQLite-compatible engines under **Bun 1.4.0**:

| Engine | Package | Implementation |
|---|---|---|
| `bun:sqlite` | built into Bun | C SQLite **3.53.2** |
| libSQL | `@libsql/client` (local file) | C SQLite fork **3.45.1** |
| **Turso** | `@tursodatabase/database` | **Rust rewrite (Limbo)** · reports **3.50.4** |

Query patterns that matter for a real financial system: point reads, nested `EXISTS` (the "money-path" shape), conditional writes gated by `EXISTS`, and batch-insert transaction throughput.

## Bun / SQLite correctness note (fixed in Bun 1.4+)

**Bun 1.3.14** upgraded built-in `bun:sqlite` from SQLite **3.51.2 → 3.53.0**. That release introduced (and re-exposed) planner bugs around the **EXISTS-to-JOIN** optimization:

- Nested / correlated `EXISTS` could return **wrong row counts** (including empty results when rows should match).
- `EXISTS` combined with **`LIMIT` / `OFFSET`** could also mis-count (see [SQLite forum](https://sqlite.org/forum/info/2c43f36255a630e3)).
- Upstream fixed these in **3.53.1** and **3.53.2** (and related 3.51.x patches for earlier EXISTS-to-JOIN issues).

**Bun 1.4.0+** ships SQLite **3.53.2**, so `bun:sqlite` is no longer on the broken 3.53.0 build. This benchmark’s nested-`EXISTS` correctness check is there to catch that class of regression: all engines must return the same row count.

| Bun | `bun:sqlite` SQLite | Nested EXISTS money-path |
|---|---|---|
| 1.3.14 | 3.53.0 | ⚠️ vulnerable (upstream EXISTS-to-JOIN bugs) |
| **1.4.0+** | **3.53.2** | ✅ patched |

> Prefer **Bun ≥ 1.4.0** if you use nested `EXISTS` / inventory-style money-path queries on `bun:sqlite`.

## Setup

```bash
bun install   # requires Bun 1.4.0+
bun run index.ts
```

[Bun](https://bun.com) is a fast all-in-one JavaScript runtime.

## Winner

**`bun:sqlite` wins overall** on this machine for every workload in the suite (local file, single process, Bun 1.4.0).

| Rank | Engine | Why |
|---|---|---|
| **1** | **`bun:sqlite`** | In-process C SQLite via Bun’s native binding — lowest overhead |
| 2 | Turso (Rust) | Strong on point reads; still beta on complex plans / batch writes |
| 3 | libSQL local | Solid correctness; higher cost on the client/API path for simple reads |

## Benchmark results

Environment: **`bun 1.4.0 (x64-linux)`**, Intel Core i7-6820HQ @ 2.70GHz.

| Engine | Version string |
|---|---|
| `bun:sqlite` | SQLite **3.53.2** (Bun 1.4.0) |
| `@libsql/client` (local) | SQLite 3.45.1 |
| `@tursodatabase/database` | 3.50.4 (Turso/Limbo Rust) |

Dataset: 50,000 seeded products / discounts / reservations.

| Benchmark | bun:sqlite (avg) | libSQL local (avg) | Turso Rust (avg) |
|---|---|---|---|
| 1. Point read (`SELECT` by PK) | **6.40 µs** | 90.39 µs | 17.08 µs |
| 2. Nested `EXISTS` (money-path) | **1.77 ms** | 2.37 ms | 18.46 ms |
| 3. Conditional write (`EXISTS`-gated `UPDATE`) | **1.78 ms** | 1.91 ms | 1.90 ms |
| 4. Transaction: 100 inserts | **2.07 ms** | 5.05 ms | 7.25 ms |

**Correctness check:** nested-`EXISTS` returned **100 rows on all three engines** — no result-set divergence for this query shape under Bun 1.4.0 / SQLite 3.53.2.

**Takeaway:**

- **Point reads:** `bun:sqlite` is fastest. Turso is ~5× faster than libSQL’s client path, but still slower than Bun’s native binding.
- **Nested `EXISTS`:** Turso (beta) is noticeably slower on this correlated shape — the Rust engine is not yet as mature as stock SQLite for complex plans.
- **Writes / transactions:** gaps narrow where disk I/O and fsync dominate; all three land in a similar ballpark for single-row conditional updates.
- **Correctness:** use **Bun 1.4+** so `bun:sqlite` is on SQLite 3.53.2, not the broken 3.53.0 that shipped in Bun 1.3.14.

Raw output is reproducible via `bun run index.ts` — timings will vary by hardware.
