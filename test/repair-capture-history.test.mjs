import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { deferTestPathRemoval } from "./test-cleanup.mjs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import Database from "better-sqlite3";

import { createSqliteAssetStore } from "../lib/sqlite-asset-store.mjs";
import { repairCaptureHistory } from "../lib/repair-capture-history.mjs";
import { resolveGenerationRelationCandidates } from "../lib/generation-history.mjs";

const REPAIR_MARKER_KEY = "repair_capture_user_message_v1";
const DEFAULT_CREATED = "2026-05-01T00:00:00.000Z";

async function createLibraryRoot(t, prefix = "mosa-repair-capture-") {
  const root = await mkdtemp(join(tmpdir(), prefix));
  deferTestPathRemoval(root, { recursive: true, force: true });
  const projectRoot = join(root, "project");
  const libraryDir = join(root, "library");
  // Bootstrap the schema with a real store open, then seed damaged rows
  // through a second raw connection, the same pattern the auto-session
  // backfill tests use. The bootstrap open already runs the (empty) repair
  // and writes the marker, so seeding clears it to restore "never repaired".
  const bootstrap = createSqliteAssetStore({ projectRoot, managerDir: join(projectRoot, "mosa"), libraryDir });
  bootstrap.close();
  return { root, projectRoot, libraryDir };
}

async function openStore(t, projectRoot, libraryDir, { warns } = {}) {
  const originalWarn = console.warn;
  if (warns) console.warn = (...parts) => { warns.push(parts.map(String).join(" ")); };
  try {
    const store = createSqliteAssetStore({ projectRoot, managerDir: join(projectRoot, "mosa"), libraryDir });
    // Task 347: the repair runs from deferred maintenance after the open, so
    // the helper runs it before returning (with warn capture still open).
    await store.startDeferredMaintenance();
    t.after(() => store.close());
    return store;
  } finally {
    console.warn = originalWarn;
  }
}

function withRawDatabase(libraryDir, task) {
  const database = new Database(join(libraryDir, "mosa.db"));
  try {
    return task(database);
  } finally {
    database.close();
  }
}

function clearRepairMarker(libraryDir) {
  withRawDatabase(libraryDir, (database) => {
    database.prepare("DELETE FROM library_meta WHERE key = ?").run(REPAIR_MARKER_KEY);
  });
}

function insertAsset(database, { id, sourceType = "web-chatgpt", source, business = "{}", createdAt = DEFAULT_CREATED, deletedAt = null, prompt = "", theme = "", tags = [] }) {
  database.prepare(`
    INSERT INTO assets (
      project_id, id, asset, original_path, content_sha256, prompt, skill, style, ratio, business_fields_json, theme,
      favorite, archived, group_name, category, rating, version_change, source_type, source_json, metadata_json, search_text,
      tags_text, business_search_text, source_search_text, media_kind, source_group, conversation_id, generation_batch,
      created_at, created_at_epoch, updated_at, sort_name
    ) VALUES (
      'default', @id, @asset, '/legacy', @hash, @prompt, '', '', '', @business, @theme,
      0, 0, '', '', 0, '', @sourceType, @source, '{}', '',
      '', @business, @source, 'image', @sourceType, @conversation, '',
      @created, @epoch, @created, @id
    )
  `).run({
    id,
    asset: `${id}.png`,
    hash: `hash-${id}`,
    sourceType,
    source: JSON.stringify(source),
    business,
    prompt,
    theme,
    conversation: source.conversation_id || "",
    created: createdAt,
    epoch: Date.parse(createdAt),
  });
  for (const tag of tags) {
    const normalized = tag.trim().toLocaleLowerCase();
    database.prepare("INSERT OR IGNORE INTO tags (id, normalized_name, name) VALUES (?, ?, ?)").run(`tag-${normalized}`, normalized, tag);
    database.prepare("INSERT OR IGNORE INTO asset_tags (project_id, asset_id, tag_id) VALUES (?, ?, ?)").run("default", id, `tag-${normalized}`);
  }
  if (deletedAt) database.prepare("UPDATE assets SET deleted_at = ? WHERE id = ?").run(deletedAt, id);
}

function insertSnapshot(database, { assetId, snapshotId, userPrompt, createdAt = DEFAULT_CREATED }) {
  database.prepare(`
    INSERT INTO recipe_snapshots (
      project_id, asset_id, snapshot_id, schema_version, recipe_digest, prompt_digest, effective_prompt, user_prompt,
      negative_prompt, prompt_status, generation_tool, model, provider, skill, style, ratio, theme,
      references_json, provenance_json, change_summary, created_at
    ) VALUES (
      'default', @assetId, @snapshotId, '1', '', '', @userPrompt, @userPrompt,
      '', '', '', '', 'chatgpt', '', '', '', '',
      '[]', '{}', '', @createdAt
    )
  `).run({ assetId, snapshotId, userPrompt, createdAt });
}

function insertEvent(database, { id, assetId, provider = "chatgpt", messageId = "", captureContextId = "", conversationId = "", userPrompt = "", createdAt = DEFAULT_CREATED }) {
  database.prepare(`
    INSERT INTO generation_events (
      project_id, id, output_asset_id, provider, capture_context_id, provider_generation_call_id,
      provider_asset_id, conversation_id, message_id, user_prompt, created_at
    ) VALUES (
      'default', @id, @assetId, @provider, @captureContextId, '',
      '', @conversationId, @messageId, @userPrompt, @createdAt
    )
  `).run({ id, assetId, provider, captureContextId, conversationId, messageId, userPrompt, createdAt });
}

function insertRelation(database, { child, parent, relationType = "derived_from", createdAt = DEFAULT_CREATED }) {
  database.prepare(`
    INSERT INTO generation_relations (project_id, child_generation_id, parent_generation_id, relation_type, verification_level, evidence_json, created_at)
    VALUES ('default', @child, @parent, @relationType, 'confirmed', '{}', @createdAt)
  `).run({ child, parent, relationType, createdAt });
}

function insertCandidate(database, { child, parent, status = "suggested", createdAt = DEFAULT_CREATED }) {
  database.prepare(`
    INSERT INTO generation_relation_candidates (
      project_id, child_generation_id, parent_generation_id, suggested_relation_type, confidence,
      verification_level, evidence_json, status, created_at, updated_at
    ) VALUES (
      'default', @child, @parent, 'derived_from', 0.5,
      'inferred', '{}', @status, @createdAt, @createdAt
    )
  `).run({ child, parent, status, createdAt });
}

function candidatePairs(libraryDir) {
  return withRawDatabase(libraryDir, (database) =>
    database.prepare(`
      SELECT child_generation_id AS child, parent_generation_id AS parent, status
      FROM generation_relation_candidates WHERE project_id = 'default'
      ORDER BY child, parent
    `).all(),
  );
}

function repairMarkerValue(libraryDir) {
  return withRawDatabase(libraryDir, (database) =>
    database.prepare("SELECT value FROM library_meta WHERE key = ?").get(REPAIR_MARKER_KEY)?.value || null,
  );
}

// --- 2a: user message restoration ---

test("restores a wrong-turn user message from the earliest non-empty recipe snapshot", async (t) => {
  const { projectRoot, libraryDir } = await createLibraryRoot(t);
  withRawDatabase(libraryDir, (database) => {
    database.transaction(() => {
      insertAsset(database, {
        id: "a1",
        prompt: "neon skyline watercolor study",
        theme: "harbor nights detail",
        tags: ["reference"],
        source: { type: "web-chatgpt", conversation_id: "conv-1", user_message: "a later turn text" },
        business: JSON.stringify({ user_message: "a later turn text" }),
      });
      insertSnapshot(database, { assetId: "a1", snapshotId: "s1", userPrompt: "first prompt words", createdAt: "2026-05-01T00:00:00.000Z" });
    })();
  });
  clearRepairMarker(libraryDir);

  const store = await openStore(t, projectRoot, libraryDir);
  const asset = await store.getAsset("default", "a1");
  assert.equal(asset.source?.user_message, "first prompt words");
  assert.equal(asset.business_fields?.user_message, "first prompt words");

  withRawDatabase(libraryDir, (database) => {
    const row = database.prepare("SELECT search_text, source_search_text, business_search_text FROM assets WHERE id = 'a1'").get();
    assert.match(row.search_text, /first prompt words/);
    assert.doesNotMatch(row.search_text, /later turn text/);
    // The rebuild must not drop the fields the repair does not touch.
    assert.match(row.search_text, /neon skyline watercolor study/, "the prompt must survive the search-text rebuild");
    assert.match(row.search_text, /harbor nights detail/, "the title must survive the search-text rebuild");
    assert.match(row.search_text, /reference/, "the tag must survive the search-text rebuild");
    assert.match(row.source_search_text, /first prompt words/);
    assert.match(row.business_search_text, /first prompt words/);
    const fts = database.prepare("SELECT content FROM asset_fts WHERE asset_id = 'a1'").get();
    assert.match(fts.content, /first prompt words/);
    assert.doesNotMatch(fts.content, /later turn text/);
  });
  const page = await store.listAssetPage({ projectId: "default", query: "first prompt", limit: 0 });
  assert.ok(page.assets.some((entry) => entry.id === "a1"), "the restored message is searchable");
  const byPromptWord = await store.listAssetPage({ projectId: "default", query: "watercolor", limit: 0 });
  assert.ok(byPromptWord.assets.some((entry) => entry.id === "a1"), "still findable by a word from the original prompt");
  const byTitleWord = await store.listAssetPage({ projectId: "default", query: "harbor", limit: 0 });
  assert.ok(byTitleWord.assets.some((entry) => entry.id === "a1"), "still findable by a word from the title");
});

test("keeps a current message that is a longer completion of the snapshot prompt", async (t) => {
  const { projectRoot, libraryDir } = await createLibraryRoot(t);
  withRawDatabase(libraryDir, (database) => {
    database.transaction(() => {
      insertAsset(database, {
        id: "c1",
        source: { type: "web-chatgpt", conversation_id: "conv-c", user_message: "draw a cat sitting on a mat" },
      });
      insertSnapshot(database, { assetId: "c1", snapshotId: "s1", userPrompt: "draw a cat" });
    })();
  });
  clearRepairMarker(libraryDir);

  await openStore(t, projectRoot, libraryDir);
  withRawDatabase(libraryDir, (database) => {
    const source = JSON.parse(database.prepare("SELECT source_json FROM assets WHERE id = 'c1'").get().source_json);
    assert.equal(source.user_message, "draw a cat sitting on a mat", "the completion stays untouched");
  });
});

test("uses the first non-empty snapshot when the earliest snapshots are blank", async (t) => {
  const { projectRoot, libraryDir } = await createLibraryRoot(t);
  withRawDatabase(libraryDir, (database) => {
    database.transaction(() => {
      insertAsset(database, {
        id: "b1",
        source: { type: "web-chatgpt", conversation_id: "conv-b", user_message: "wrong turn text" },
      });
      insertSnapshot(database, { assetId: "b1", snapshotId: "s1", userPrompt: "", createdAt: "2026-05-01T00:00:00.000Z" });
      insertSnapshot(database, { assetId: "b1", snapshotId: "s2", userPrompt: "  ", createdAt: "2026-05-01T01:00:00.000Z" });
      insertSnapshot(database, { assetId: "b1", snapshotId: "s3", userPrompt: "the real first prompt", createdAt: "2026-05-01T02:00:00.000Z" });
    })();
  });
  clearRepairMarker(libraryDir);

  const store = await openStore(t, projectRoot, libraryDir);
  const asset = await store.getAsset("default", "b1");
  assert.equal(asset.source?.user_message, "the real first prompt");
});

test("leaves assets alone when no snapshot carries a non-empty prompt", async (t) => {
  const { projectRoot, libraryDir } = await createLibraryRoot(t);
  withRawDatabase(libraryDir, (database) => {
    database.transaction(() => {
      insertAsset(database, {
        id: "n1",
        source: { type: "web-chatgpt", conversation_id: "conv-n", user_message: "whatever the page said" },
      });
      insertSnapshot(database, { assetId: "n1", snapshotId: "s1", userPrompt: "" });
      insertAsset(database, { id: "n2", source: { type: "web-chatgpt", conversation_id: "conv-n2", user_message: "no snapshots at all" } });
    })();
  });
  clearRepairMarker(libraryDir);

  const store = await openStore(t, projectRoot, libraryDir);
  const changes = await store.listLibraryChangesSince("default", 0);
  assert.equal(changes.changes.filter((change) => change.kind === "library-repaired").length, 0, "nothing to repair, no announcement");
  withRawDatabase(libraryDir, (database) => {
    const sources = database.prepare("SELECT id, source_json FROM assets WHERE id IN ('n1', 'n2') ORDER BY id").all();
    assert.equal(JSON.parse(sources[0].source_json).user_message, "whatever the page said");
    assert.equal(JSON.parse(sources[1].source_json).user_message, "no snapshots at all");
  });
});

test("skips trashed images and non-ChatGPT sources", async (t) => {
  const { projectRoot, libraryDir } = await createLibraryRoot(t);
  withRawDatabase(libraryDir, (database) => {
    database.transaction(() => {
      insertAsset(database, {
        id: "t1",
        source: { type: "web-chatgpt", conversation_id: "conv-t", user_message: "wrong turn text" },
        deletedAt: "2026-05-02T00:00:00.000Z",
      });
      insertSnapshot(database, { assetId: "t1", snapshotId: "s1", userPrompt: "first prompt words" });
      insertAsset(database, {
        id: "f1",
        sourceType: "web-flow",
        source: { type: "web-flow", user_message: "wrong turn text" },
      });
      insertSnapshot(database, { assetId: "f1", snapshotId: "s1", userPrompt: "first prompt words" });
    })();
  });
  clearRepairMarker(libraryDir);

  await openStore(t, projectRoot, libraryDir);
  withRawDatabase(libraryDir, (database) => {
    const rows = database.prepare("SELECT id, source_json FROM assets WHERE id IN ('t1', 'f1') ORDER BY id").all();
    assert.equal(JSON.parse(rows[0].source_json).user_message, "wrong turn text", "trashed image untouched");
    assert.equal(JSON.parse(rows[1].source_json).user_message, "wrong turn text", "non-ChatGPT image untouched");
  });
});

// --- 2b: duplicate generation event cleanup ---

test("removes unidentified duplicate events and keeps the identified sibling", async (t) => {
  const { projectRoot, libraryDir } = await createLibraryRoot(t);
  withRawDatabase(libraryDir, (database) => {
    database.transaction(() => {
      insertAsset(database, { id: "e1", source: { type: "web-chatgpt", conversation_id: "conv-e" } });
      insertEvent(database, { id: "message:conv-e:m1", assetId: "e1", conversationId: "conv-e", messageId: "m1", createdAt: "2026-05-01T00:00:00.000Z" });
      insertEvent(database, { id: "occurrence:2026-05-02T00:00:00.000Z", assetId: "e1", createdAt: "2026-05-02T00:00:00.000Z" });
      insertEvent(database, { id: "occurrence:2026-05-03T00:00:00.000Z", assetId: "e1", createdAt: "2026-05-03T00:00:00.000Z" });
    })();
  });
  clearRepairMarker(libraryDir);

  const store = await openStore(t, projectRoot, libraryDir);
  const events = await store.listGenerationEvents("default", { assetId: "e1" });
  assert.deepEqual(events.map((event) => event.id), ["message:conv-e:m1"]);
});

test("keeps an unidentified event that a generation relation references", async (t) => {
  const { projectRoot, libraryDir } = await createLibraryRoot(t);
  withRawDatabase(libraryDir, (database) => {
    database.transaction(() => {
      insertAsset(database, { id: "r1", source: { type: "web-chatgpt", conversation_id: "conv-r" } });
      insertEvent(database, { id: "message:conv-r:m1", assetId: "r1", conversationId: "conv-r", messageId: "m1", createdAt: "2026-05-01T00:00:00.000Z" });
      insertEvent(database, { id: "occurrence:2026-05-02T00:00:00.000Z", assetId: "r1", createdAt: "2026-05-02T00:00:00.000Z" });
      insertRelation(database, { child: "message:conv-r:m1", parent: "occurrence:2026-05-02T00:00:00.000Z" });
    })();
  });
  clearRepairMarker(libraryDir);

  const store = await openStore(t, projectRoot, libraryDir);
  const events = await store.listGenerationEvents("default", { assetId: "r1" });
  assert.equal(events.length, 2, "both events survive while the relation references the unidentified one");
});

test("keeps an unidentified event when no identified sibling exists", async (t) => {
  const { projectRoot, libraryDir } = await createLibraryRoot(t);
  withRawDatabase(libraryDir, (database) => {
    database.transaction(() => {
      insertAsset(database, { id: "s1", source: { type: "web-chatgpt", conversation_id: "conv-s" } });
      insertEvent(database, { id: "occurrence:2026-05-02T00:00:00.000Z", assetId: "s1", createdAt: "2026-05-02T00:00:00.000Z" });
    })();
  });
  clearRepairMarker(libraryDir);

  const store = await openStore(t, projectRoot, libraryDir);
  const events = await store.listGenerationEvents("default", { assetId: "s1" });
  assert.equal(events.length, 1, "the lone event is the only record of that generation");
});

test("recomputes relation candidates and leaves no rows pointing at removed events", async (t) => {
  const { projectRoot, libraryDir } = await createLibraryRoot(t);
  const removedId = "occurrence:2026-05-02T00:00:00.000Z";
  withRawDatabase(libraryDir, (database) => {
    database.transaction(() => {
      insertAsset(database, { id: "p1", source: { type: "web-chatgpt", conversation_id: "conv-p" } });
      insertEvent(database, { id: "message:conv-p:m1", assetId: "p1", conversationId: "conv-p", messageId: "m1", createdAt: "2026-05-01T00:00:00.000Z" });
      insertEvent(database, { id: removedId, assetId: "p1", createdAt: "2026-05-02T00:00:00.000Z" });
      insertEvent(database, { id: "message:conv-p:m2", assetId: "p1", conversationId: "conv-p", messageId: "m2", createdAt: "2026-05-03T00:00:00.000Z" });
      // References the doomed event: the foreign key must cascade it away.
      insertCandidate(database, { child: "message:conv-p:m2", parent: removedId });
      // Both endpoints survive the delete, so only the recomputation below
      // decides whether this row stays — the sync must run, not just cascade.
      insertCandidate(database, { child: "message:conv-p:m2", parent: "message:conv-p:m1" });
    })();
  });
  clearRepairMarker(libraryDir);

  await openStore(t, projectRoot, libraryDir);
  withRawDatabase(libraryDir, (database) => {
    const events = database.prepare("SELECT * FROM generation_events WHERE project_id = 'default' ORDER BY created_at, id").all()
      .map((row) => ({
        id: row.id,
        provider: row.provider,
        conversation_id: row.conversation_id,
        message_id: row.message_id,
        provider_asset_id: row.provider_asset_id,
        capture_context_id: row.capture_context_id,
        batch_id: row.batch_id,
        user_prompt: row.user_prompt,
        effective_prompt: row.effective_prompt,
        created_at: row.created_at,
      }));
    const expected = resolveGenerationRelationCandidates({ projectId: "default", events, relations: [], candidates: [] });
    const actual = candidatePairs(libraryDir);
    assert.deepEqual(
      actual.map((row) => `${row.child}->${row.parent}:${row.status}`),
      expected.map((row) => `${row.child_generation_id}->${row.parent_generation_id}:${row.status}`),
      "the candidate table equals a fresh recomputation over the surviving events",
    );
    const stale = actual.filter((row) => row.child === removedId || row.parent === removedId);
    assert.equal(stale.length, 0, "no candidate references the removed event");
  });
});

// --- one-shot marker, stats, and notifications ---

test("runs once: reopening does not repair again, notify, or invoke helpers", async (t) => {
  const { projectRoot, libraryDir } = await createLibraryRoot(t);
  withRawDatabase(libraryDir, (database) => {
    database.transaction(() => {
      insertAsset(database, {
        id: "o1",
        source: { type: "web-chatgpt", conversation_id: "conv-o", user_message: "wrong turn text" },
      });
      insertSnapshot(database, { assetId: "o1", snapshotId: "s1", userPrompt: "first prompt words" });
      insertEvent(database, { id: "message:conv-o:m1", assetId: "o1", conversationId: "conv-o", messageId: "m1", createdAt: "2026-05-01T00:00:00.000Z" });
      insertEvent(database, { id: "occurrence:2026-05-02T00:00:00.000Z", assetId: "o1", createdAt: "2026-05-02T00:00:00.000Z" });
    })();
  });
  clearRepairMarker(libraryDir);

  const first = await openStore(t, projectRoot, libraryDir);
  // Task 347: the repair runs from deferred maintenance after the open.
  await first.startDeferredMaintenance();
  const firstChanges = await first.listLibraryChangesSince("default", 0);
  const announcement = firstChanges.changes.find((change) => change.kind === "library-repaired");
  assert.ok(announcement, "the first open announces the repair");
  assert.deepEqual(announcement.detail, { reason: "repair-capture-user-message-v1", userMessagesRestored: 1, eventsRemoved: 1 });
  assert.ok(repairMarkerValue(libraryDir), "the marker is written");
  first.close();

  const revisionAfterFirstOpen = firstChanges.changes.reduce((max, change) => Math.max(max, Number(change.revision || 0)), 0);
  const second = createSqliteAssetStore({ projectRoot, managerDir: join(projectRoot, "mosa"), libraryDir });
  t.after(() => second.close());
  const secondChanges = await second.listLibraryChangesSince("default", revisionAfterFirstOpen);
  assert.equal(
    secondChanges.changes.filter((change) => change.kind === "library-repaired").length,
    0,
    "the second open does not announce another repair",
  );

  withRawDatabase(libraryDir, (database) => {
    const stats = repairCaptureHistory(database, {
      commitLibraryChanges: () => {
        throw new Error("must not commit on an already-repaired library");
      },
      syncRelationCandidates: () => {
        throw new Error("must not sync on an already-repaired library");
      },
      loadMetadata: () => {
        throw new Error("must not load on an already-repaired library");
      },
      searchableText: () => "",
      syncAssetFtsEntry: () => {
        throw new Error("must not touch FTS on an already-repaired library");
      },
      replaceAssetShortTerms: () => {
        throw new Error("must not touch short terms on an already-repaired library");
      },
    });
    assert.deepEqual(stats, { userMessagesRestored: 0, eventsRemoved: 0 }, "the marker makes the repair a no-op");
  });
});

test("returns the documented stats from a direct run", async (t) => {
  const { projectRoot, libraryDir } = await createLibraryRoot(t);
  withRawDatabase(libraryDir, (database) => {
    database.transaction(() => {
      insertAsset(database, {
        id: "d1",
        source: { type: "web-chatgpt", conversation_id: "conv-d", user_message: "wrong turn text" },
      });
      insertSnapshot(database, { assetId: "d1", snapshotId: "s1", userPrompt: "first prompt words" });
      insertEvent(database, { id: "message:conv-d:m1", assetId: "d1", conversationId: "conv-d", messageId: "m1", createdAt: "2026-05-01T00:00:00.000Z" });
      insertEvent(database, { id: "occurrence:2026-05-02T00:00:00.000Z", assetId: "d1", createdAt: "2026-05-02T00:00:00.000Z" });
    })();
  });
  clearRepairMarker(libraryDir);

  withRawDatabase(libraryDir, (database) => {
    const commits = [];
    const syncedProjects = [];
    const stats = repairCaptureHistory(database, {
      commitLibraryChanges: (records) => commits.push(...records),
      syncRelationCandidates: (db, projectId) => syncedProjects.push(projectId),
      loadMetadata: (row) => ({
        id: row.id,
        prompt: row.prompt,
        source: JSON.parse(row.source_json),
        business_fields: JSON.parse(row.business_fields_json),
      }),
      searchableText: (metadata) => [metadata.prompt, ...Object.values(metadata.source || {}), ...Object.values(metadata.business_fields || {})].join(" "),
      syncAssetFtsEntry: () => {},
      replaceAssetShortTerms: () => {},
    });
    assert.deepEqual(stats, { userMessagesRestored: 1, eventsRemoved: 1 });
    assert.deepEqual(syncedProjects, ["default"]);
    assert.deepEqual(commits.map((record) => record.kind), ["library-repaired"]);
  });
});

test("a library with nothing to repair opens silently and still writes the marker", async (t) => {
  const { projectRoot, libraryDir } = await createLibraryRoot(t);
  withRawDatabase(libraryDir, (database) => {
    database.transaction(() => {
      insertAsset(database, {
        id: "q1",
        source: { type: "web-chatgpt", conversation_id: "conv-q", user_message: "already correct" },
      });
      insertSnapshot(database, { assetId: "q1", snapshotId: "s1", userPrompt: "already correct" });
      insertEvent(database, { id: "message:conv-q:m1", assetId: "q1", conversationId: "conv-q", messageId: "m1", createdAt: "2026-05-01T00:00:00.000Z" });
    })();
  });
  clearRepairMarker(libraryDir);

  const store = await openStore(t, projectRoot, libraryDir);
  const changes = await store.listLibraryChangesSince("default", 0);
  assert.equal(changes.changes.filter((change) => change.kind === "library-repaired").length, 0);
  assert.ok(repairMarkerValue(libraryDir), "the marker is written even on a no-op run");
});

// --- memory: the 2a walk is paged ---

// A library with every kind of candidate the walk must tell apart: wrong-turn
// rows (restored), an up-to-date row, a row without a snapshot prompt, a
// trashed row, a row with unreadable business JSON, and a non-ChatGPT row.
function seedPagedWalkLibrary(database) {
  database.transaction(() => {
    const wrong = (id) => insertAsset(database, {
      id,
      prompt: `prompt of ${id}`,
      source: { type: "web-chatgpt", conversation_id: `conv-${id}`, user_message: "a later turn text" },
      business: JSON.stringify({ user_message: "a later turn text" }),
    });
    wrong("b0");
    insertAsset(database, { id: "b1", source: { type: "web-chatgpt", conversation_id: "conv-b1", user_message: "first prompt words" } });
    insertAsset(database, { id: "b2", source: { type: "web-chatgpt", conversation_id: "conv-b2", user_message: "no snapshot here" } });
    wrong("b3");
    insertAsset(database, { id: "b4", deletedAt: "2026-05-02T00:00:00.000Z", source: { type: "web-chatgpt", conversation_id: "conv-b4", user_message: "a later turn text" } });
    insertAsset(database, { id: "b5", business: "{not json", source: { type: "web-chatgpt", conversation_id: "conv-b5", user_message: "a later turn text" } });
    wrong("b6");
    insertAsset(database, { id: "c0", sourceType: "manual", source: { type: "manual", user_message: "a later turn text" } });
    for (const id of ["b0", "b1", "b3", "b4", "b5", "b6", "c0"]) {
      insertSnapshot(database, { assetId: id, snapshotId: `snap-${id}`, userPrompt: "first prompt words" });
    }
  })();
}

const PAGED_WALK_HELPERS = {
  commitLibraryChanges: () => {},
  syncRelationCandidates: () => {},
  loadMetadata: (row) => ({
    id: row.id,
    prompt: row.prompt,
    source: JSON.parse(row.source_json),
    business_fields: JSON.parse(row.business_fields_json),
  }),
  searchableText: (metadata) => [metadata.prompt, ...Object.values(metadata.source || {}), ...Object.values(metadata.business_fields || {})].join(" "),
  syncAssetFtsEntry: () => {},
  replaceAssetShortTerms: () => {},
};

// Records how many rows every `.all()` over the assets table returns, so a test
// can prove no statement materialises the whole table at once.
function countAssetRowReads(database, rowCounts) {
  return new Proxy(database, {
    get(target, property) {
      if (property === "prepare") {
        return (sql) => {
          const statement = target.prepare(sql);
          if (!/FROM assets\b/i.test(sql)) return statement;
          return new Proxy(statement, {
            get(inner, innerProperty) {
              if (innerProperty === "all") {
                return (...args) => {
                  const rows = inner.all(...args);
                  rowCounts.push(rows.length);
                  return rows;
                };
              }
              const value = inner[innerProperty];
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

function sourceMessages(libraryDir) {
  return withRawDatabase(libraryDir, (database) =>
    Object.fromEntries(database.prepare("SELECT id, source_json FROM assets ORDER BY id").all()
      .map((row) => [row.id, JSON.parse(row.source_json).user_message])),
  );
}

test("walks the candidates one small page at a time and restores across page boundaries", async (t) => {
  const paged = await createLibraryRoot(t);
  withRawDatabase(paged.libraryDir, seedPagedWalkLibrary);
  clearRepairMarker(paged.libraryDir);
  const rowCounts = [];
  const pagedStats = withRawDatabase(paged.libraryDir, (database) =>
    repairCaptureHistory(countAssetRowReads(database, rowCounts), { ...PAGED_WALK_HELPERS, candidatePageSize: 2 }));
  assert.deepEqual(pagedStats, { userMessagesRestored: 3, eventsRemoved: 0 });
  assert.ok(Math.max(...rowCounts) <= 2, `no assets query may return more than one page (saw ${rowCounts.join(",")})`);
  assert.ok(rowCounts.length >= 3, "six candidates in pages of two take at least three page reads");
  assert.ok(repairMarkerValue(paged.libraryDir), "the marker is written after the last page");

  // The result is the same one single read of the whole table gives.
  const whole = await createLibraryRoot(t);
  withRawDatabase(whole.libraryDir, seedPagedWalkLibrary);
  clearRepairMarker(whole.libraryDir);
  const wholeStats = withRawDatabase(whole.libraryDir, (database) =>
    repairCaptureHistory(database, { ...PAGED_WALK_HELPERS, candidatePageSize: 100_000 }));
  assert.deepEqual(wholeStats, pagedStats);
  assert.deepEqual(sourceMessages(paged.libraryDir), sourceMessages(whole.libraryDir));
  assert.deepEqual(sourceMessages(paged.libraryDir), {
    b0: "first prompt words",
    b1: "first prompt words",
    b2: "no snapshot here",
    b3: "first prompt words",
    b4: "a later turn text",
    b5: "a later turn text",
    b6: "first prompt words",
    c0: "a later turn text",
  });
});

test("a row that needs a rewrite is re-read in full so the rebuilt search text keeps every field", async (t) => {
  const { libraryDir } = await createLibraryRoot(t);
  withRawDatabase(libraryDir, seedPagedWalkLibrary);
  clearRepairMarker(libraryDir);
  const loaded = [];
  withRawDatabase(libraryDir, (database) => {
    repairCaptureHistory(database, {
      ...PAGED_WALK_HELPERS,
      candidatePageSize: 2,
      loadMetadata: (row) => {
        loaded.push(Object.keys(row).includes("prompt") && Object.keys(row).includes("metadata_json") && Object.keys(row).includes("search_text"));
        return PAGED_WALK_HELPERS.loadMetadata(row);
      },
    });
  });
  assert.deepEqual(loaded, [true, true, true], "loadMetadata only ever sees complete rows, and only for the three rewritten assets");
  withRawDatabase(libraryDir, (database) => {
    assert.match(database.prepare("SELECT search_text FROM assets WHERE id = 'b3'").get().search_text, /prompt of b3/);
  });
});

// --- paging: cursor pages must seek, and the first page must not skip the smallest key ---

// SQL text of every assets page query the walk prepares, so a test can ask
// SQLite how it would run each one.
function capturePreparedAssetSql(database, sqlLog) {
  return new Proxy(database, {
    get(target, property) {
      if (property === "prepare") {
        return (sql) => {
          if (/FROM assets\b/i.test(sql) && /LIMIT/i.test(sql)) sqlLog.push(sql);
          return target.prepare(sql);
        };
      }
      const value = target[property];
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

test("every cursor page of the walk seeks into the primary key instead of rescanning from its start", async (t) => {
  const { libraryDir } = await createLibraryRoot(t);
  withRawDatabase(libraryDir, seedPagedWalkLibrary);
  clearRepairMarker(libraryDir);
  const sqlLog = [];
  withRawDatabase(libraryDir, (database) => {
    repairCaptureHistory(capturePreparedAssetSql(database, sqlLog), { ...PAGED_WALK_HELPERS, candidatePageSize: 2 });
  });
  const placeholders = (sql) => (sql.match(/\?/g) || []).length;
  const cursorPages = sqlLog.filter((sql) => placeholders(sql) >= 3);
  assert.ok(cursorPages.length >= 1, "the walk has a page query that takes a cursor");
  withRawDatabase(libraryDir, (database) => {
    for (const sql of cursorPages) {
      const count = placeholders(sql);
      // Bind a mid-table cursor and a small limit; only the plan matters.
      const params = Array.from({ length: count }, (_, index) => (index === count - 1 ? 2 : index === count - 2 ? "b3" : "default"));
      const plan = database.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params).map((row) => row.detail);
      assert.ok(plan.some((detail) => /^SEARCH assets\b/.test(detail)), `a cursor page must be an index SEARCH, got: ${plan.join(" | ")}`);
      assert.ok(!plan.some((detail) => /^SCAN assets\b/.test(detail)), `a cursor page must not SCAN the table or its key from the start, got: ${plan.join(" | ")}`);
    }
  });
});

test("an asset whose project id and asset id are both empty is still repaired", async (t) => {
  for (const candidatePageSize of [2, 200]) {
    const { libraryDir } = await createLibraryRoot(t);
    withRawDatabase(libraryDir, (database) => {
      database.transaction(() => {
        insertAsset(database, { id: "e1", source: { type: "web-chatgpt", conversation_id: "conv-e", user_message: "a later turn text" } });
        insertAsset(database, { id: "e2", source: { type: "web-chatgpt", conversation_id: "conv-e2", user_message: "a later turn text" } });
        // The smallest possible key: both columns empty. Normal writes never
        // produce it, but the table constraint allows it.
        database.prepare("UPDATE assets SET project_id = '', id = '' WHERE id = 'e1'").run();
        for (const [projectId, assetId] of [["", ""], ["default", "e2"]]) {
          database.prepare(`
            INSERT INTO recipe_snapshots (
              project_id, asset_id, snapshot_id, schema_version, recipe_digest, prompt_digest, effective_prompt, user_prompt,
              negative_prompt, prompt_status, generation_tool, model, provider, skill, style, ratio, theme,
              references_json, provenance_json, change_summary, created_at
            ) VALUES (?, ?, 'snap', '1', '', '', 'first prompt words', 'first prompt words', '', '', '', '', 'chatgpt', '', '', '', '', '[]', '{}', '', ?)
          `).run(projectId, assetId, DEFAULT_CREATED);
        }
      })();
    });
    clearRepairMarker(libraryDir);
    const stats = withRawDatabase(libraryDir, (database) =>
      repairCaptureHistory(database, { ...PAGED_WALK_HELPERS, candidatePageSize }));
    assert.equal(stats.userMessagesRestored, 2, `page size ${candidatePageSize}: the empty-key row is restored along with the ordinary one`);
    withRawDatabase(libraryDir, (database) => {
      const rows = database.prepare("SELECT project_id, id, source_json FROM assets ORDER BY project_id, id").all();
      assert.deepEqual(rows.map((row) => JSON.parse(row.source_json).user_message), ["first prompt words", "first prompt words"]);
    });
  }
});
