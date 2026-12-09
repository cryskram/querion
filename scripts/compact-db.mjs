#!/usr/bin/env node
/**
 * Compact already-stored transcripts (storage reclaim).
 *
 *   node scripts/compact-db.mjs --dry-run    # report savings, write nothing
 *   node scripts/compact-db.mjs              # rewrite rows in place
 *   node scripts/compact-db.mjs --vacuum     # ...then VACUUM FULL (needs free space)
 *   node scripts/compact-db.mjs --reset      # TRUNCATE entries + reset cursors
 *
 * Uses DIRECT_URL (session pooler) — never the transaction pooler. Loads `.env`.
 * Compaction itself lives in src/lib/compact.ts (same rules as server ingest).
 *
 * `--reset` is the fastest way off a hard storage cap: TRUNCATE frees the table
 * immediately. Afterwards clear the client cache and re-sync:
 *   rm -rf ~/.cache/querion && (in pi) /sync all
 */
import "dotenv/config";
import { Client } from "pg";

const args = new Set(process.argv.slice(2));
const DRY = args.has("--dry-run");
const VACUUM = args.has("--vacuum");
const RESET = args.has("--reset");
const BATCH = Number(process.env.QUERION_COMPACT_BATCH ?? 500);

const connectionString = process.env.DIRECT_URL ?? process.env.DATABASE_URL;
if (!connectionString) {
  console.error("DIRECT_URL (or DATABASE_URL) is not set. Load it from .env.");
  process.exit(1);
}

let compactEntry;
try {
  ({ compactEntry } = await import(new URL("../src/lib/compact.ts", import.meta.url)));
} catch (error) {
  console.error(
    "Could not load src/lib/compact.ts (needs Node with TypeScript type stripping, e.g. Node 22.6+).\n" +
      String(error),
  );
  process.exit(1);
}

const isLocal = /(?:localhost|127\.0\.0\.1)/.test(connectionString);
const client = new Client({
  connectionString,
  ...(isLocal ? {} : { ssl: { rejectUnauthorized: false } }),
});

const mb = (bytes) => `${(bytes / 1e6).toFixed(1)} MB`;

async function dbSize() {
  try {
    const { rows } = await client.query("SELECT pg_database_size(current_database()) AS size");
    return Number(rows[0].size);
  } catch {
    return null;
  }
}

async function reset() {
  const before = await dbSize();
  console.log("Resetting archive rows (TRUNCATE reclaims disk immediately)…");
  await client.query('TRUNCATE TABLE "Entry"');
  await client.query(
    'UPDATE "Session" SET "entryCount" = 0, "lastEntryId" = NULL, "contentHash" = NULL',
  );
  const after = await dbSize();
  if (before && after) console.log(`Database: ${mb(before)} → ${mb(after)}`);
  console.log(
    "\nDone. Now clear the client cache and re-sync compacted data:\n" +
      "  rm -rf ~/.cache/querion\n" +
      "  (in pi) /sync all",
  );
}

async function compact() {
  const before = await dbSize();
  let lastId = "";
  let scanned = 0;
  let changed = 0;
  let savedBytes = 0;
  const totals = {
    imagesDropped: 0,
    signaturesDropped: 0,
    toolOutputsTrimmed: 0,
    linesOmitted: 0,
    stringsCapped: 0,
  };

  for (;;) {
    const { rows } = await client.query(
      'SELECT id, data FROM "Entry" WHERE id > $1 ORDER BY id LIMIT $2',
      [lastId, BATCH],
    );
    if (rows.length === 0) break;
    lastId = rows[rows.length - 1].id;

    const ids = [];
    const payloads = [];
    for (const row of rows) {
      scanned += 1;
      const beforeJson = JSON.stringify(row.data);
      const { value, stats } = compactEntry(row.data);
      const afterJson = JSON.stringify(value);
      if (afterJson === beforeJson) continue;

      changed += 1;
      savedBytes += Buffer.byteLength(beforeJson) - Buffer.byteLength(afterJson);
      for (const key of Object.keys(totals)) totals[key] += stats[key] ?? 0;
      ids.push(row.id);
      payloads.push(afterJson);
    }

    if (!DRY && ids.length > 0) {
      await client.query(
        'UPDATE "Entry" AS e SET data = v.data::jsonb FROM (SELECT * FROM unnest($1::text[], $2::text[])) AS v(id, data) WHERE e.id = v.id',
        [ids, payloads],
      );
    }
    process.stdout.write(`\r  scanned ${scanned} · rewritten ${changed}`.padEnd(60));
  }
  process.stdout.write("\n");

  console.log(`\n${DRY ? "Would rewrite" : "Rewrote"} ${changed} of ${scanned} entries`);
  console.log(`Estimated saving: ${mb(savedBytes)} (before storage reclamation)`);
  console.log(
    `  images dropped ${totals.imagesDropped} · signatures dropped ${totals.signaturesDropped} · ` +
      `outputs trimmed ${totals.toolOutputsTrimmed} (${totals.linesOmitted} lines) · strings capped ${totals.stringsCapped}`,
  );

  if (!DRY && VACUUM) {
    console.log("\nRunning VACUUM FULL (needs temporary free space)…");
    await client.query('VACUUM (FULL, ANALYZE) "Entry"');
    console.log("VACUUM FULL done.");
  } else if (!DRY) {
    console.log(
      "\nRows rewritten. Dead tuples remain until autovacuum/`--vacuum` reclaims them;\n" +
        "run with --vacuum when the database has room for the rewrite.",
    );
  }

  if (before) {
    const after = await dbSize();
    if (after) console.log(`Database: ${mb(before)} → ${mb(after)} (logical size after rewrite)`);
  }
}

try {
  await client.connect();
  if (RESET) await reset();
  else await compact();
  await client.end();
} catch (error) {
  await client.end().catch(() => {});
  console.error("\nCompaction failed:", error instanceof Error ? error.message : error);
  process.exit(1);
}
