import assert from "node:assert/strict";
import { createHook } from "node:async_hooks";
import { existsSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import Database from "better-sqlite3";

import { buildAssetVersionHistory } from "../lib/asset-version-history.mjs";
import { createSqliteAssetStore, CURRENT_SCHEMA_VERSION } from "../lib/sqlite-asset-store.mjs";
import { rowToAsset } from "../lib/sqlite-store/asset-records.mjs";
import { generationRelationCandidateFromRow, sqliteGenerationCandidatesForEvents } from "../lib/sqlite-store/generation-rows.mjs";
import { deferTestPathRemoval } from "./test-cleanup.mjs";

async function fixture(t, size = 4096) {
  const projectRoot = await mkdtemp(join(tmpdir(), "gp-cold-reads-"));
  deferTestPathRemoval(projectRoot, { recursive: true, force: true });
  const options = { projectRoot, libraryDir: join(projectRoot, "library") };
  const store = createSqliteAssetStore(options);
  const db = new Database(store.databasePath, { fileMustExist: true });
  t.after(() => {
    if (db.open) db.close();
    store.close();
  });
  db.prepare(`
    WITH RECURSIVE seq(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM seq WHERE n < ?)
    INSERT INTO assets (
      project_id, id, asset, original_path, content_sha256, prompt, skill, style, ratio, business_fields_json,
      theme, source_type, source_json, metadata_json, search_text, group_name, deleted_at, archived, created_at, updated_at
    )
    SELECT 'default', 'a'||n, n||'.png', 'fixture', 'sha', 'prompt '||n, '', '', '', '{}',
      '', 'import', '{}', '{}', '', CASE WHEN n % 8 = 1 THEN 'G' ELSE '' END,
      CASE WHEN n % 7 = 0 THEN '2026-01-01' END, n % 13 = 0, '2026-01-01', '2026-01-01'
    FROM seq
  `).run(size);
  return { store, db, options };
}

// Reference the original family join and the ordinary (per-row) detail
// serializer. JSON equality also pins insertion order, URLs and fallbacks.
function legacyHistory(db, rootId, selectedAssetId) {
  const rows = db.prepare(`
    WITH RECURSIVE family(id) AS (
      SELECT ?
      UNION
      SELECT v.asset_id FROM asset_versions v JOIN family f ON v.parent_asset_id = f.id WHERE v.project_id = ?
    )
    SELECT a.* FROM assets a JOIN family f ON f.id = a.id WHERE a.project_id = ?
  `).all(rootId, "default", "default");
  return buildAssetVersionHistory({
    projectId: "default", selectedAssetId, assets: rows.map((row) => rowToAsset(db, row)),
  });
}

test("versions are byte-identical for singletons, chains, branches, archived and trashed relatives", async (t) => {
  const { store, db } = await fixture(t, 30);
  const compare = async (selected, root = "a1") => {
    const expected = legacyHistory(db, root, selected);
    const result = await store.getAssetVersionHistory("default", selected);
    assert.equal(JSON.stringify(result), JSON.stringify(expected));
    return result.versions;
  };
  const connect = (id, parent) => {
    db.prepare("UPDATE assets SET parent_asset_id = ? WHERE id = ?").run(parent, id);
    db.prepare("INSERT INTO asset_versions(project_id,asset_id,parent_asset_id,created_at) VALUES ('default',?,?, '2026-01-01')").run(id, parent);
  };
  await store.updateMetadata("default", "a1", { prompt: "first", tags: ["Zoo", "alpha", "中文"] });
  await store.updateMetadata("default", "a1", { prompt: "second" });
  db.exec(`
    UPDATE recipe_snapshots SET created_at = '2026-01-01';
    INSERT INTO asset_versions(project_id,asset_id,parent_asset_id,created_at) VALUES ('other','a9','a1','2026-01-01');
  `);
  const single = await compare("a1");
  assert.equal(single.length, 1);
  assert.equal(single[0].recipe_snapshots.length, 2);
  assert.deepEqual(single[0].tags, ["alpha", "Zoo", "中文"]);
  await compare("a7", "a7");
  connect("a2", "a1");
  connect("a3", "a2");
  assert.deepEqual((await compare("a3")).map((v) => v.id), ["a1", "a2", "a3"]);
  connect("a13", "a1");
  connect("a7", "a2");
  connect("a4", "a7");
  db.exec("UPDATE assets SET deleted_at = '2026-01-02' WHERE id IN ('a1','a2')");
  for (const selected of ["a1", "a2", "a3", "a4", "a7", "a13"]) {
    const family = await compare(selected);
    assert.equal(family.length, 6);
    assert.equal(family.filter((v) => v.deleted_at).length, 3);
  }
  db.exec("UPDATE assets SET deleted_at = NULL WHERE id IN ('a1','a7')");
  await compare("a4");
});

test("version root preserves missing, cross-project and cyclic parent errors", async (t) => {
  const { store, db } = await fixture(t, 3);
  const check = (id, code) => assert.rejects(store.getAssetVersionHistory("default", id), { code });
  await check("missing", "ASSET_NOT_FOUND");
  db.exec("UPDATE assets SET parent_asset_id='a2' WHERE id='a1'; UPDATE assets SET parent_asset_id='a1' WHERE id='a2'");
  await check("a1", "VERSION_CYCLE");
  db.exec("UPDATE assets SET parent_asset_id='absent' WHERE id='a2'");
  await check("a1", "VERSION_PARENT_NOT_FOUND");
  db.exec("UPDATE assets SET project_id='other', id='absent' WHERE id='a3'");
  await check("a1", "VERSION_PROJECT_MISMATCH");
});

test("current libraries gain the covering index once without migration, backup or pending verify", async (t) => {
  const { db, options } = await fixture(t, 4);
  const metadata = () => ({
    version: db.prepare("SELECT value FROM library_meta WHERE key='schema_version'").pluck().get(),
    verify: db.prepare("SELECT value FROM library_meta WHERE key='schema_upgrade_verify'").get(),
    migrations: db.prepare("SELECT * FROM schema_migrations ORDER BY version").all(),
  });
  const before = metadata();
  assert.equal(Number(before.version), CURRENT_SCHEMA_VERSION);
  db.exec("DROP INDEX assets_project_status_idx");
  const reopen = () => {
    createSqliteAssetStore(options).close();
    assert.deepEqual(metadata(), before);
    assert.equal(existsSync(join(options.libraryDir, ".schema-backups")), false);
    assert.ok(db.pragma("index_list(assets)").some((row) => row.name === "assets_project_status_idx"));
    return db.pragma("schema_version", { simple: true });
  };
  assert.equal(reopen(), reopen(), "second open made no schema changes");
});

// Trace executed statements with their real bindings, including dynamically
// assembled page SQL. EXPLAIN only after restoring the original methods.
async function explainCalls(db, call) {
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
  let result;
  try {
    result = await call();
  } finally {
    Object.assign(prototype, original);
  }
  const plans = calls.map(({ sql, args }) => ({
    sql, steps: db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...args).map((row) => row.detail),
  }));
  return { result, plans };
}

function assetSteps({ sql, steps }) {
  const names = new Set(["assets"]);
  for (const match of sql.matchAll(/\b(?:FROM|JOIN)\s+assets\s+(?:AS\s+)?(\w+)/gi)) {
    if (!/^(WHERE|INDEXED|ON|ORDER|LIMIT|JOIN|LEFT|CROSS)$/i.test(match[1])) names.add(match[1]);
  }
  return steps.filter((step) => names.has(/^(?:SCAN|SEARCH) (\w+)/.exec(step)?.[1]));
}

function assertBounded(plans, label) {
  assert.ok(plans.some((plan) => assetSteps(plan).length), `${label} did not exercise assets`);
  for (const plan of plans) {
    for (const step of assetSteps(plan)) {
      // The sorted stack page may stream the live time index until its LIMIT.
      // Only the actual ordered member page is eligible for this exception.
      const orderedStack = label === "stack page" && /sm\.position AS stack_position/i.test(plan.sql)
        && /sm\.stack_id = @stackId/i.test(plan.sql)
        && /ORDER BY a\.created_at DESC, a\.id DESC\s+LIMIT/i.test(plan.sql);
      const bounded = /\bid=\?/.test(step) || /\bgroup_name=\?/.test(step)
        || (orderedStack && /\barchived=\?/.test(step) && !plan.steps.some((s) => /TEMP B-TREE FOR ORDER BY/.test(s)));
      assert.ok(/^SEARCH /.test(step) && /\bproject_id=\?/.test(step) && bounded,
        `${label}: unbounded assets access: ${step}\n${plan.sql}`);
    }
  }
}

function populateRelations(db) {
  db.exec(`
    INSERT INTO asset_stacks(project_id,id,created_at,updated_at,sort_created_at) VALUES ('default','s','2026-01-01','2026-01-01','2026-01-02');
    INSERT INTO asset_stack_members(project_id,stack_id,asset_id,position,added_at)
      SELECT project_id,'s',id,rowid-1,created_at FROM assets WHERE rowid <= 1024;
    UPDATE assets SET parent_asset_id='a2' WHERE rowid BETWEEN 3 AND 102;
    INSERT INTO asset_versions(project_id,asset_id,parent_asset_id,created_at)
      SELECT project_id,id,parent_asset_id,created_at FROM assets WHERE parent_asset_id IS NOT NULL;
    INSERT INTO generation_events(project_id,id,output_asset_id,provider,conversation_id,created_at)
      SELECT project_id,'e'||id,id,'chatgpt',CASE WHEN rowid <= 4 THEN 'chat' ELSE '' END,created_at FROM assets;
    INSERT INTO generation_relations(project_id,child_generation_id,parent_generation_id,relation_type,created_at)
      VALUES ('default','ea1','ea2','derived_from','2026-01-01');
    INSERT INTO generation_relation_candidates(project_id,child_generation_id,parent_generation_id,created_at,updated_at)
      SELECT project_id,'ea'||rowid,'ea'||(rowid+1),created_at,updated_at FROM assets WHERE rowid < 4096;
  `);
}

test("point reads and first pages stay bounded on an unanalyzed multi-thousand asset library", async (t) => {
  const { db, store } = await fixture(t);
  populateRelations(db);
  const page = { limit: 100, sort: "newest", cardRows: true };
  const trace = async (label, call) => {
    const { result, plans } = await explainCalls(db, call);
    assertBounded(plans, label);
    return { result, plans };
  };
  await trace("detail", () => store.getAsset("default", "a1"));
  await trace("recipes", () => store.getRecipeSnapshotHistory("default", "a1"));
  for (const [id, length] of [["a1", 1], ["a102", 101]]) {
    const { result, plans } = await trace("versions", () => store.getAssetVersionHistory("default", id));
    assert.equal(result.versions.length, length);
    assert.ok(plans.length <= 4, "no per-version recipe, tag or child lookups");
    const steps = plans.flatMap((plan) => plan.steps);
    assert.ok(steps.some((s) => /COVERING INDEX .*\bparent_asset_id=\?/.test(s)), steps.join("\n"));
    assert.ok(steps.some((s) => /SEARCH r .*\basset_id=\?/.test(s)), steps.join("\n"));
    const ancestry = plans.filter((plan) => /version_chain/.test(plan.sql)).flatMap(assetSteps);
    assert.ok(ancestry.length >= 2);
    for (const step of ancestry) assert.match(step, /COVERING INDEX/);
  }
  const history = await trace("generation-history", () => store.getAssetGenerationHistory("default", "a1"));
  assert.ok(history.result.output_assets.length >= 2);
  const edges = history.plans.flatMap((plan) => plan.steps).filter((s) => /^(SEARCH|SCAN) (gr|generation_relation_candidates)\b/.test(s));
  assert.ok(edges.length >= 4);
  for (const step of edges) assert.match(step, /\b(child_generation_id|parent_generation_id|rowid)=\?/);
  const summary = await trace("stack summary", () => store.getAssetStack("default", "s"));
  assert.ok(summary.result.count > 500);
  for (const step of summary.plans.flatMap(assetSteps)) assert.match(step, /COVERING INDEX/);
  const stack = await trace("stack page", () => store.listAssetStackAssets("default", "s", page));
  assert.equal(stack.result.assets.length, 100);
  assert.equal(stack.result.page.total, summary.result.count);
  const group = await trace("group page", () => store.listAssetPage({ ...page, projectId: "default", group: "G", collapseStacks: true }));
  assert.ok(group.result.assets.some((asset) => asset.stack?.count === summary.result.count));
  const badge = group.plans.find((plan) => /stack_stats AS/.test(plan.sql));
  assert.ok(badge && assetSteps(badge).length);
  for (const step of assetSteps(badge)) assert.match(step, /COVERING INDEX/);
  const grouped = group.plans.flatMap(assetSteps).filter((s) => /\bgroup_name=\?/.test(s) || /^SEARCH status /.test(s));
  assert.ok(grouped.some((s) => /\bgroup_name=\?/.test(s)));
  for (const step of grouped) assert.match(step, /COVERING INDEX/);
  const counts = await explainCalls(db, () => store.listGroups());
  const groupCounts = counts.plans.find((plan) => /FROM groups g/.test(plan.sql));
  assert.ok(groupCounts && assetSteps(groupCounts).length);
  for (const step of assetSteps(groupCounts)) assert.match(step, /COVERING INDEX/);
  const active = await trace("asset status", () => store.isAssetActive("default", "a1"));
  for (const step of active.plans.flatMap(assetSteps)) assert.match(step, /COVERING INDEX/);
  const learning = await trace("learning libraries", () => store.listLearningLibraries("default"));
  for (const step of learning.plans.flatMap(assetSteps)) assert.match(step, /COVERING INDEX/);
});

test("the guard rejects project-only index searches and scans even with renamed aliases", async (t) => {
  const { db } = await fixture(t, 12);
  for (const sql of [
    "SELECT * FROM assets AS other WHERE other.project_id = 'default'",
    "SELECT * FROM assets a NOT INDEXED WHERE a.project_id = 'default'",
  ]) {
    const steps = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all().map((row) => row.detail);
    assert.throws(() => assertBounded([{ sql, steps }], "detail"), /unbounded assets access/);
  }
});

test("candidate lookup preserves both directions, ordering and duplicate suppression", async (t) => {
  const { store, db } = await fixture(t);
  populateRelations(db);
  const history = await store.getAssetGenerationHistory("default", "a1");
  assert.deepEqual(history.context_relation_candidates.map((row) => row.child_generation_id), ["ea3"]);
  const expected = db.prepare(`
    SELECT * FROM generation_relation_candidates WHERE project_id = 'default'
      AND (child_generation_id IN ('ea2','ea3') OR parent_generation_id IN ('ea2','ea3'))
    ORDER BY child_generation_id, confidence DESC, parent_generation_id
  `).all().map(generationRelationCandidateFromRow);
  const result = sqliteGenerationCandidatesForEvents(db, "default", [{ id: "ea2" }, { id: "ea3" }, { id: "ea2" }]);
  assert.equal(expected.length, 3);
  assert.deepEqual(result, expected);
  // ea2 -> ea3 is context-only. ea3 -> ea4 must not expand the graph again.
  const withContext = sqliteGenerationCandidatesForEvents(db, "default", [{ id: "ea1" }], [{ id: "ea2" }, { id: "ea3" }]);
  assert.deepEqual(withContext, expected.slice(0, 2));
});

function countWorkers(t) {
  let count = 0;
  const hook = createHook({ init(_, type) { if (type === "WORKER") count += 1; } });
  hook.enable();
  t.after(() => hook.disable());
  return () => count;
}

test("warm navigation uses only data_version, including after derivative commits and their journal flush", async (t) => {
  const { db, store } = await fixture(t);
  const workers = countWorkers(t);
  const [first, second] = await Promise.all([store.listNavigationStats(), store.listNavigationStats()]);
  assert.equal(workers(), 1);
  assert.deepEqual(first, second);
  first.total = -1;
  await store.completeDerivativeJob({ project_id: "default", asset_id: "a1" }, {
    width: 80, height: 60, palette: [], animated: false,
  });
  await store.libraryRevision();
  const { result, plans } = await explainCalls(db, () => store.listNavigationStats());
  assert.deepEqual(result, second);
  assert.equal(workers(), 1, "cache hit must not launch another reader");
  assert.ok(plans.length > 0);
  for (const { sql, steps } of plans) {
    assert.match(sql, /^PRAGMA data_version/i);
    assert.deepEqual(steps, []);
  }
  await store.toggleFavorite("default", "a1");
  assert.equal((await store.listNavigationStats()).favorites, 1);
  assert.equal(workers(), 2, "real navigation changes still invalidate the cache");
});

const turn = () => new Promise((resolve) => setImmediate(resolve));

test("navigation returns under continuous writes, coalesces queued reads and refreshes after the last commit", async (t) => {
  const { db, store } = await fixture(t);
  const workers = countWorkers(t);
  const update = db.prepare("UPDATE assets SET favorite=? WHERE id IN ('a1','a2')");
  const initial = store.listNavigationStats();
  await turn();
  assert.equal(workers(), 1);
  update.run(1);
  const queued = [store.listNavigationStats(), store.listNavigationStats()];
  let writes = 0;
  const timer = setInterval(() => update.run(++writes % 2), 1);
  const [a, b, c] = await Promise.all([initial, ...queued]).finally(() => clearInterval(timer));
  assert.ok(writes >= 3);
  assert.ok([0, 2].includes(a.favorites));
  assert.ok([0, 2].includes(b.favorites));
  assert.deepEqual(b, c);
  assert.notEqual(b, c);
  assert.equal(workers(), 2);
  update.run(1);
  db.exec("UPDATE assets SET favorite=1 WHERE id='a3'");
  const current = await store.listNavigationStats();
  assert.equal(current.favorites, 3);
  assert.deepEqual(await store.listNavigationStats(), current);
  assert.equal(workers(), 3);
});

test("closing the store cancels both the current navigation reader and its queued refresh", async (t) => {
  const { store, db } = await fixture(t);
  const running = store.listNavigationStats();
  await turn();
  db.exec("UPDATE assets SET favorite=1 WHERE id='a1'");
  const waiting = store.listNavigationStats();
  store.close();
  await Promise.all([running, waiting].map((read) => assert.rejects(read, { code: "STORE_CLOSED" })));
});

test("a failed navigation read does not poison the cache or block the next snapshot", async (t) => {
  const { store, db } = await fixture(t, 14);
  db.exec("UPDATE assets SET source_json = 'invalid' WHERE id='a7'");
  await assert.rejects(store.listNavigationStats(), /malformed JSON/i);
  db.exec("UPDATE assets SET source_json = '{}' WHERE id='a7'");
  assert.equal((await store.listNavigationStats()).trash, 2);
});
