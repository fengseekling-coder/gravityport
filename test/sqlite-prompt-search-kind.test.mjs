import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { assetFieldsMatchSearchKind, assetMatchesSearchKind, assetSearchKind, dominantPromptSearchKind } from "../lib/asset-search.mjs";
import { createSqliteAssetStore, sqliteDatabasePath } from "../lib/sqlite-asset-store.mjs";
import {
  DERIVED_PROMPT_SEARCH_KIND_MARKER,
  DERIVED_PROMPT_SEARCH_KIND_VERSION,
  derivePromptSearchKindsBatched,
  ensurePromptSearchKindTable,
  PROMPT_SEARCH_KIND_WALK_SQL,
  searchKindConditionSql,
} from "../lib/sqlite-store/prompt-search-kind.mjs";
import { CURRENT_SCHEMA_VERSION, openDatabase } from "../lib/sqlite-store/schema.mjs";
import { uniquePngBytes } from "./helpers/unique-image.mjs";
import { deferTestPathRemoval } from "./test-cleanup.mjs";

// Kind searches (海报 / logo / 包装 …) keep a candidate when a structured field
// names the kind or the prompt's dominant kind is that kind. The prompt half is
// now stored in asset_prompt_search_kinds and the structured half runs as SQL;
// every test here holds the results to the JavaScript rule the old SQL
// function applied (assetMatchesSearchKind), in every state the stored kinds
// can be in.

const KINDS = ["logo", "poster", "icon", "banner", "cover", "avatar", "illustration", "photo", "mockup", "packaging", "ui", "wallpaper"];
const ALIASES = [
  "logo", "logomark", "brandmark", "brand mark", "品牌logo", "品牌 logo", "品牌标志", "品牌标识", "徽标", "标志", "标识",
  "poster", "海报", "icon", "图标", "banner", "横幅", "条幅", "cover", "封面", "avatar", "头像",
  "illustration", "illustrative", "插画", "photo", "photograph", "photography", "照片", "摄影",
  "mockup", "样机", "packaging", "package design", "包装", "ui", "interface", "界面", "wallpaper", "壁纸",
];
const NEAR_MISSES = ["logos", "uix", "build", "guide", "photographer", "covers", "icons", "packaged", "brand", "mark", "品牌", "标", "封", "画", "ui2", "_ui", "ui_"];
// Characters around which ASCII folding and the locale fold could disagree,
// plus separators the joined SQL string uses.
const MARKS = [" ", "  ", "-", "_", "/", ".", "\u00A0", "\u3000", "\u00E9", "\u00C9", "\u00DF", "\u03A3", "\u0131", "\u017F",
  "\u0130", "\u212A", "\u0307", "\u0301", "\uFF21", "\uFF4C", "\u001F", "\u0001", "*", "?", "[", "]", "%", "\uD83D\uDE00", "\u2160", "\u01C5"];
const CJK = [..."品牌标志识徽海报图标横幅条封面头像插画照片摄影样机包装界壁纸的一个设计"];
const ALNUM = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";

function seeded(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6D2B79F5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randomText(random, maxTokens) {
  const pick = (list) => list[Math.floor(random() * list.length)];
  const recase = (text) => [...text].map((char) => (random() < 0.35 ? char.toUpperCase() : char)).join("");
  const parts = [];
  const count = Math.floor(random() * maxTokens);
  for (let index = 0; index < count; index += 1) {
    const roll = random();
    if (roll < 0.3) parts.push(recase(pick(ALIASES)));
    else if (roll < 0.42) parts.push(recase(pick(NEAR_MISSES)));
    else if (roll < 0.6) parts.push(Array.from({ length: 1 + Math.floor(random() * 6) }, () => ALNUM[Math.floor(random() * ALNUM.length)]).join(""));
    else if (roll < 0.72) parts.push(Array.from({ length: 1 + Math.floor(random() * 3) }, () => pick(CJK)).join(""));
    else parts.push(pick(MARKS));
    if (random() < 0.5) parts.push(pick(MARKS));
  }
  return parts.join("");
}

function fieldsDatabase(t) {
  const database = openDatabase(":memory:");
  t.after(() => database.close());
  database.exec(`
    CREATE TABLE library_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL);
    CREATE TABLE assets (
      project_id TEXT NOT NULL, id TEXT NOT NULL, asset TEXT NOT NULL, prompt TEXT NOT NULL,
      skill TEXT NOT NULL, style TEXT NOT NULL, theme TEXT NOT NULL, group_name TEXT NOT NULL,
      category TEXT NOT NULL, tags_text TEXT NOT NULL, PRIMARY KEY (project_id, id)
    );
  `);
  ensurePromptSearchKindTable(database);
  return database;
}

// No stored kinds in this table set, so the condition is (structured fields,
// then the prompt's kind); every prompt is empty, which names no kind — what
// is left is the structured half alone, in SQL.
function assertFieldsAgree(database, rows) {
  const insert = database.prepare(`
    INSERT INTO assets (project_id, id, asset, prompt, skill, style, theme, group_name, category, tags_text)
    VALUES ('p', @id, @asset, '', @skill, @style, @theme, @group_name, @category, @tags_text)
  `);
  database.exec("DELETE FROM assets");
  database.transaction(() => rows.forEach((row) => insert.run(row)))();
  for (const kind of KINDS) {
    const params = {};
    const condition = searchKindConditionSql(database, { alias: "a", kind, kindParam: "kind", params });
    const actual = new Set(database.prepare(`SELECT a.id FROM assets a WHERE ${condition}`).pluck().all(params));
    for (const row of rows) {
      const expected = assetFieldsMatchSearchKind({
        asset: row.asset,
        id: row.id,
        skill: row.skill,
        style: row.style,
        theme: row.theme,
        group: row.group_name,
        category: row.category,
        tags: row.tags_text.split("\u001f").filter(Boolean),
      }, kind);
      assert.equal(actual.has(row.id), expected, `kind ${kind} differs for ${JSON.stringify(row)}`);
    }
  }
}

test("the SQL structured-field test agrees with the JavaScript rule on random fields", (t) => {
  const database = fieldsDatabase(t);
  const random = seeded(20261211);
  for (let round = 0; round < 4; round += 1) {
    const rows = Array.from({ length: 4000 }, (_, index) => ({
      id: `r${round}-${index}-${randomText(random, 2).replace(/[^a-z0-9]/gi, "")}`,
      asset: randomText(random, 4),
      skill: randomText(random, 3),
      style: randomText(random, 3),
      theme: randomText(random, 3),
      group_name: randomText(random, 3),
      category: randomText(random, 3),
      tags_text: Array.from({ length: Math.floor(random() * 4) }, () => randomText(random, 3)).join("\u001f"),
    }));
    assertFieldsAgree(database, rows);
  }
});

test("the SQL structured-field test agrees with the JavaScript rule next to every code point", (t) => {
  const database = fieldsDatabase(t);
  const rows = [];
  // Every BMP code point and a sample of the astral planes, placed where a
  // case mapping could join or split an alias: on both sides of ASCII aliases,
  // inside a CJK alias, inside a mixed alias, and next to the tag separator.
  for (let codePoint = 0; codePoint <= 0x10FFFF; codePoint += codePoint < 0x10000 ? 1 : 257) {
    if (codePoint >= 0xD800 && codePoint <= 0xDFFF) continue;
    const char = String.fromCodePoint(codePoint);
    rows.push({
      id: `cp${codePoint.toString(16)}`,
      asset: `${char}logo${char}`,
      skill: `u${char}i${char}ui`,
      style: `${char}cover`,
      theme: `封${char}面`,
      group_name: `品牌${char}logo`,
      category: `icon${char}`,
      tags_text: `${char}\u001fposter${char}\u001f${char}ui`,
    });
  }
  assertFieldsAgree(database, rows);
});

// ---- store-level states -----------------------------------------------------

const QUERIES = ["poster", "logo", "海报", "包装", "icon", "ui", "photo"];
// Every prompt carries every query word, so each query's text candidates are
// all live assets and the kind rule alone decides; the order varies, so the
// prompt's dominant kind varies too.
const SUFFIX_WORDS = ["poster", "logo", "海报", "包装", "icon", "ui", "photo"];

function randomPrompt(random) {
  const words = [...SUFFIX_WORDS].sort(() => random() - 0.5);
  return `${randomText(random, 10)} ${words.join(" ")} ${randomText(random, 4)}`.trim();
}

function randomPatch(random) {
  const maybe = (text) => (random() < 0.6 ? "" : text);
  return {
    prompt: randomPrompt(random),
    theme: maybe(randomText(random, 3)).slice(0, 60),
    style: maybe(randomText(random, 3)).slice(0, 60),
    skill: maybe(randomText(random, 3)).slice(0, 60),
    category: maybe(randomText(random, 3)).slice(0, 60),
    tags: random() < 0.5 ? [] : Array.from({ length: 1 + Math.floor(random() * 2) }, () => randomText(random, 2).trim().slice(0, 30)).filter(Boolean),
  };
}

const FILE_NAMES = ["logo-mark", "poster-a", "icon_set", "ui-kit", "photo", "brandmark", "untitled", "封面草图", "包装盒", "LOGO2", "covers"];

async function kindFixture(t, count = 30, seed = 7) {
  const root = await mkdtemp(join(tmpdir(), "mosa-prompt-kind-"));
  deferTestPathRemoval(root, { recursive: true, force: true });
  const sources = join(root, "generated-images");
  await mkdir(sources, { recursive: true });
  const store = createSqliteAssetStore({
    projectRoot: root,
    managerDir: join(root, "mosa"),
    libraryDir: join(root, "library"),
    initializeFreshLibrary: true,
  });
  t.after(() => store.close());
  const random = seeded(seed);
  const ids = [];
  for (let index = 0; index < count; index += 1) {
    const file = join(sources, `source-${index}.png`);
    await writeFile(file, await uniquePngBytes(1000 + index));
    const created = await store.createAsset({ imagePath: file, fileName: `${FILE_NAMES[index % FILE_NAMES.length]}-${index}.png` });
    await store.updateMetadata("default", created.id, randomPatch(random));
    ids.push(created.id);
  }
  const database = openDatabase(sqliteDatabasePath(join(root, "library")));
  t.after(() => database.close());
  return { store, database, ids, random };
}

async function hits(store, query) {
  const found = new Set();
  let cursor = null;
  for (;;) {
    const page = await store.listAssetPage({ projectId: "default", query, limit: 7, ...(cursor ? { cursor } : {}) });
    for (const asset of page.assets) found.add(asset.id);
    cursor = page.page?.nextCursor;
    if (!cursor) break;
  }
  return found;
}

async function assertKindResults(store, ids, label) {
  const assets = await Promise.all(ids.map((id) => store.getAsset("default", id)));
  for (const query of QUERIES) {
    const kind = assetSearchKind(query);
    assert.ok(kind, `${query} is a kind query`);
    const expected = new Set(assets.filter((asset) => assetMatchesSearchKind(asset, kind)).map((asset) => asset.id));
    assert.deepEqual(await hits(store, query), expected, `${label}: results for ${query}`);
  }
}

function storedKinds(database) {
  return new Map(database.prepare("SELECT asset_id, kind FROM asset_prompt_search_kinds").all().map((row) => [row.asset_id, row.kind]));
}

function assertStoredKindsCorrect(database, label) {
  const prompts = database.prepare("SELECT id, prompt FROM assets").all();
  const stored = storedKinds(database);
  for (const row of prompts) {
    if (!stored.has(row.id)) continue;
    assert.equal(stored.get(row.id), dominantPromptSearchKind(row.prompt), `${label}: stored kind of ${row.id}`);
  }
  return { assets: prompts.length, stored: stored.size };
}

function marker(database) {
  return database.prepare("SELECT value FROM library_meta WHERE key = ?").pluck().get(DERIVED_PROMPT_SEARCH_KIND_MARKER);
}

async function deriveUntil(database, stopAfterBatches) {
  const controller = new AbortController();
  let batches = 0;
  return derivePromptSearchKindsBatched(database, {
    batchSize: 4,
    signal: controller.signal,
    onBatchCommitted: () => {
      batches += 1;
      if (batches >= stopAfterBatches) controller.abort();
    },
  });
}

test("kind searches return the same assets whether kinds are stored, missing, half filled, stale or being re-derived", async (t) => {
  const { store, database, ids } = await kindFixture(t);
  assert.equal(marker(database), DERIVED_PROMPT_SEARCH_KIND_VERSION, "a new library trusts its stored kinds");
  assert.deepEqual(assertStoredKindsCorrect(database, "written"), { assets: ids.length, stored: ids.length }, "every write stored its kind");
  await assertKindResults(store, ids, "all stored");

  database.exec("DELETE FROM asset_prompt_search_kinds");
  await assertKindResults(store, ids, "none stored");

  await deriveUntil(database, 2);
  const partial = assertStoredKindsCorrect(database, "half filled");
  assert.ok(partial.stored > 0 && partial.stored < ids.length, `the fill stopped part way (${partial.stored} of ${ids.length})`);
  await assertKindResults(store, ids, "half filled");

  const filled = await derivePromptSearchKindsBatched(database, { batchSize: 4 });
  assert.equal(filled.filled, ids.length - partial.stored, "the fill picks up where it stopped");
  assert.deepEqual(assertStoredKindsCorrect(database, "filled"), { assets: ids.length, stored: ids.length });
  await assertKindResults(store, ids, "filled");

  // A rule change: every stored kind is wrong and the marker names another rule.
  database.prepare("UPDATE asset_prompt_search_kinds SET kind = 'poster'").run();
  database.prepare("UPDATE library_meta SET value = 'stale-rule' WHERE key = ?").run(DERIVED_PROMPT_SEARCH_KIND_MARKER);
  await assertKindResults(store, ids, "stale rule");
  await deriveUntil(database, 2);
  assert.ok(marker(database).startsWith(`pending:${DERIVED_PROMPT_SEARCH_KIND_VERSION}:`), "an interrupted re-derivation stays pending");
  await assertKindResults(store, ids, "re-derivation interrupted");
  const rederived = await derivePromptSearchKindsBatched(database, { batchSize: 4 });
  assert.ok(rederived.recomputed > 0, "the re-derivation rewrote stale kinds");
  assert.equal(marker(database), DERIVED_PROMPT_SEARCH_KIND_VERSION, "the last page restores the marker");
  assert.deepEqual(assertStoredKindsCorrect(database, "re-derived"), { assets: ids.length, stored: ids.length });
  await assertKindResults(store, ids, "re-derived");
});

test("a prompt changed by a writer that knows nothing of stored kinds never leaves a stale kind", async (t) => {
  const { store, database, ids, random } = await kindFixture(t, 16, 11);
  const changed = ids.filter((_, index) => index % 2 === 0);
  // What an older build (or an MCP server started before an update) does: it
  // writes the prompt and nothing else.
  const update = database.prepare("UPDATE assets SET prompt = ? WHERE project_id = 'default' AND id = ?");
  for (const id of changed) update.run(`${randomText(random, 6)} 包装 logo poster 海报 icon ui photo`, id);
  const stored = storedKinds(database);
  for (const id of changed) assert.equal(stored.has(id), false, `the trigger dropped the stored kind of ${id}`);
  assertStoredKindsCorrect(database, "after raw writes");
  await assertKindResults(store, ids, "after raw prompt writes");
  // Writes that leave the prompt as it is keep the stored kind.
  const kept = ids[1];
  database.prepare("UPDATE assets SET prompt = prompt, theme = 'poster' WHERE project_id = 'default' AND id = ?").run(kept);
  assert.equal(storedKinds(database).has(kept), true, "an unchanged prompt keeps its stored kind");
  await derivePromptSearchKindsBatched(database);
  assert.deepEqual(assertStoredKindsCorrect(database, "refilled"), { assets: ids.length, stored: ids.length });
  await assertKindResults(store, ids, "refilled");
});

test("store writes keep the stored kind in step with the prompt", async (t) => {
  const { store, database, ids } = await kindFixture(t, 4, 13);
  const [first, second] = ids;
  // Same kind before and after: the trigger drops it, the write puts it back.
  await store.updateMetadata("default", first, { prompt: "poster for a jazz night, poster grid" });
  await store.updateMetadata("default", first, { prompt: "poster with a new headline" });
  assert.equal(storedKinds(database).get(first), "poster");
  await store.updateMetadata("default", first, { prompt: "a 包装 study, then a poster" });
  assert.equal(storedKinds(database).get(first), "packaging");
  await store.updateMetadata("default", first, { favorite: true });
  assert.equal(storedKinds(database).get(first), "packaging", "a save that keeps the prompt keeps the kind");
  await store.updateMetadata("default", first, { prompt: "nothing in particular" });
  assert.equal(storedKinds(database).get(first), "", "a prompt that names no kind stores an empty kind");
  // While the marker names another rule, writers store nothing.
  database.prepare("UPDATE library_meta SET value = 'stale-rule' WHERE key = ?").run(DERIVED_PROMPT_SEARCH_KIND_MARKER);
  await store.updateMetadata("default", second, { prompt: "an icon sheet" });
  assert.equal(storedKinds(database).has(second), false, "no kind stored under another rule's marker");
  database.prepare("UPDATE library_meta SET value = ? WHERE key = ?").run(DERIVED_PROMPT_SEARCH_KIND_VERSION, DERIVED_PROMPT_SEARCH_KIND_MARKER);
  // Deleting an asset for good drops its stored kind with it.
  await store.deleteAsset("default", first);
  await store.permanentlyDeleteAsset("default", first);
  assert.equal(storedKinds(database).has(first), false, "the stored kind goes with the asset");
});

test("another rule taking a re-derivation over stops this one, and searches stay right", async (t) => {
  const { store, database, ids } = await kindFixture(t, 12, 17);
  database.prepare("UPDATE library_meta SET value = 'stale-rule' WHERE key = ?").run(DERIVED_PROMPT_SEARCH_KIND_MARKER);
  let batches = 0;
  const stats = await derivePromptSearchKindsBatched(database, {
    batchSize: 4,
    onBatchCommitted: () => {
      batches += 1;
      if (batches === 1) {
        database.prepare("UPDATE library_meta SET value = 'pending:another-rule' WHERE key = ?").run(DERIVED_PROMPT_SEARCH_KIND_MARKER);
      }
    },
  });
  assert.equal(batches, 1, "the walk stops at its next page");
  assert.equal(stats.filled, 0, "and does not go on to fill");
  assert.equal(marker(database), "pending:another-rule");
  await assertKindResults(store, ids, "taken over");
});

test("a library from before stored kinds upgrades in place, fills in the background, and stays put after", async (t) => {
  const { store, database, ids } = await kindFixture(t, 14, 19);
  store.close();
  dropStoredKinds(database);
  database.prepare("DELETE FROM library_meta WHERE key = ?").run(DERIVED_PROMPT_SEARCH_KIND_MARKER);
  const libraryDir = join(database.name, "..");
  const reopened = createSqliteAssetStore({ projectRoot: join(libraryDir, ".."), managerDir: join(libraryDir, "..", "mosa"), libraryDir });
  t.after(() => reopened.close());
  assert.equal(marker(database), DERIVED_PROMPT_SEARCH_KIND_VERSION, "the open creates the table and trusts it at once");
  assert.equal(storedKinds(database).size, 0, "the open writes no kinds");
  await assertKindResults(reopened, ids, "upgraded, not filled");
  await reopened.startDeferredMaintenance();
  assert.deepEqual(assertStoredKindsCorrect(database, "maintained"), { assets: ids.length, stored: ids.length });
  await assertKindResults(reopened, ids, "upgraded and filled");
  // Idempotent: the structure pass and the fill change nothing a second time.
  ensurePromptSearchKindTable(database);
  ensurePromptSearchKindTable(database);
  assert.deepEqual(await derivePromptSearchKindsBatched(database), { recomputed: 0, filled: 0 });
  assert.equal(marker(database), DERIVED_PROMPT_SEARCH_KIND_VERSION);
  const objects = database.prepare("SELECT type, name FROM sqlite_master WHERE name LIKE '%prompt_search_kind%' ORDER BY name").all();
  assert.deepEqual(objects, [
    { type: "table", name: "asset_prompt_search_kinds" },
    { type: "trigger", name: "assets_prompt_search_kind_delete" },
    { type: "trigger", name: "assets_prompt_search_kind_insert" },
    { type: "trigger", name: "assets_prompt_search_kind_update" },
  ]);
});

// What a library looks like to a build from before stored kinds.
function dropStoredKinds(database) {
  database.exec(`
    DROP TRIGGER assets_prompt_search_kind_update;
    DROP TRIGGER assets_prompt_search_kind_insert;
    DROP TRIGGER assets_prompt_search_kind_delete;
    DROP TABLE asset_prompt_search_kinds;
  `);
  database.prepare("DELETE FROM library_meta WHERE key = ?").run(DERIVED_PROMPT_SEARCH_KIND_MARKER);
}

async function expectedKindHits(store, ids, query) {
  const kind = assetSearchKind(query);
  const assets = await Promise.all(ids.map((id) => store.getAsset("default", id)));
  return new Set(assets.filter((asset) => assetMatchesSearchKind(asset, kind)).map((asset) => asset.id));
}

test("a re-derivation restores the marker only if no other walk took it over, even one with the same rule", async (t) => {
  const { store, database, ids } = await kindFixture(t, 12, 23);
  database.prepare("UPDATE library_meta SET value = 'stale-rule' WHERE key = ?").run(DERIVED_PROMPT_SEARCH_KIND_MARKER);
  let batches = 0;
  await derivePromptSearchKindsBatched(database, {
    batchSize: 4,
    onBatchCommitted: () => {
      batches += 1;
      if (batches !== 1) return;
      // Meanwhile another rule re-derives the whole library (every kind now
      // follows that rule), and then an opener with this walk's own rule marks
      // a re-derivation of its own as pending and stops part way.
      database.prepare("UPDATE asset_prompt_search_kinds SET kind = 'poster'").run();
      database.prepare("UPDATE library_meta SET value = ? WHERE key = ?").run(`pending:${DERIVED_PROMPT_SEARCH_KIND_VERSION}`, DERIVED_PROMPT_SEARCH_KIND_MARKER);
    },
  });
  assert.equal(batches, 1, "the walk stops at its next page instead of finishing someone else's walk");
  assert.notEqual(marker(database), DERIVED_PROMPT_SEARCH_KIND_VERSION, "and never restores the marker over kinds it did not compute");
  await assertKindResults(store, ids, "taken over by the same rule");
  await derivePromptSearchKindsBatched(database, { batchSize: 4 });
  assert.equal(marker(database), DERIVED_PROMPT_SEARCH_KIND_VERSION);
  assert.deepEqual(assertStoredKindsCorrect(database, "re-derived after the takeover"), { assets: ids.length, stored: ids.length });
  await assertKindResults(store, ids, "re-derived after the takeover");
});

test("a kind search reads the marker in the same snapshot as the stored kinds", async (t) => {
  const { store, database, ids } = await kindFixture(t, 12, 29);
  for (const query of ["icon", "poster", "海报"]) {
    const params = {};
    const condition = searchKindConditionSql(database, { alias: "a", kind: assetSearchKind(query), kindParam: "kind", params });
    const select = database.prepare(`SELECT a.id FROM assets a WHERE a.project_id = 'default' AND ${condition}`).pluck();
    // Built while the marker was this rule's; another rule then marks its
    // re-derivation as pending and rewrites the stored kinds before the
    // statement runs.
    database.prepare("UPDATE library_meta SET value = 'pending:another-rule' WHERE key = ?").run(DERIVED_PROMPT_SEARCH_KIND_MARKER);
    database.prepare("UPDATE asset_prompt_search_kinds SET kind = CASE kind WHEN 'icon' THEN 'logo' ELSE 'icon' END").run();
    assert.deepEqual(new Set(select.all(params)), await expectedKindHits(store, ids, query), `results for ${query}`);
    database.prepare("UPDATE library_meta SET value = ? WHERE key = ?").run(DERIVED_PROMPT_SEARCH_KIND_VERSION, DERIVED_PROMPT_SEARCH_KIND_MARKER);
    database.prepare("DELETE FROM asset_prompt_search_kinds").run();
    await derivePromptSearchKindsBatched(database, { batchSize: 4 });
  }
});

test("direct writes that move, delete or reuse an asset key never leave a stale kind", async (t) => {
  const { store, database, ids } = await kindFixture(t, 6, 31);
  const [moved, deleted, replaced] = ids;
  const prompt = (id) => database.prepare("SELECT prompt FROM assets WHERE project_id = 'default' AND id = ?").pluck().get(id);
  // Only possible with foreign keys off: other tables refer to the key.
  database.pragma("foreign_keys = OFF");
  try {
    database.prepare("UPDATE assets SET id = ? WHERE project_id = 'default' AND id = ?").run(`${moved}-moved`, moved);
    assert.equal(storedKinds(database).has(moved), false, "a moved key drops the kind under the old key");
    assert.equal(storedKinds(database).has(`${moved}-moved`), false, "and stores none under the new key");
    database.prepare("DELETE FROM assets WHERE project_id = 'default' AND id = ?").run(deleted);
    assert.equal(storedKinds(database).has(deleted), false, "a delete without the cascade still drops the kind");
    const before = prompt(replaced);
    database.prepare("INSERT OR REPLACE INTO assets SELECT * FROM assets WHERE project_id = 'default' AND id = ?").run(replaced);
    assert.equal(prompt(replaced), before);
    assert.equal(storedKinds(database).has(replaced), false, "a row inserted under a reused key starts without a kind");
  } finally {
    database.pragma("foreign_keys = ON");
  }
  assertStoredKindsCorrect(database, "after direct writes");
  // A raw key change also strands the text index, so the kind filter is
  // checked on its own here, over every asset row.
  const live = ids.filter((id) => id !== moved && id !== deleted).concat(`${moved}-moved`);
  for (const query of QUERIES) {
    const params = {};
    const condition = searchKindConditionSql(database, { alias: "a", kind: assetSearchKind(query), kindParam: "kind", params });
    const actual = new Set(database.prepare(`SELECT a.id FROM assets a WHERE a.project_id = 'default' AND ${condition}`).pluck().all(params));
    assert.deepEqual(actual, await expectedKindHits(store, live, query), `after direct writes: kind filter for ${query}`);
  }
});

test("the background walks seek each page after the first on the assets primary key", async (t) => {
  const { database } = await kindFixture(t, 2, 41);
  const plan = database.prepare(`EXPLAIN QUERY PLAN ${PROMPT_SEARCH_KIND_WALK_SQL.next}`).all("p", "x", 200).map((row) => row.detail);
  const assetsStep = plan.find((detail) => /\ba\b USING/.test(detail));
  assert.match(assetsStep ?? "", /^SEARCH .*\(\(project_id,id\)>\(\?,\?\)\)/, plan.join(" | "));
});

test("an open that loses the upgrade race to an older build still creates the stored kinds", async (t) => {
  const { store, database, ids } = await kindFixture(t, 4, 37);
  store.close();
  // The library as the older build last left it, one schema version back.
  dropStoredKinds(database);
  database.prepare("UPDATE library_meta SET value = ? WHERE key = 'schema_version'").run(String(CURRENT_SCHEMA_VERSION - 1));
  const databasePath = database.name;
  // The older build takes the upgrade lock first and commits the bump while
  // this build waits for the lock (it read the old version before).
  const holder = spawn(process.execPath, ["-e", `
    const Database = require("better-sqlite3");
    const db = new Database(process.argv[1]);
    db.exec("BEGIN IMMEDIATE");
    db.prepare("UPDATE library_meta SET value = ? WHERE key = 'schema_version'").run(process.argv[2]);
    process.stdout.write("locked\\n");
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2500);
    db.exec("COMMIT");
    db.close();
  `, databasePath, String(CURRENT_SCHEMA_VERSION)], { cwd: process.cwd(), stdio: ["ignore", "pipe", "inherit"] });
  const exited = new Promise((resolve) => holder.on("exit", resolve));
  await new Promise((resolve, reject) => {
    holder.stdout.on("data", (chunk) => { if (String(chunk).includes("locked")) resolve(); });
    holder.on("exit", (code) => reject(new Error(`lock holder exited early (${code})`)));
  });
  const libraryDir = join(databasePath, "..");
  const reopened = createSqliteAssetStore({ projectRoot: join(libraryDir, ".."), managerDir: join(libraryDir, "..", "mosa"), libraryDir });
  t.after(() => reopened.close());
  assert.equal(await exited, 0);
  assert.equal(database.prepare("SELECT value FROM library_meta WHERE key = 'schema_version'").pluck().get(), String(CURRENT_SCHEMA_VERSION));
  assert.equal(marker(database), DERIVED_PROMPT_SEARCH_KIND_VERSION, "the losing open still creates the table");
  await reopened.updateMetadata("default", ids[0], { prompt: `poster wall: ${SUFFIX_WORDS.join(" ")}` });
  assert.equal(storedKinds(database).get(ids[0]), "poster", "and writes go on storing kinds");
  await assertKindResults(reopened, ids, "after the lost race");
});

// ---- background walk cost --------------------------------------------------

// A library whose assets table is a view over the real rows. The view's
// condition reads key columns only, so SQLite evaluates it on every row a
// statement visits, before any subquery; it records the keys visited while a
// transaction is open. Each write transaction is then measured by the distinct
// asset keys it visited.
function keyVisitDatabase(t, rows) {
  const database = openDatabase(":memory:");
  t.after(() => database.close());
  let visited = null;
  database.function("visit_asset_row", { deterministic: false }, (projectId, id) => {
    if (database.inTransaction && visited) visited.add(`${projectId}\u0000${id}`);
    return 1;
  });
  database.exec(`
    CREATE TABLE library_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL);
    CREATE TABLE asset_rows (project_id TEXT NOT NULL, id TEXT NOT NULL, prompt TEXT NOT NULL, PRIMARY KEY (project_id, id));
    CREATE VIEW assets AS SELECT project_id, id, prompt FROM asset_rows WHERE visit_asset_row(project_id, id);
    CREATE TABLE asset_prompt_search_kinds (
      project_id TEXT NOT NULL, asset_id TEXT NOT NULL, kind TEXT NOT NULL, PRIMARY KEY (project_id, asset_id)
    ) WITHOUT ROWID;
  `);
  database.prepare("INSERT INTO library_meta (key, value, updated_at) VALUES (?, ?, '')").run(DERIVED_PROMPT_SEARCH_KIND_MARKER, DERIVED_PROMPT_SEARCH_KIND_VERSION);
  const insert = database.prepare("INSERT INTO asset_rows (project_id, id, prompt) VALUES (?, ?, ?)");
  database.transaction(() => rows.forEach((row) => insert.run(row.project_id, row.id, row.prompt)))();
  const original = database.transaction.bind(database);
  const writes = [];
  database.transaction = (fn) => original((...args) => {
    visited = new Set();
    try {
      return fn(...args);
    } finally {
      writes.push(visited.size);
      visited = null;
    }
  });
  return { database, writes };
}

function walkRows(count, seed) {
  const random = seeded(seed);
  return Array.from({ length: count }, (_, index) => ({
    project_id: index % 3 === 0 ? "alpha" : "beta",
    id: `asset-${String(index).padStart(5, "0")}`,
    prompt: randomPrompt(random),
  }));
}

function storeAllKinds(database, keep = () => true) {
  const rows = database.prepare("SELECT project_id, id, prompt FROM asset_rows").all();
  const insert = database.prepare("INSERT INTO asset_prompt_search_kinds (project_id, asset_id, kind) VALUES (?, ?, ?)");
  rows.forEach((row, index) => {
    if (keep(index)) insert.run(row.project_id, row.id, dominantPromptSearchKind(row.prompt));
  });
}

function assertEveryKindStored(database, label) {
  const rows = database.prepare("SELECT project_id, id, prompt FROM asset_rows").all();
  const stored = new Map(database.prepare("SELECT project_id, asset_id, kind FROM asset_prompt_search_kinds").all()
    .map((row) => [`${row.project_id}\u0000${row.asset_id}`, row.kind]));
  for (const row of rows) {
    assert.equal(stored.get(`${row.project_id}\u0000${row.id}`), dominantPromptSearchKind(row.prompt), `${label}: ${row.project_id}/${row.id}`);
  }
  assert.equal(stored.size, rows.length, `${label}: no stored kind without an asset`);
}

test("no write transaction of the background fill covers more than one page of keys, however few kinds are missing", async (t) => {
  const batchSize = 50;
  for (const [label, keep] of [
    ["every kind stored", () => true],
    ["one kind in 97 missing", (index) => index % 97 !== 5],
    ["every kind missing", () => false],
  ]) {
    const { database, writes } = keyVisitDatabase(t, walkRows(1200, 43));
    storeAllKinds(database, keep);
    await derivePromptSearchKindsBatched(database, { batchSize });
    assert.ok(Math.max(0, ...writes) <= batchSize, `${label}: keys per write transaction ${JSON.stringify(writes)}`);
    assertEveryKindStored(database, label);
  }
});

test("the background walks reach an asset whose project and asset ids are both empty", async (t) => {
  for (const batchSize of [2, 200]) {
    const rows = [{ project_id: "", id: "", prompt: "a poster for the night market" }, ...walkRows(5, 47)];
    const { database } = keyVisitDatabase(t, rows);
    await derivePromptSearchKindsBatched(database, { batchSize });
    assertEveryKindStored(database, `filled at page size ${batchSize}`);
    // A rule change re-derives every asset, the empty key included.
    database.prepare("UPDATE asset_prompt_search_kinds SET kind = 'icon'").run();
    database.prepare("UPDATE library_meta SET value = 'stale-rule' WHERE key = ?").run(DERIVED_PROMPT_SEARCH_KIND_MARKER);
    await derivePromptSearchKindsBatched(database, { batchSize });
    assert.equal(marker(database), DERIVED_PROMPT_SEARCH_KIND_VERSION);
    assertEveryKindStored(database, `re-derived at page size ${batchSize}`);
  }
});

test("a prompt another connection changes while a page is worked out is stored from the prompt as it is now", async (t) => {
  const { store, database, ids } = await kindFixture(t, 12, 53);
  database.exec("DELETE FROM asset_prompt_search_kinds");
  const other = openDatabase(database.name);
  t.after(() => other.close());
  const first = database.prepare("SELECT project_id, id, prompt FROM assets ORDER BY project_id, id LIMIT 1").get();
  const replacement = dominantPromptSearchKind(first.prompt) === "icon"
    ? `logo ${SUFFIX_WORDS.join(" ")}`
    : `icon ${SUFFIX_WORDS.join(" ")}`;
  assert.notEqual(dominantPromptSearchKind(replacement), dominantPromptSearchKind(first.prompt));
  // The other connection commits right before the first page's write
  // transaction begins: after this walk worked that page's kinds out.
  const original = database.transaction.bind(database);
  let writes = 0;
  database.transaction = (fn) => {
    const transaction = original(fn);
    return {
      immediate: (...args) => {
        writes += 1;
        if (writes === 1) {
          other.prepare("UPDATE assets SET prompt = ? WHERE project_id = ? AND id = ?").run(replacement, first.project_id, first.id);
        }
        return transaction.immediate(...args);
      },
    };
  };
  try {
    await derivePromptSearchKindsBatched(database, { batchSize: 4 });
  } finally {
    delete database.transaction;
  }
  assert.equal(storedKinds(database).get(first.id), dominantPromptSearchKind(replacement), "the kind follows the new prompt");
  assert.deepEqual(assertStoredKindsCorrect(database, "after a concurrent prompt change"), { assets: ids.length, stored: ids.length });
  await assertKindResults(store, ids, "after a concurrent prompt change");
});
