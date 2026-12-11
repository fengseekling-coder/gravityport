// sqliteGenerationContextEvents feeds the Inspector's generation-history
// request. The first implementation correlated every event in the project
// against its seed conversation, which degrades quadratically for providers
// that record no conversation id (Flow captures): thousands of such events
// kept the main process busy for half a second per selection. The query now
// starts from the asset's own seed conversations and the candidate ids.
//
// These tests pin two things: the output stays exactly what the original query
// returned (compared against a verbatim copy of it, over random data), and the
// cost no longer grows with the number of events that have no conversation.
import assert from "node:assert/strict";
import test from "node:test";

import { generationEventFromRow, sqliteGenerationContextEvents } from "../lib/sqlite-store/generation-rows.mjs";
import { CURRENT_SCHEMA_VERSION, initializeSchema, openDatabase } from "../lib/sqlite-store/schema.mjs";

// Verbatim copy of the pre-optimisation implementation (the reference).
function legacyGenerationContextEvents(database, projectId, assetId, lineageEvents, candidates, limit) {
  if (!limit || !lineageEvents.length) return [];
  const connectedIds = [...new Set(lineageEvents.map((event) => event.id).filter(Boolean))];
  const candidateIds = [...new Set(candidates.flatMap((candidate) => [candidate.child_generation_id, candidate.parent_generation_id]).filter(Boolean))];
  const connectedPlaceholders = connectedIds.map(() => "?").join(",");
  const candidateClause = candidateIds.length
    ? ` OR ge.id IN (${candidateIds.map(() => "?").join(",")})`
    : "";
  return database.prepare(`
    SELECT ge.*
    FROM generation_events ge
    WHERE ge.project_id = ?
      AND ge.id NOT IN (${connectedPlaceholders})
      AND (
        EXISTS (
          SELECT 1 FROM generation_events seed
          WHERE seed.project_id = ge.project_id
            AND seed.output_asset_id = ?
            AND seed.conversation_id != ''
            AND seed.provider = ge.provider
            AND seed.conversation_id = ge.conversation_id
        )${candidateClause}
      )
    ORDER BY ge.created_at, ge.id
    LIMIT ?
  `).all(projectId, ...connectedIds, assetId, ...candidateIds, limit).map(generationEventFromRow);
}

function mulberry32(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function schemaDatabase(t) {
  const database = openDatabase(":memory:");
  t.after(() => database.close());
  initializeSchema(database);
  return database;
}

const insertAssetSql = `
  INSERT OR IGNORE INTO assets (
    project_id, id, asset, original_path, content_sha256, prompt, skill, style, ratio,
    business_fields_json, theme, source_type, source_json, metadata_json, search_text, created_at, updated_at
  ) VALUES (
    @project_id, @id, @asset, @original_path, 'sha', '', '', '', '',
    '{}', '', 'import', '{}', '{}', '', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z'
  )
`;
const insertEventSql = `
  INSERT INTO generation_events (
    project_id, id, output_asset_id, provider, conversation_id, message_id, turn_index, model,
    user_prompt, effective_prompt, references_json, evidence_json, created_at
  ) VALUES (
    @project_id, @id, @output_asset_id, @provider, @conversation_id, @message_id, @turn_index, @model,
    @user_prompt, @effective_prompt, @references_json, @evidence_json, @created_at
  )
`;

function insertEvents(database, events) {
  const insertAsset = database.prepare(insertAssetSql);
  const insertEvent = database.prepare(insertEventSql);
  database.transaction(() => {
    for (const event of events) {
      insertAsset.run({ project_id: event.project_id, id: event.output_asset_id, asset: `${event.output_asset_id}.png`, original_path: `/library/${event.output_asset_id}.png` });
      insertEvent.run(event);
    }
  })();
}

const PROVIDERS = ["chatgpt", "flow", "gemini", "lovart", "jimeng", ""];
// Ids carry quotes, commas, percent signs and non-ASCII text so any change in
// how the id lists reach SQLite shows up as a difference.
const ID_DECORATIONS = ["", "'", "\"", ",", "%", "_", "[", "é", "中文", " "];
const TIMESTAMPS = Array.from({ length: 9 }, (_, index) => `2026-11-${String(10 + index).padStart(2, "0")}T0${index % 5}:00:00.000Z`);

function randomDataset(seed) {
  const random = mulberry32(seed);
  const pick = (items) => items[Math.floor(random() * items.length)];
  const projects = ["proj-a", "proj-b"];
  const conversationPool = (provider) => ["", "", "", `${provider}-c1`, `${provider}-c2`, `${provider}-c3`, "shared-conv"];
  const assetCount = 10 + Math.floor(random() * 25);
  const eventCount = 60 + Math.floor(random() * 220);
  const events = [];
  for (let index = 0; index < eventCount; index += 1) {
    const provider = pick(PROVIDERS);
    const project_id = random() < 0.8 ? projects[0] : projects[1];
    // A few ids repeat across projects on purpose (the key is project + id).
    const id = random() < 0.05 ? `dup-${index % 7}` : `ev-${index}${pick(ID_DECORATIONS)}`;
    events.push({
      project_id,
      id,
      // Several events can share one output asset; a few assets have none.
      output_asset_id: `asset-${Math.floor(random() * assetCount)}`,
      provider,
      conversation_id: pick(conversationPool(provider)),
      message_id: random() < 0.5 ? `m-${index}` : "",
      turn_index: random() < 0.5 ? Math.floor(random() * 20) : null,
      model: pick(["", "gpt-image", "veo"]),
      user_prompt: random() < 0.5 ? `prompt ${index} ${pick(ID_DECORATIONS)}` : "",
      effective_prompt: "",
      references_json: random() < 0.3 ? JSON.stringify([{ asset_id: `asset-${Math.floor(random() * assetCount)}` }]) : "[]",
      evidence_json: random() < 0.3 ? JSON.stringify({ note: `n${index}` }) : "{}",
      // Few distinct timestamps so ordering falls back to the id tie-break.
      created_at: pick(TIMESTAMPS),
    });
  }
  // Drop rows that collide on the (project, id) key.
  const seen = new Set();
  const unique = events.filter((event) => {
    const key = `${event.project_id}\u0000${event.id}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  return { random, pick, unique, assetCount, projects };
}

function sampleScenarios({ random, pick, unique, assetCount, projects }) {
  const scenarios = [];
  const limits = [0, 1, 2, 5, 17, 5000];
  for (let run = 0; run < 28; run += 1) {
    const projectId = random() < 0.85 ? projects[0] : projects[1];
    // Mostly existing assets, sometimes one with no events, sometimes none at all.
    const assetId = random() < 0.9 ? `asset-${Math.floor(random() * assetCount)}` : pick(["asset-missing", ""]);
    const inProject = unique.filter((event) => event.project_id === projectId);
    // Lineage: the asset's own events plus a random handful of related ones.
    const lineageEvents = inProject.filter((event) => event.output_asset_id === assetId);
    if (random() < 0.6) {
      for (let extra = 0; extra < 1 + Math.floor(random() * 4); extra += 1) {
        const candidate = inProject.length ? pick(inProject) : null;
        if (candidate && !lineageEvents.includes(candidate)) lineageEvents.push(candidate);
      }
    }
    if (random() < 0.05) lineageEvents.push({ id: "" }, { id: null }, {});
    const candidates = [];
    const candidateTotal = random() < 0.4 ? 0 : Math.floor(random() * 6);
    for (let index = 0; index < candidateTotal; index += 1) {
      const child = random() < 0.9 && inProject.length ? pick(inProject).id : pick(["ghost-child", "", null]);
      const parent = random() < 0.9 && inProject.length ? pick(inProject).id : pick(["ghost-parent", "", undefined]);
      candidates.push({ child_generation_id: child, parent_generation_id: parent });
    }
    scenarios.push({ projectId, assetId, lineageEvents, candidates, limit: pick(limits) });
  }
  return scenarios;
}

test("context events match the original query over random libraries", async (t) => {
  const seeds = [1, 2, 3, 5, 8, 13, 21, 34, 20261211, 424242, 90210, 777];
  let compared = 0;
  let nonEmpty = 0;
  let conversationHits = 0;
  let candidateHits = 0;
  for (const seed of seeds) {
    const dataset = randomDataset(seed);
    const database = schemaDatabase(t);
    insertEvents(database, dataset.unique);
    for (const scenario of sampleScenarios(dataset)) {
      const { projectId, assetId, lineageEvents, candidates, limit } = scenario;
      const expected = legacyGenerationContextEvents(database, projectId, assetId, lineageEvents, candidates, limit);
      const actual = sqliteGenerationContextEvents(database, projectId, assetId, lineageEvents, candidates, limit);
      assert.equal(JSON.stringify(actual), JSON.stringify(expected), `seed ${seed}: ${projectId}/${assetId} limit ${limit}`);
      assert.deepEqual(actual, expected);
      compared += 1;
      if (expected.length) nonEmpty += 1;
      const candidateIdSet = new Set(candidates.flatMap((item) => [item.child_generation_id, item.parent_generation_id]));
      if (expected.some((event) => candidateIdSet.has(event.id))) candidateHits += 1;
      if (expected.some((event) => event.conversation_id)) conversationHits += 1;
    }
  }
  // The comparison would be vacuous if the random libraries rarely reached the
  // interesting branches, so pin that they do.
  assert.ok(compared >= 300, `compared ${compared} scenarios`);
  assert.ok(nonEmpty >= 100, `${nonEmpty} scenarios returned context events`);
  assert.ok(conversationHits >= 60, `${conversationHits} scenarios reached the seed-conversation branch`);
  assert.ok(candidateHits >= 25, `${candidateHits} scenarios reached the candidate branch`);
});

test("context events keep the original semantics for hand-built edge cases", (t) => {
  const database = schemaDatabase(t);
  const event = (id, asset, provider, conversation, createdAt, projectId = "p") => ({
    project_id: projectId,
    id,
    output_asset_id: asset,
    provider,
    conversation_id: conversation,
    message_id: "",
    turn_index: null,
    model: "",
    user_prompt: "",
    effective_prompt: "",
    references_json: "[]",
    evidence_json: "{}",
    created_at: createdAt,
  });
  insertEvents(database, [
    // Seed asset: two events in one chatgpt conversation and one flow event with no conversation.
    event("seed-1", "target", "chatgpt", "conv-1", "2026-11-10T00:00:00.000Z"),
    event("seed-2", "target", "chatgpt", "conv-1", "2026-11-10T00:00:00.000Z"),
    event("seed-flow", "target", "flow", "", "2026-11-10T00:00:00.000Z"),
    // Same conversation, other asset: context. Same tie-break time as the seeds.
    event("same-b", "other-1", "chatgpt", "conv-1", "2026-11-10T00:00:00.000Z"),
    event("same-a", "other-2", "chatgpt", "conv-1", "2026-11-10T00:00:00.000Z"),
    event("same-late", "other-3", "chatgpt", "conv-1", "2026-11-11T00:00:00.000Z"),
    // Same conversation id under another provider or project must not match.
    event("other-provider", "other-4", "gemini", "conv-1", "2026-11-10T00:00:00.000Z"),
    event("other-project", "other-5", "chatgpt", "conv-1", "2026-11-10T00:00:00.000Z", "q"),
    // Empty-conversation events never join through the empty string.
    event("flow-1", "other-6", "flow", "", "2026-11-10T00:00:00.000Z"),
    event("flow-2", "other-7", "flow", "", "2026-11-10T00:00:00.000Z"),
    // Reachable only through a suggestion.
    event("suggested", "other-8", "lovart", "", "2026-11-09T00:00:00.000Z"),
  ]);
  const lineage = [{ id: "seed-1" }, { id: "seed-2" }, { id: "seed-flow" }];
  const cases = [
    { name: "conversation only", candidates: [], limit: 5000 },
    { name: "candidate reaches an unrelated event", candidates: [{ child_generation_id: "seed-1", parent_generation_id: "suggested" }], limit: 5000 },
    { name: "candidate repeating a lineage id", candidates: [{ child_generation_id: "seed-1", parent_generation_id: "seed-2" }], limit: 5000 },
    { name: "candidate in another project", candidates: [{ child_generation_id: "seed-1", parent_generation_id: "other-project" }], limit: 5000 },
    { name: "limit cuts the ordered list", candidates: [{ child_generation_id: "seed-1", parent_generation_id: "suggested" }], limit: 2 },
    { name: "zero limit", candidates: [], limit: 0 },
  ];
  for (const { name, candidates, limit } of cases) {
    const expected = legacyGenerationContextEvents(database, "p", "target", lineage, candidates, limit);
    const actual = sqliteGenerationContextEvents(database, "p", "target", lineage, candidates, limit);
    assert.deepEqual(actual, expected, name);
  }
  const ids = (list) => list.map((item) => item.id);
  assert.deepEqual(ids(sqliteGenerationContextEvents(database, "p", "target", lineage, [], 5000)), ["same-a", "same-b", "same-late"]);
  assert.deepEqual(
    ids(sqliteGenerationContextEvents(database, "p", "target", lineage, [{ child_generation_id: "seed-1", parent_generation_id: "suggested" }], 5000)),
    ["suggested", "same-a", "same-b", "same-late"],
  );
  // An asset that only has empty-conversation events and no suggestions has no context.
  assert.deepEqual(sqliteGenerationContextEvents(database, "p", "other-6", [{ id: "flow-1" }], [], 5000), []);
  assert.deepEqual(sqliteGenerationContextEvents(database, "p", "target", [], [], 5000), []);
});

// 4000 Flow-style events without a conversation id (the shape of a large Flow
// import) plus one real conversation.
function flowHeavyLibrary(database, flowEvents) {
  const rows = [];
  for (let index = 0; index < flowEvents; index += 1) {
    rows.push({
      project_id: "p",
      id: `flow-${index}`,
      output_asset_id: `flow-asset-${index}`,
      provider: "flow",
      conversation_id: "",
      message_id: "",
      turn_index: null,
      model: "veo",
      user_prompt: `prompt ${index}`,
      effective_prompt: "",
      references_json: "[]",
      evidence_json: "{}",
      created_at: `2026-10-${String(1 + (index % 28)).padStart(2, "0")}T00:00:${String(index % 60).padStart(2, "0")}.000Z`,
    });
  }
  for (let index = 0; index < 6; index += 1) {
    rows.push({ ...rows[0], id: `chat-${index}`, output_asset_id: `chat-asset-${index}`, provider: "chatgpt", conversation_id: "conv-big", created_at: `2026-11-0${index + 1}T00:00:00.000Z` });
  }
  insertEvents(database, rows);
}

function timeOnce(fn) {
  const started = process.hrtime.bigint();
  const value = fn();
  return { value, ms: Number(process.hrtime.bigint() - started) / 1e6 };
}

test("context events do not scan the whole library for assets with no conversation", (t) => {
  const database = schemaDatabase(t);
  flowHeavyLibrary(database, 4000);
  const flowLineage = [{ id: "flow-1234" }];
  const chatLineage = [{ id: "chat-0" }];
  const CAP_MS = 50;

  // Warm the statement cache and the page cache once, then take the median.
  sqliteGenerationContextEvents(database, "p", "flow-asset-1234", flowLineage, [], 5000);
  const samples = Array.from({ length: 5 }, () => timeOnce(() => sqliteGenerationContextEvents(database, "p", "flow-asset-1234", flowLineage, [], 5000)));
  const flowMedian = samples.map((sample) => sample.ms).sort((a, b) => a - b)[2];
  assert.deepEqual(samples[0].value, [], "a Flow asset with no conversation has no context");
  assert.ok(flowMedian < CAP_MS, `no-conversation call took ${flowMedian.toFixed(1)} ms (cap ${CAP_MS} ms)`);

  // An asset in a real conversation still gets its siblings, in the same time.
  const chat = timeOnce(() => sqliteGenerationContextEvents(database, "p", "chat-asset-0", chatLineage, [], 5000));
  assert.deepEqual(chat.value.map((event) => event.id), ["chat-1", "chat-2", "chat-3", "chat-4", "chat-5"]);
  assert.ok(chat.ms < CAP_MS, `conversation call took ${chat.ms.toFixed(1)} ms (cap ${CAP_MS} ms)`);

  // The fixture must actually exercise the slow path: the original query is far
  // over the cap on the same rows and returns the same events.
  const legacyFlow = timeOnce(() => legacyGenerationContextEvents(database, "p", "flow-asset-1234", flowLineage, [], 5000));
  const legacyChat = timeOnce(() => legacyGenerationContextEvents(database, "p", "chat-asset-0", chatLineage, [], 5000));
  assert.deepEqual(legacyFlow.value, samples[0].value);
  assert.deepEqual(legacyChat.value, chat.value);
  assert.ok(legacyFlow.ms > CAP_MS * 4, `reference query took only ${legacyFlow.ms.toFixed(1)} ms; the fixture no longer reproduces the slow path`);
  t.diagnostic(`flow asset: new ${flowMedian.toFixed(2)} ms, original ${legacyFlow.ms.toFixed(0)} ms; conversation asset: new ${chat.ms.toFixed(2)} ms, original ${legacyChat.ms.toFixed(0)} ms`);
});

// The library is never ANALYZEd, so SQLite plans from index shape alone. A
// timing cap cannot see a linear scan at a few thousand rows, so the plan of
// every statement the function issues is checked as well.
function recordStatements(database, log) {
  return new Proxy(database, {
    get(target, property) {
      if (property === "prepare") {
        return (sql) => {
          const statement = target.prepare(sql);
          return new Proxy(statement, {
            get(inner, member) {
              if (member === "all") return (...params) => { log.push({ sql, params }); return inner.all(...params); };
              const value = inner[member];
              return typeof value === "function" ? value.bind(inner) : value;
            },
          });
        };
      }
      const value = target[property];
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

test("every lookup of the context query is an index search, never a scan of the events", (t) => {
  const database = schemaDatabase(t);
  flowHeavyLibrary(database, 300);
  const log = [];
  const spied = recordStatements(database, log);
  const candidates = [{ child_generation_id: "chat-0", parent_generation_id: "flow-7" }];
  const context = sqliteGenerationContextEvents(spied, "p", "chat-asset-0", [{ id: "chat-0" }], candidates, 5000);
  assert.deepEqual(context.map((event) => event.id), ["flow-7", "chat-1", "chat-2", "chat-3", "chat-4", "chat-5"]);
  assert.equal(log.length, 3, "seed lookup, one conversation lookup, one row read");
  const plans = log.map(({ sql, params }) => database.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params).map((row) => row.detail));
  for (const plan of plans) {
    assert.ok(!plan.some((detail) => /^SCAN generation_events\b/.test(detail)), `no table scan: ${plan.join(" | ")}`);
    assert.ok(!plan.some((detail) => /^SEARCH generation_events USING (COVERING )?INDEX \w+ \(project_id=\?\)$/.test(detail)), `no project-wide index walk: ${plan.join(" | ")}`);
  }
  assert.ok(plans[0].some((detail) => detail.includes("generation_events_asset_idx (project_id=? AND output_asset_id=?)")), plans[0].join(" | "));
  assert.ok(plans[1].some((detail) => detail.includes("generation_events_conversation_idx (project_id=? AND provider=? AND conversation_id=?)")), plans[1].join(" | "));
  assert.ok(plans[2].some((detail) => detail.includes("(project_id=? AND id=?)")), plans[2].join(" | "));
});

test("the conversation index the context query relies on is recreated when a library is opened", (t) => {
  const database = schemaDatabase(t);
  const indexed = () => database.prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'generation_events_conversation_idx'").get();
  assert.ok(indexed());
  // A current-version library that lacks the index (the plain reopen path)...
  database.exec("DROP INDEX generation_events_conversation_idx");
  assert.equal(indexed(), undefined);
  initializeSchema(database);
  assert.ok(indexed(), "reopening a library recreates the index");
  // ...and a library written by an older schema (the upgrade path).
  database.exec("DROP INDEX generation_events_conversation_idx");
  database.prepare("UPDATE library_meta SET value = '12' WHERE key = 'schema_version'").run();
  initializeSchema(database);
  assert.equal(Number(database.prepare("SELECT value FROM library_meta WHERE key = 'schema_version'").get().value), CURRENT_SCHEMA_VERSION, "the older library went through the upgrade path");
  assert.ok(indexed(), "upgrading an older library creates the index");
  const columns = database.prepare("SELECT name FROM pragma_index_info('generation_events_conversation_idx') ORDER BY seqno").all().map((row) => row.name);
  assert.deepEqual(columns, ["project_id", "provider", "conversation_id", "created_at", "id"]);
});
