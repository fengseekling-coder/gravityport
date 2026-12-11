// Kind search without full prompts in JavaScript.
//
// A kind query ("海报", "logo", "包装" …) keeps an FTS candidate when one of
// its short structured fields names the kind, or when the prompt's dominant
// kind (dominantPromptSearchKind: earliest alias, longer on a tie) is that
// kind. Asking both halves in JavaScript hands every candidate's fields and
// full prompt to a SQL function on every page — tens of megabytes of
// short-lived strings per page on a library of long prompts. So:
// - the prompt half is stored per asset in asset_prompt_search_kinds, computed
//   once per prompt write; a narrow WITHOUT ROWID table rather than a column on
//   assets, whose rows run to many overflow pages a trailing column would sit
//   behind;
// - the structured half runs as plain SQL (ASCII lower() and GLOB), with the
//   JavaScript rule kept for the characters and locales where the two differ.
//
// Search results never change because of the stored kinds:
// - A missing row means "not derived": the search asks the prompt for that
//   asset, exactly as before. The table fills in the background.
// - The library_meta marker records the rule version every stored row follows.
//   A process whose rule differs (aliases changed, a locale with other casing,
//   an interrupted re-derivation) trusts no stored row and asks every prompt
//   until its own re-derivation completes.
// - Every check of the marker happens inside the statement it guards: a search
//   reads it in the same snapshot as the stored kinds, and a writer stores a
//   kind in the same statement that checks the marker matches its own rule.
//   Another process can change the marker between two statements, never
//   inside one.
// - Triggers drop the stored kind whenever a statement inserts an asset,
//   changes its prompt or key, or deletes it — so a process that predates the
//   table (an older build, a long-running MCP server from before an in-place
//   update), or any other direct write, can never leave a stale kind behind;
//   it leaves a missing row, which the search handles.
import { createHash, randomUUID } from "node:crypto";
import { dominantPromptSearchKind, promptSearchKindRuleFingerprint, searchKindFieldPatterns } from "../asset-search.mjs";
import { derivedMarkerCurrent, writeDerivedMarker } from "./schema-passes.mjs";

export const DERIVED_PROMPT_SEARCH_KIND_MARKER = "derived:prompt_search_kind";
// The leading number is the rule revision: bump it whenever
// dominantPromptSearchKind changes how it picks a kind. Alias-table edits and
// locale casing differences are picked up by the fingerprint on their own.
export const DERIVED_PROMPT_SEARCH_KIND_VERSION = `1-${createHash("sha256").update(promptSearchKindRuleFingerprint()).digest("hex").slice(0, 16)}`;
// Assets per page of the background passes: keyset pages of keys only, each
// its own short transaction — the same paging as the capture-history repair.
// The prompts never come back as a page: each one reaches JavaScript only as
// the argument of one mosa_prompt_search_kind call and is garbage right after,
// so a page never holds hundreds of full prompts alive at once.
export const PROMPT_SEARCH_KIND_PAGE_SIZE = 200;
// The keyset pages of the two background walks: every asset, and the assets
// without a stored kind. The row-value comparison is what lets SQLite seek to
// the cursor on the primary key; the equivalent OR form scans from the start
// on every page.
export const PROMPT_SEARCH_KIND_WALK_SQL = Object.freeze({
  all: `
    SELECT project_id, id FROM assets
    WHERE (project_id, id) > (?, ?)
    ORDER BY project_id, id
    LIMIT ?
  `,
  missing: `
    SELECT a.project_id, a.id FROM assets a
    WHERE NOT EXISTS (
        SELECT 1 FROM asset_prompt_search_kinds stored
        WHERE stored.project_id = a.project_id AND stored.asset_id = a.id
      )
      AND (a.project_id, a.id) > (?, ?)
    ORDER BY a.project_id, a.id
    LIMIT ?
  `,
});

/**
 * Open-path structure, catalog work only: the table and its triggers. A table
 * created right now is empty, so the marker — "every stored row follows this
 * rule" — holds at once, and the search uses each row the background fill
 * writes from its first page on.
 */
export function ensurePromptSearchKindTable(database) {
  const exists = database.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'asset_prompt_search_kinds'").get();
  if (!exists) {
    database.transaction(() => {
      if (database.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'asset_prompt_search_kinds'").get()) return;
      database.exec(`
        CREATE TABLE asset_prompt_search_kinds (
          project_id TEXT NOT NULL,
          asset_id TEXT NOT NULL,
          kind TEXT NOT NULL,
          PRIMARY KEY (project_id, asset_id),
          FOREIGN KEY (project_id, asset_id) REFERENCES assets(project_id, id) ON DELETE CASCADE ON UPDATE CASCADE
        ) WITHOUT ROWID
      `);
      writeDerivedMarker(database, DERIVED_PROMPT_SEARCH_KIND_MARKER, DERIVED_PROMPT_SEARCH_KIND_VERSION);
    }).immediate();
  }
  // A stored kind belongs to one prompt under one key. UPDATE OF fires only
  // for statements that assign one of these columns, and the comparison skips
  // the ones that assign them unchanged (most saves). The insert trigger clears
  // a row left under a reused key (a delete with foreign keys off), the delete
  // trigger covers deletes with foreign keys off; with them on, the cascade
  // already did both.
  database.exec(`
    CREATE TRIGGER IF NOT EXISTS assets_prompt_search_kind_update
    AFTER UPDATE OF prompt, project_id, id ON assets
    FOR EACH ROW WHEN NEW.prompt IS NOT OLD.prompt OR NEW.project_id IS NOT OLD.project_id OR NEW.id IS NOT OLD.id
    BEGIN
      DELETE FROM asset_prompt_search_kinds WHERE project_id = OLD.project_id AND asset_id = OLD.id;
      DELETE FROM asset_prompt_search_kinds WHERE project_id = NEW.project_id AND asset_id = NEW.id;
    END;
    CREATE TRIGGER IF NOT EXISTS assets_prompt_search_kind_insert
    AFTER INSERT ON assets
    BEGIN
      DELETE FROM asset_prompt_search_kinds WHERE project_id = NEW.project_id AND asset_id = NEW.id;
    END;
    CREATE TRIGGER IF NOT EXISTS assets_prompt_search_kind_delete
    AFTER DELETE ON assets
    BEGIN
      DELETE FROM asset_prompt_search_kinds WHERE project_id = OLD.project_id AND asset_id = OLD.id;
    END
  `);
}

/** True when this process may read and write stored kinds. */
export function promptSearchKindsCurrent(database) {
  return derivedMarkerCurrent(database, DERIVED_PROMPT_SEARCH_KIND_MARKER, DERIVED_PROMPT_SEARCH_KIND_VERSION);
}

/**
 * Stores one asset's kind for the prompt the caller just wrote, after every
 * statement that inserts an asset or may change its prompt. One statement
 * checks the marker and writes, so the kind is stored only under this
 * process's own rule; under another rule's marker it stores nothing (the
 * triggers already dropped any row a prompt change made stale, and a
 * re-derivation recomputes the rest). Writes nothing when the stored kind is
 * already right.
 */
export function syncPromptSearchKind(database, projectId, assetId, prompt) {
  database.prepare(`
    INSERT INTO asset_prompt_search_kinds (project_id, asset_id, kind)
    SELECT ?, ?, ? WHERE (SELECT value FROM library_meta WHERE key = ?) = ?
    ON CONFLICT(project_id, asset_id) DO UPDATE SET kind = excluded.kind WHERE kind IS NOT excluded.kind
  `).run(projectId, assetId, dominantPromptSearchKind(prompt), DERIVED_PROMPT_SEARCH_KIND_MARKER, DERIVED_PROMPT_SEARCH_KIND_VERSION);
}

// Wraps GLOB metacharacters so an alias always matches literally.
function globLiteral(text) {
  return text.replace(/[*?[\]]/g, (char) => `[${char}]`);
}

// SQLite's lower() folds ASCII only; checked once per connection, because the
// GLOB path is only exact under that fold (an ICU build would fold more).
const asciiOnlyLowerByDatabase = new WeakMap();
function sqliteLowerIsAsciiOnly(database) {
  if (!asciiOnlyLowerByDatabase.has(database)) {
    asciiOnlyLowerByDatabase.set(database, database.prepare("SELECT lower(?) = ? AS ascii").get("A\u00C9\u0130\u212A", "a\u00C9\u0130\u212A").ascii === 1);
  }
  return asciiOnlyLowerByDatabase.get(database);
}

/**
 * The structured-field half of a kind filter as SQL, valued 1 or 0. Every
 * field joins one string with char(31) around and between the values
 * (tags_text already uses it between tags), so an alias can never straddle two
 * values and a value edge reads as a non-alphanumeric neighbour — the same
 * test as one value at a time. The equivalence covers the values the store
 * writes, which are always valid UTF-8 text; bytes written around it (BLOBs,
 * invalid UTF-8) can read differently in SQL and in JavaScript.
 */
function fieldsMatchSql(database, alias, kind, kindParam, params) {
  const column = (name) => `${alias}.${name}`;
  const js = `(mosa_asset_fields_match_search_kind(
      @${kindParam}, ${column("asset")}, ${column("id")}, ${column("skill")}, ${column("style")}, ${column("theme")},
      ${column("group_name")}, ${column("category")}, ${column("tags_text")}
    ) = 1)`;
  const plan = searchKindFieldPatterns(kind);
  if (!plan.asciiFoldExact || !sqliteLowerIsAsciiOnly(database) || !plan.aliases.length) return js;
  const folded = `char(31) || ${["asset", "id", "category", "group_name", "style", "theme", "skill", "tags_text"]
    .map((name) => `lower(COALESCE(${column(name)}, ''))`)
    .join(" || char(31) || ")} || char(31)`;
  params[`${kindParam}FoldUnsafe`] = `*[${plan.foldUnsafeChars}]*`;
  const tests = plan.aliases.map(({ alias: text, wordBounded }, index) => {
    const key = `${kindParam}Alias${index}`;
    params[key] = wordBounded ? `*[^a-z0-9]${globLiteral(text)}[^a-z0-9]*` : `*${globLiteral(text)}*`;
    return `WHEN folded GLOB @${key} THEN 1`;
  });
  // The joined string is built once per row in a one-row subquery (OFFSET 0
  // keeps it from being flattened back into every test), and CASE stops at the
  // first alias that matches. GLOB reads text only up to an embedded NUL, so
  // such rows take the JavaScript rule too (instr compares by length and sees
  // past it).
  return `(SELECT CASE
      WHEN instr(folded, char(0)) > 0 OR folded GLOB @${kindParam}FoldUnsafe THEN ${js}
      ${tests.join("\n      ")}
      ELSE 0
    END FROM (SELECT ${folded} AS folded LIMIT 1 OFFSET 0))`;
}

/**
 * The whole kind filter for the assets alias `alias`: `kind` is the query's
 * kind, bound as @`kindParam` (this function adds that and its own marker and
 * pattern parameters to `params`). Asks the stored kind first, then the
 * structured fields, and the prompt only where no stored kind may be used.
 */
export function searchKindConditionSql(database, { alias, kind, kindParam, params }) {
  params[kindParam] = kind;
  params[`${kindParam}MarkerKey`] = DERIVED_PROMPT_SEARCH_KIND_MARKER;
  params[`${kindParam}RuleVersion`] = DERIVED_PROMPT_SEARCH_KIND_VERSION;
  const fields = fieldsMatchSql(database, alias, kind, kindParam, params);
  const fieldsThenPrompt = `CASE WHEN ${fields} THEN 1 ELSE mosa_prompt_search_kind(${alias}.prompt) = @${kindParam} END`;
  // The marker is read in the statement itself (once: it is uncorrelated), so
  // it and the stored kinds come from one snapshot. The CASE operand runs once
  // per row: 1 / 0 for a stored kind this rule may use, NULL for a missing row
  // or a marker of another rule.
  return `(CASE (
      CASE WHEN (SELECT value FROM library_meta WHERE key = @${kindParam}MarkerKey) = @${kindParam}RuleVersion THEN (
        SELECT stored.kind = @${kindParam} FROM asset_prompt_search_kinds stored
        WHERE stored.project_id = ${alias}.project_id AND stored.asset_id = ${alias}.id
      ) END
    )
    WHEN 1 THEN 1
    WHEN 0 THEN ${fields}
    ELSE ${fieldsThenPrompt}
  END) = 1`;
}

async function walkPromptPages(database, { pageSql, batchSize, signal, onBatchCommitted, page }) {
  const select = database.prepare(pageSql);
  let cursorProject = "";
  let cursorId = "";
  for (;;) {
    // A shutdown abort stops between two pages, never inside a transaction.
    if (signal?.aborted) return false;
    let rows = [];
    const proceed = database.transaction(() => {
      rows = select.all(cursorProject, cursorId, batchSize);
      return page(rows);
    }).immediate();
    if (proceed === false) return false;
    if (typeof onBatchCommitted === "function") onBatchCommitted();
    if (rows.length < batchSize) return true;
    const last = rows[rows.length - 1];
    cursorProject = last.project_id;
    cursorId = last.id;
    await new Promise((resolve) => setImmediate(resolve));
  }
}

/**
 * Background maintenance of the stored kinds, in keyset pages (a row-value
 * seek on the assets primary key, so each page starts where the last one
 * ended).
 * 1. When the marker is not this process's rule: mark the re-derivation as
 *    pending under a token of this walk alone (no process trusts the stored
 *    kinds meanwhile), recompute every asset, and restore the marker with the
 *    last page. Any other walk taking the pending mark over — another rule, or
 *    another opener with this same rule — stops this one at its next page, so
 *    a marker is only ever restored by the walk that recomputed every row
 *    since it was set.
 * 2. Fill every asset without a stored kind (a new table, prompt edits by
 *    processes that predate it, writes made while the marker was pending).
 *    Marker-free: on a filled library the probe walks only the assets primary
 *    key and the table's own key.
 * Never changes what a search returns, so nothing is announced.
 */
export async function derivePromptSearchKindsBatched(database, { batchSize = PROMPT_SEARCH_KIND_PAGE_SIZE, signal, onBatchCommitted } = {}) {
  const stats = { recomputed: 0, filled: 0 };
  const derive = database.prepare(`
    INSERT INTO asset_prompt_search_kinds (project_id, asset_id, kind)
    SELECT project_id, id, mosa_prompt_search_kind(prompt) FROM assets WHERE project_id = ? AND id = ?
    ON CONFLICT(project_id, asset_id) DO UPDATE SET kind = excluded.kind WHERE kind IS NOT excluded.kind
  `);
  const markerValue = database.prepare("SELECT value FROM library_meta WHERE key = ?");
  const pendingToken = `pending:${DERIVED_PROMPT_SEARCH_KIND_VERSION}:${randomUUID()}`;
  const store = (rows) => {
    let changed = 0;
    for (const row of rows) changed += derive.run(row.project_id, row.id).changes;
    return changed;
  };
  if (!promptSearchKindsCurrent(database)) {
    database.transaction(() => {
      if (promptSearchKindsCurrent(database)) return;
      writeDerivedMarker(database, DERIVED_PROMPT_SEARCH_KIND_MARKER, pendingToken);
    }).immediate();
    const finished = await walkPromptPages(database, {
      pageSql: PROMPT_SEARCH_KIND_WALK_SQL.all,
      batchSize,
      signal,
      onBatchCommitted,
      page: (rows) => {
        // Finished by a concurrent opener with the same rule, or taken over by
        // one with another rule: either way this walk has nothing left to do.
        if (markerValue.get(DERIVED_PROMPT_SEARCH_KIND_MARKER)?.value !== pendingToken) return false;
        stats.recomputed += store(rows);
        if (rows.length < batchSize) {
          writeDerivedMarker(database, DERIVED_PROMPT_SEARCH_KIND_MARKER, DERIVED_PROMPT_SEARCH_KIND_VERSION);
        }
        return true;
      },
    });
    if (!finished && !promptSearchKindsCurrent(database)) return stats;
  }
  await walkPromptPages(database, {
    pageSql: PROMPT_SEARCH_KIND_WALK_SQL.missing,
    batchSize,
    signal,
    onBatchCommitted,
    page: (rows) => {
      if (!promptSearchKindsCurrent(database)) return false;
      stats.filled += store(rows);
      return true;
    },
  });
  return stats;
}
