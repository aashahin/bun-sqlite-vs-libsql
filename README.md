# bun-sqlite-vs-libsql

Benchmark comparing `bun:sqlite` (built into Bun) against `@libsql/client` (local file mode), using query patterns that matter for a real financial system: point reads, nested `EXISTS` (the "money-path" shape that broke SQLite 3.53.0), conditional writes gated by `EXISTS`, and batch-insert transaction throughput.

To install dependencies:

```bash
bun install
```

To run:

```bash
bun run index.ts
```

This project was created using `bun init` in bun v1.3.14. [Bun](https://bun.com) is a fast all-in-one JavaScript runtime.

## Benchmark results

Environment: `bun 1.3.14 (x64-linux)`, Intel Core i7-6820HQ @ 2.70GHz. `bun:sqlite` uses SQLite 3.53.0; `@libsql/client` (local file) uses SQLite 3.45.1. Dataset: 50,000 seeded products/discounts/reservations.

| Benchmark | bun:sqlite (avg) | libSQL local (avg) | bun:sqlite speedup |
|---|---|---|---|
| 1. Point read (`SELECT` by PK) | 4.32 µs | 60.80 µs | ~14.1x faster |
| 2. Nested `EXISTS` (money-path) | 807.41 µs | 1.29 ms | ~1.6x faster |
| 3. Conditional write (`EXISTS`-gated `UPDATE`) | 2.28 ms | 2.43 ms | ~1.07x faster |
| 4. Transaction: 100 inserts | 2.80 ms | 4.51 ms | ~1.6x faster |

**Correctness check:** the nested-`EXISTS` query returned the same row count (100) on both engines — no result-set divergence between `bun:sqlite` 3.53.0 and libSQL's bundled 3.45.1 for this query shape.

**Takeaway:** `bun:sqlite` is dramatically faster for point reads (in-process, no serialization) and consistently faster across every other pattern tested, though the gap narrows for write-heavy/transactional workloads where both engines spend most of their time on disk I/O and fsync.

Raw output is reproducible via `bun run index.ts` — timings will vary by hardware.
