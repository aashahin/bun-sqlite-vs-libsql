/**
 * Benchmark: bun:sqlite vs @libsql/client vs @tursodatabase/database — under Bun
 *
 * Setup:
 *   bun add @libsql/client @tursodatabase/database mitata
 *   bun run index.ts
 *
 * Engines:
 *   - bun:sqlite          — Bun's built-in SQLite (C SQLite)
 *   - @libsql/client      — libSQL local file (fork of SQLite, C)
 *   - @tursodatabase/database — Turso/Limbo embedded engine (Rust rewrite)
 *
 * Patterns that matter for a real financial system:
 *   1. Point reads (SELECT by PK)         — most frequent query
 *   2. Nested EXISTS (money-path pattern) — the query shape that broke SQLite 3.53.0
 *   3. Conditional write (UPDATE gated by EXISTS) — inventory reservation
 *   4. Transaction throughput (batch inserts)
 */

import { Database } from "bun:sqlite";
import { createClient } from "@libsql/client";
import { connect } from "@tursodatabase/database";
import { run, bench, group } from "mitata";
import { unlinkSync, existsSync } from "node:fs";

const ROWS = 50_000;

// ---------- Schema + Seed (same data for all engines) ----------
const SCHEMA = `
  CREATE TABLE products (
    id INTEGER PRIMARY KEY,
    sku TEXT NOT NULL UNIQUE,
    price INTEGER NOT NULL,
    stock INTEGER NOT NULL
  );
  CREATE TABLE discounts (
    id INTEGER PRIMARY KEY,
    product_id INTEGER NOT NULL REFERENCES products(id),
    active INTEGER NOT NULL,
    pct INTEGER NOT NULL
  );
  CREATE TABLE reservations (
    id INTEGER PRIMARY KEY,
    product_id INTEGER NOT NULL REFERENCES products(id),
    qty INTEGER NOT NULL,
    status TEXT NOT NULL
  );
  CREATE INDEX idx_discounts_product ON discounts(product_id, active);
  CREATE INDEX idx_reservations_product ON reservations(product_id, status);
`;

function seedBun(db: Database) {
  db.exec("PRAGMA journal_mode = WAL");
  db.exec(SCHEMA);
  const p = db.prepare("INSERT INTO products (id, sku, price, stock) VALUES (?, ?, ?, ?)");
  const d = db.prepare("INSERT INTO discounts (product_id, active, pct) VALUES (?, ?, ?)");
  const r = db.prepare("INSERT INTO reservations (product_id, qty, status) VALUES (?, ?, ?)");
  const seed = db.transaction(() => {
    for (let i = 1; i <= ROWS; i++) {
      p.run(i, `SKU-${i}`, 1000 + (i % 500), 100);
      if (i % 3 === 0) d.run(i, i % 2, 10);
      if (i % 5 === 0) r.run(i, 2, i % 2 === 0 ? "held" : "released");
    }
  });
  seed();
}

async function seedLibsql(client: ReturnType<typeof createClient>) {
  await client.executeMultiple("PRAGMA journal_mode = WAL;" + SCHEMA);
  const stmts: { sql: string; args: (string | number)[] }[] = [];
  for (let i = 1; i <= ROWS; i++) {
    stmts.push({ sql: "INSERT INTO products (id, sku, price, stock) VALUES (?, ?, ?, ?)", args: [i, `SKU-${i}`, 1000 + (i % 500), 100] });
    if (i % 3 === 0) stmts.push({ sql: "INSERT INTO discounts (product_id, active, pct) VALUES (?, ?, ?)", args: [i, i % 2, 10] });
    if (i % 5 === 0) stmts.push({ sql: "INSERT INTO reservations (product_id, qty, status) VALUES (?, ?, ?)", args: [i, 2, i % 2 === 0 ? "held" : "released"] });
  }
  await client.batch(stmts, "write");
}

async function seedTurso(db: Awaited<ReturnType<typeof connect>>) {
  // WAL is the default journal mode in Turso; still set explicitly for parity
  await db.exec("PRAGMA journal_mode = WAL");
  await db.exec(SCHEMA);
  const stmts: { sql: string; args: (string | number)[] }[] = [];
  for (let i = 1; i <= ROWS; i++) {
    stmts.push({ sql: "INSERT INTO products (id, sku, price, stock) VALUES (?, ?, ?, ?)", args: [i, `SKU-${i}`, 1000 + (i % 500), 100] });
    if (i % 3 === 0) stmts.push({ sql: "INSERT INTO discounts (product_id, active, pct) VALUES (?, ?, ?)", args: [i, i % 2, 10] });
    if (i % 5 === 0) stmts.push({ sql: "INSERT INTO reservations (product_id, qty, status) VALUES (?, ?, ?)", args: [i, 2, i % 2 === 0 ? "held" : "released"] });
  }
  // Atomic batch — same shape as libSQL seed
  await db.batch(stmts, "write");
}

// ---------- The queries under test ----------

// (2) Money-path: nested/correlated EXISTS — the exact shape that broke 3.53.0
const EXISTS_QUERY = `
  SELECT p.id, p.price
  FROM products p
  WHERE p.stock > 0
    AND EXISTS (
      SELECT 1 FROM discounts d
      WHERE d.product_id = p.id
        AND d.active = 1
        AND EXISTS (
          SELECT 1 FROM reservations r
          WHERE r.product_id = p.id AND r.status = 'released'
        )
    )
  LIMIT 100
`;

// (3) Conditional write gated by EXISTS — inventory reservation
const COND_UPDATE = `
  UPDATE products
  SET stock = stock - 1
  WHERE id = ?
    AND stock > 0
    AND NOT EXISTS (
      SELECT 1 FROM reservations r
      WHERE r.product_id = products.id AND r.status = 'held' AND r.qty >= products.stock
    )
`;

// ---------- Setup all engines ----------
for (const f of ["bench-bun.db", "bench-libsql.db", "bench-turso.db"])
  for (const ext of ["", "-wal", "-shm"])
    if (existsSync(f + ext)) unlinkSync(f + ext);

const bunDb = new Database("bench-bun.db");
seedBun(bunDb);

const libsql = createClient({ url: "file:bench-libsql.db" });
await seedLibsql(libsql);

const turso = await connect("bench-turso.db");
await seedTurso(turso);

// Print engine versions — record these in your report
const bunVer = bunDb.query("SELECT sqlite_version() v").get() as { v: string };
const libVer = await libsql.execute("SELECT sqlite_version() v");
let tursoVer = "unknown";
try {
  const row = await turso.get("SELECT sqlite_version() AS v");
  tursoVer = String(row?.v ?? "unknown");
} catch {
  try {
    // Turso may expose its own version pragma/function
    const rows = await turso.pragma("user_version", {});
    tursoVer = `pragma ok (${JSON.stringify(rows)})`;
  } catch {
    tursoVer = "n/a (Rust Limbo — not stock SQLite)";
  }
}
console.log(`bun:sqlite              → SQLite ${bunVer.v}`);
console.log(`libSQL (@libsql/client) → SQLite ${libVer.rows[0].v}`);
console.log(`Turso (@tursodatabase)  → ${tursoVer}\n`);

// Prepared statements — as you would use them in production
const bunPoint = bunDb.prepare("SELECT * FROM products WHERE id = ?");
const bunExists = bunDb.prepare(EXISTS_QUERY);
const bunCond = bunDb.prepare(COND_UPDATE);

const tursoPoint = await turso.prepare("SELECT * FROM products WHERE id = ?");
const tursoExists = await turso.prepare(EXISTS_QUERY);
const tursoCond = await turso.prepare(COND_UPDATE);

let i = 0;
const nextId = () => (i = (i % ROWS) + 1);

// ---------- Benchmarks ----------
group("1. point read (SELECT by PK)", () => {
  bench("bun:sqlite", () => bunPoint.get(nextId()));
  bench("libSQL local", async () => {
    await libsql.execute({ sql: "SELECT * FROM products WHERE id = ?", args: [nextId()] });
  });
  bench("Turso (Rust)", async () => {
    await tursoPoint.get(nextId());
  });
});

group("2. nested EXISTS (money-path)", () => {
  bench("bun:sqlite", () => bunExists.all());
  bench("libSQL local", async () => {
    await libsql.execute(EXISTS_QUERY);
  });
  bench("Turso (Rust)", async () => {
    await tursoExists.all();
  });
});

group("3. conditional write (EXISTS-gated UPDATE)", () => {
  bench("bun:sqlite", () => bunCond.run(nextId()));
  bench("libSQL local", async () => {
    await libsql.execute({ sql: COND_UPDATE, args: [nextId()] });
  });
  bench("Turso (Rust)", async () => {
    await tursoCond.run(nextId());
  });
});

group("4. transaction: 100 inserts", () => {
  const ins = bunDb.prepare("INSERT INTO reservations (product_id, qty, status) VALUES (?, 1, 'held')");
  const tx = bunDb.transaction((ids: number[]) => { for (const id of ids) ins.run(id); });
  bench("bun:sqlite", () => {
    tx(Array.from({ length: 100 }, () => nextId()));
  });
  bench("libSQL local", async () => {
    await libsql.batch(
      Array.from({ length: 100 }, () => ({
        sql: "INSERT INTO reservations (product_id, qty, status) VALUES (?, 1, 'held')",
        args: [nextId()],
      })),
      "write",
    );
  });
  bench("Turso (Rust)", async () => {
    await turso.batch(
      Array.from({ length: 100 }, () => ({
        sql: "INSERT INTO reservations (product_id, qty, status) VALUES (?, 1, 'held')",
        args: [nextId()],
      })),
      "write",
    );
  });
});

await run();

// ---------- Correctness check: do all engines return the same rows? ----------
// On broken SQLite 3.53.0 this can return 0 rows incorrectly. A healthy engine returns results.
const bunRows = bunExists.all().length;
const libRows = (await libsql.execute(EXISTS_QUERY)).rows.length;
const tursoRows = (await tursoExists.all()).length;
console.log(
  `\n[correctness] nested-EXISTS rows → bun:sqlite=${bunRows}, libSQL=${libRows}, Turso=${tursoRows}`,
);
if (bunRows !== libRows || bunRows !== tursoRows) {
  console.error("⚠️  ENGINES DISAGREE — one of them is returning wrong results!");
}

bunDb.close();
libsql.close();
await turso.close();
