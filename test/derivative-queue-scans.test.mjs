import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import test from "node:test";
import Database from "better-sqlite3";

import { MAX_DERIVATIVE_INPUT_PIXELS } from "../lib/derivative-limits.js";
import { createSqliteAssetStore, CURRENT_SCHEMA_VERSION } from "../lib/sqlite-asset-store.mjs";
import { parseJson } from "../lib/sqlite-store/rows-util.mjs";
import { mediaKindOf } from "../lib/sqlite-store/util.mjs";
import { deferTestPathRemoval } from "./test-cleanup.mjs";

// The two derivative-queue reads that run on the service thread for every
// backfill tick and every claimed job must not grow with the library or the
// queue: enqueueMediumBackfill walks assets_medium_gap_idx (only the gap
// rows), claimDerivativeJob walks derivative_jobs_status_idx per claimable
// state and stops at its first job. Both used to read every candidate row and
// sort them for a handful of results (~300 ms per backfill tick and up to
// ~75 ms per claim on a cold page cache). Each test below compares the new
// picks with the original queries, pins the query plans, and bounds the
// synchronous (event-loop blocking) time on a library where the old queries
// were measurably slow.

async function library(t) {
  const projectRoot = await mkdtemp(join(tmpdir(), "gp-derivative-queue-"));
  deferTestPathRemoval(projectRoot, { recursive: true, force: true });
  const options = { projectRoot, libraryDir: join(projectRoot, "library") };
  const store = createSqliteAssetStore(options);
  const db = new Database(store.databasePath, { fileMustExist: true });
  db.function("mosa_media_kind", { deterministic: true }, (businessFieldsJson, sourceJson, originalPath) => mediaKindOf({
    business_fields: parseJson(businessFieldsJson), source: parseJson(sourceJson), image_path: originalPath,
  }));
  t.after(() => {
    if (db.open) db.close();
    store.close();
  });
  return { store, db, options };
}

// Rows shaped by SQL expressions over n. `padding` sizes the prompt and the
// search text like a real library's (2.5 KB median prompt), which is what made
// the old whole-table backfill scan expensive.
function seedAssets(db, size, {
  from = 1, project = "'default'", padding = 0, medium = "'/m/'||n||'.webp'", thumbnail = "'/t/'||n||'.webp'",
  preview = "'/p/'||n||'.webp'", original = "'/o/'||n||'.png'", business = "json_object('width', 64, 'height', 48)",
  source = "'{}'", kind = "'image'", deleted = "NULL", archived = "0",
  created = "strftime('%Y-%m-%dT%H:%M:%fZ', '2024-01-01', '+' || ((n * 7919) % 1000003) || ' seconds')",
} = {}) {
  db.prepare(`
    WITH RECURSIVE seq(n) AS (VALUES(CAST(@from AS INTEGER)) UNION ALL SELECT n+1 FROM seq WHERE n < CAST(@to AS INTEGER))
    INSERT INTO assets (
      project_id, id, asset, original_path, preview_path, medium_path, thumbnail_path, content_sha256, prompt, skill, style,
      ratio, business_fields_json, theme, source_type, source_json, metadata_json, search_text, media_kind, deleted_at,
      archived, created_at, updated_at
    )
    SELECT ${project}, 'a'||n, 'a'||n||'.png', ${original}, ${preview}, ${medium}, ${thumbnail}, 'sha'||n,
      'prompt '||n||' '||printf('%.*c', @padding, 'x'), '', '', '1:1', ${business}, '', 'import', ${source}, '{}',
      'prompt '||n||' '||printf('%.*c', @padding, 'x'), ${kind}, ${deleted}, ${archived}, ${created}, '2026-01-01'
    FROM seq
  `).run({ from, to: from + size - 1, padding });
}

// Records the statements a store call runs on this library (any connection),
// with their bindings, so their plans can be explained afterwards.
async function capture(db, call) {
  const prototype = Object.getPrototypeOf(db.prepare("SELECT 1"));
  const original = {};
  const calls = [];
  for (const method of ["all", "get", "iterate", "run"]) {
    original[method] = prototype[method];
    prototype[method] = function (...args) {
      if (this.database.name === db.name && this.reader) calls.push({ sql: this.source, args });
      return original[method].apply(this, args);
    };
  }
  try {
    return { result: await call(), calls };
  } finally {
    Object.assign(prototype, original);
  }
}

function explain(db, { sql, args }) {
  return db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...args);
}

// The synchronous part of a store call is the time it holds the service
// thread: everything before the returned promise exists. The best of a few
// runs keeps an unrelated GC pause from deciding the assertion.
async function bestBlockingMs(runs, call, between = () => {}) {
  let best = Infinity;
  for (let i = 0; i < runs; i += 1) {
    const start = performance.now();
    const pending = call();
    best = Math.min(best, performance.now() - start);
    await pending;
    await between();
  }
  return best;
}

// ── enqueueMediumBackfill ──────────────────────────────────────────────────

// The query as it was before the gap index, run NOT INDEXED so it really
// reads every row: the reference for which rows qualify and in what order.
function legacyMediumBackfillPicks(db, limit) {
  return db.prepare(`
    SELECT a.project_id || '/' || a.id
    FROM assets a NOT INDEXED
    WHERE a.archived = 0
      AND a.deleted_at IS NULL
      AND a.medium_path IS NULL
      AND a.thumbnail_path IS NOT NULL
      AND a.preview_path IS NOT NULL
      AND mosa_media_kind(a.business_fields_json, a.source_json, a.original_path) != 'video'
      AND (
        COALESCE(CAST(json_extract(a.business_fields_json, '$.width') AS REAL), 0) <= 0
        OR COALESCE(CAST(json_extract(a.business_fields_json, '$.height') AS REAL), 0) <= 0
        OR CAST(json_extract(a.business_fields_json, '$.width') AS REAL)
          * CAST(json_extract(a.business_fields_json, '$.height') AS REAL) <= ?
      )
      AND NOT EXISTS (
        SELECT 1 FROM derivative_jobs j
        WHERE j.project_id = a.project_id AND j.asset_id = a.id
          AND (j.status IN ('pending', 'running') OR (j.status = 'failed' AND j.attempts >= 3))
      )
    ORDER BY a.created_at DESC
    LIMIT ?
  `).pluck().all(MAX_DERIVATIVE_INPUT_PIXELS, limit);
}

test("the medium backfill queues exactly the rows the whole-table query picked, batch after batch", async (t) => {
  const { store, db } = await library(t);
  // Ten shapes, one per n % 10; only 1, 7, 8-with-a-retryable-failure and
  // 9-with-a-completed-job qualify. Distinct created_at values make the
  // newest-first order unique.
  seedAssets(db, 400, {
    medium: "CASE WHEN n % 10 = 0 THEN '/m/'||n||'.webp' END",
    thumbnail: "CASE WHEN n % 10 = 5 THEN NULL ELSE '/t/'||n||'.webp' END",
    deleted: "CASE WHEN n % 10 = 2 THEN '2026-02-01T00:00:00.000Z' END",
    archived: "n % 10 = 3",
    original: "CASE WHEN n % 10 = 4 THEN '/o/'||n||'.mp4' ELSE '/o/'||n||'.png' END",
    kind: "CASE WHEN n % 10 = 4 THEN 'video' ELSE 'image' END",
    business: `CASE n % 10
      WHEN 6 THEN json_object('width', 16384, 'height', 16384)
      WHEN 7 THEN '{}'
      ELSE json_object('width', 64, 'height', 48) END`,
  });
  // A second project shares the queue (the scan is library-wide) and reuses
  // the same asset ids, so only (project, id) pairs tell the rows apart.
  seedAssets(db, 40, { project: "'p2'", medium: "NULL" });
  db.exec(`
    INSERT INTO derivative_jobs (project_id, asset_id, status, attempts, created_at, updated_at)
    SELECT project_id, id,
      CASE WHEN CAST(substr(id, 2) AS INTEGER) % 20 IN (8, 18) THEN 'failed'
        WHEN CAST(substr(id, 2) AS INTEGER) % 30 = 9 THEN 'pending'
        WHEN CAST(substr(id, 2) AS INTEGER) % 30 = 19 THEN 'running'
        ELSE 'completed' END,
      CASE WHEN CAST(substr(id, 2) AS INTEGER) % 20 = 8 THEN 3 ELSE 1 END,
      created_at, '2026-01-01T00:00:00.000Z'
    FROM assets WHERE CAST(substr(id, 2) AS INTEGER) % 10 IN (8, 9);
  `);
  const pendingPicks = () => db.prepare("SELECT project_id || '/' || asset_id AS pick FROM derivative_jobs WHERE status = 'pending' ORDER BY pick").pluck().all();
  const alreadyPending = new Set(pendingPicks());
  let batches = 0;
  let queuedTotal = 0;
  for (;;) {
    const expected = legacyMediumBackfillPicks(db, 7);
    const queued = await store.enqueueMediumBackfill({ limit: 7 });
    const fresh = pendingPicks().filter((pick) => !alreadyPending.has(pick));
    assert.equal(queued, expected.length);
    assert.deepEqual(fresh, [...expected].sort(), `batch ${batches}`);
    if (!queued) break;
    batches += 1;
    queuedTotal += queued;
    // Process the batch as the worker would: every third job fails once (and
    // must come back), the rest gain their medium image.
    db.transaction(() => {
      for (const [index, pick] of expected.entries()) {
        const [project, id] = pick.split("/");
        if (index % 3 === 2 && !db.prepare("SELECT 1 FROM derivative_jobs WHERE project_id = ? AND asset_id = ? AND error = 'x'").get(project, id)) {
          db.prepare("UPDATE derivative_jobs SET status = 'failed', attempts = attempts + 1, error = 'x' WHERE project_id = ? AND asset_id = ?").run(project, id);
        } else {
          db.prepare("UPDATE assets SET medium_path = '/m/' || id || '.webp' WHERE project_id = ? AND id = ?").run(project, id);
          db.prepare("UPDATE derivative_jobs SET status = 'completed' WHERE project_id = ? AND asset_id = ?").run(project, id);
        }
      }
    })();
  }
  assert.ok(batches >= 10 && queuedTotal > 100, `${batches} batches, ${queuedTotal} jobs`);
  assert.deepEqual(legacyMediumBackfillPicks(db, 1000), []);
  assert.equal(db.pragma("integrity_check", { simple: true }), "ok");
});

test("the medium backfill walks only the gap index, newest first, without sorting the library", async (t) => {
  const { store, db } = await library(t);
  seedAssets(db, 2000, { medium: "CASE WHEN n % 50 = 0 THEN NULL ELSE '/m/'||n||'.webp' END" });
  const { result, calls } = await capture(db, () => store.enqueueMediumBackfill({ limit: 8 }));
  assert.equal(result, 8);
  const scans = calls.filter((call) => /\bFROM assets a\b/.test(call.sql) && /medium_path IS NULL/.test(call.sql));
  assert.equal(scans.length, 1);
  const steps = explain(db, scans[0]).map((row) => row.detail);
  assert.match(steps[0], /^SCAN a USING INDEX assets_medium_gap_idx\b/, steps.join("\n"));
  assert.equal(steps.some((step) => /TEMP B-TREE/.test(step)), false, steps.join("\n"));
  for (const step of steps.filter((s) => /^(SCAN|SEARCH) /.test(s)).slice(1)) {
    assert.match(step, /^SEARCH j USING (?:COVERING )?INDEX \w+ \(project_id=\? AND asset_id=\?\)$/);
  }
});

test("a backfill tick holds the service thread no longer in a large library than in a small one", async (t) => {
  // 10 000 assets with 2.5 KB prompts, 1 in 10 missing only its medium image
  // (an old library's shape), against 400 of the same shape. The old query
  // read every live row and decoded each gap row to sort them all for 8
  // picks: ~5 ms more in the large library on a warm cache (hundreds of ms
  // once the page cache is evicted). Comparing with the small library on the
  // same machine cancels the commit's fsync, which CI disks make slow.
  const tick = async (size) => {
    const { store, db } = await library(t);
    seedAssets(db, size, { padding: 2500, medium: "CASE WHEN n % 10 = 0 THEN NULL ELSE '/m/'||n||'.webp' END" });
    return bestBlockingMs(3, () => store.enqueueMediumBackfill({ limit: 8 }), () => {
      db.exec(`
        UPDATE assets SET medium_path = '/m/' || id || '.webp' WHERE id IN (SELECT asset_id FROM derivative_jobs WHERE status = 'pending');
        UPDATE derivative_jobs SET status = 'completed' WHERE status = 'pending';
      `);
    });
  };
  const small = await tick(400);
  const large = await tick(10000);
  t.diagnostic(`backfill tick blocking: ${small.toFixed(2)} ms with 400 assets, ${large.toFixed(2)} ms with 10 000`);
  assert.ok(large - small < 1.5, `a backfill tick held the service thread ${(large - small).toFixed(2)} ms longer in the large library`);
});

test("current libraries gain the gap index on open without a schema version change, backup or upgrade verify", async (t) => {
  const { db, options } = await library(t);
  const metadata = () => ({
    version: db.prepare("SELECT value FROM library_meta WHERE key='schema_version'").pluck().get(),
    verify: db.prepare("SELECT value FROM library_meta WHERE key='schema_upgrade_verify'").get(),
    migrations: db.prepare("SELECT * FROM schema_migrations ORDER BY version").all(),
  });
  const before = metadata();
  assert.equal(Number(before.version), CURRENT_SCHEMA_VERSION);
  db.exec("DROP INDEX assets_medium_gap_idx");
  const reopen = () => {
    createSqliteAssetStore(options).close();
    assert.deepEqual(metadata(), before);
    assert.equal(existsSync(join(options.libraryDir, ".schema-backups")), false);
    assert.ok(db.pragma("index_list(assets)").some((row) => row.name === "assets_medium_gap_idx"));
    return db.pragma("schema_version", { simple: true });
  };
  assert.equal(reopen(), reopen(), "second open made no schema changes");
});

// ── claimDerivativeJob ─────────────────────────────────────────────────────

// The single OR query the claim used before: the reference for which job is
// claimed next.
function legacyClaimPick(db) {
  return db.prepare(`
    SELECT j.project_id, j.asset_id
    FROM derivative_jobs j JOIN assets a ON a.project_id = j.project_id AND a.id = j.asset_id
    WHERE j.status = 'pending'
      OR (j.status = 'running' AND j.updated_at < @staleRunningBefore)
      OR (j.status = 'failed' AND j.attempts < 3 AND j.updated_at < @retryBefore)
    ORDER BY j.created_at DESC, j.rowid DESC LIMIT 1
  `).get({
    staleRunningBefore: new Date(Date.now() - 5 * 60 * 1000).toISOString(),
    retryBefore: new Date(Date.now() - 30 * 1000).toISOString(),
  }) || null;
}

test("claims follow the original order across states, ties, orphans and projects", async (t) => {
  const { store, db } = await library(t);
  seedAssets(db, 300);
  seedAssets(db, 60, { project: "'p2'" });
  // Every state the claim distinguishes, with updated_at far on either side
  // of its thresholds; created_at repeats every 37 rows so the rowid
  // tie-break decides, and a few jobs point at assets that do not exist.
  db.exec(`
    INSERT INTO derivative_jobs (project_id, asset_id, status, attempts, created_at, updated_at)
    SELECT project_id, id,
      CASE CAST(substr(id, 2) AS INTEGER) % 7
        WHEN 0 THEN 'completed' WHEN 1 THEN 'pending' WHEN 2 THEN 'running' WHEN 3 THEN 'running'
        WHEN 4 THEN 'failed' WHEN 5 THEN 'failed' ELSE 'failed' END,
      CASE CAST(substr(id, 2) AS INTEGER) % 7 WHEN 6 THEN 3 WHEN 5 THEN 2 ELSE 0 END,
      strftime('%Y-%m-%dT%H:%M:%fZ', '2026-01-01', '+' || (CAST(substr(id, 2) AS INTEGER) % 37) || ' minutes'),
      CASE CAST(substr(id, 2) AS INTEGER) % 7 WHEN 3 THEN '2999-01-01T00:00:00.000Z' WHEN 5 THEN
        CASE WHEN CAST(substr(id, 2) AS INTEGER) % 2 = 0 THEN '2999-01-01T00:00:00.000Z' ELSE '2000-01-01T00:00:00.000Z' END
        ELSE '2000-01-01T00:00:00.000Z' END
    FROM assets;
    INSERT INTO derivative_jobs (project_id, asset_id, status, attempts, created_at, updated_at) VALUES
      ('default', 'gone-1', 'pending', 0, '2026-01-01T00:59:00.000Z', '2000-01-01T00:00:00.000Z'),
      ('default', 'gone-2', 'running', 1, '2026-01-01T00:58:00.000Z', '2000-01-01T00:00:00.000Z'),
      ('p2', 'gone-3', 'failed', 1, '2026-01-01T00:57:00.000Z', '2000-01-01T00:00:00.000Z');
  `);
  let claimed = 0;
  for (;;) {
    const expected = legacyClaimPick(db);
    const job = await store.claimDerivativeJob();
    if (!expected) {
      assert.equal(job, null);
      break;
    }
    assert.deepEqual({ project_id: job?.project_id, asset_id: job?.asset_id }, expected, `claim ${claimed}`);
    assert.deepEqual(Object.keys(job), ["project_id", "asset_id", "attempts", "original_path", "id", "previewPath", "mediumPath", "thumbnailPath"]);
    claimed += 1;
  }
  // 2/7 pending + stale running, plus half the retryable failures: well over
  // a hundred picks, every one matching.
  assert.ok(claimed > 150, `${claimed} claims`);
  assert.deepEqual(
    db.prepare("SELECT status, updated_at FROM derivative_jobs WHERE asset_id LIKE 'gone-%' ORDER BY asset_id").all(),
    [
      { status: "pending", updated_at: "2000-01-01T00:00:00.000Z" },
      { status: "running", updated_at: "2000-01-01T00:00:00.000Z" },
      { status: "failed", updated_at: "2000-01-01T00:00:00.000Z" },
    ],
    "jobs without an asset row are never claimed",
  );
  assert.equal(db.pragma("integrity_check", { simple: true }), "ok");
});

test("each claimable state is one ordered index walk; only the final pick of three rows is sorted", async (t) => {
  const { store, db } = await library(t);
  seedAssets(db, 500);
  db.exec(`
    INSERT INTO derivative_jobs (project_id, asset_id, status, attempts, created_at, updated_at)
    SELECT project_id, id, 'pending', 0, created_at, created_at FROM assets
  `);
  const { result, calls } = await capture(db, () => store.claimDerivativeJob());
  assert.ok(result);
  const claims = calls.filter((call) => /FROM derivative_jobs j/.test(call.sql));
  assert.equal(claims.length, 1);
  const rows = explain(db, claims[0]);
  const steps = rows.map((row) => row.detail);
  const jobWalks = steps.filter((step) => /^(SCAN|SEARCH) j\b/.test(step));
  assert.equal(jobWalks.length, 3, steps.join("\n"));
  for (const step of jobWalks) assert.match(step, /^SEARCH j USING (?:COVERING )?INDEX derivative_jobs_status_idx \(status=\?/);
  const assetLookups = steps.filter((step) => /^(SCAN|SEARCH) a\b/.test(step));
  assert.equal(assetLookups.length, 3, steps.join("\n"));
  for (const step of assetLookups) assert.match(step, /^SEARCH a USING (?:COVERING )?INDEX \w+ \(project_id=\? AND id=\?\)$/);
  // A sort may only appear at the top level, over the three branch picks.
  for (const row of rows.filter((r) => /TEMP B-TREE/.test(r.detail))) assert.equal(row.parent, 0, steps.join("\n"));
});

test("a claim holds the service thread no longer with a long queue than with a short one", async (t) => {
  const { store, db } = await library(t);
  // A rebuild-sized queue of 20 000 pending jobs, then 20 on the same
  // library. The old query joined every queued job to its asset and sorted
  // them all for each claim: ~12 ms more with the long queue on a warm cache
  // (up to a second cold). Both claims commit the same write, so the
  // comparison cancels the commit's fsync.
  seedAssets(db, 20000);
  db.exec(`
    INSERT INTO derivative_jobs (project_id, asset_id, status, attempts, created_at, updated_at)
    SELECT project_id, id, 'pending', 0, created_at, created_at FROM assets
  `);
  const long = await bestBlockingMs(5, () => store.claimDerivativeJob());
  db.exec("UPDATE derivative_jobs SET status = 'completed' WHERE status = 'pending' AND rowid > 25");
  const short = await bestBlockingMs(5, () => store.claimDerivativeJob());
  t.diagnostic(`claim blocking: ${short.toFixed(2)} ms with a short queue, ${long.toFixed(2)} ms with 20 000 queued`);
  assert.ok(long - short < 1.5, `a claim held the service thread ${(long - short).toFixed(2)} ms longer with the long queue`);
});
