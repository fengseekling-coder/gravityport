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
// - Writers store a kind only under a marker that matches their own rule, and
//   a trigger drops the stored kind whenever a statement changes the prompt —
//   so a process that predates the table (an older build, a long-running MCP
//   server from before an in-place update) can never leave a stale kind
//   behind; it leaves a missing row, which the search handles.
import { createHash } from "node:crypto";
import { dominantPromptSearchKind, promptSearchKindRuleFingerprint, searchKindFieldPatterns } from "../asset-search.mjs";
import { derivedMarkerCurrent, writeDerivedMarker } from "./schema-passes.mjs";

export const DERIVED_PROMPT_SEARCH_KIND_MARKER = "derived:prompt_search_kind";
// The leading number is the rule revision: bump it whenever
// dominantPromptSearchKind changes how it picks a kind. Alias-table edits and
// locale casing differences are picked up by the fingerprint on their own.
export const DERIVED_PROMPT_SEARCH_KIND_VERSION = `1-${createHash("sha256").update(promptSearchKindRuleFingerprint()).digest("hex").slice(0, 16)}`;
const PENDING_VALUE = `pending:${DERIVED_PROMPT_SEARCH_KIND_VERSION}`;
// Assets per page of the background passes: keyset pages of keys only, each
// its own short transaction — the same paging as the capture-history repair.
// The prompts never come back as a page: each one reaches JavaScript only as
// the argument of one mosa_prompt_search_kind call and is garbage right after,
// so a page never holds hundreds of full prompts alive at once.
export const PROMPT_SEARCH_KIND_PAGE_SIZE = 200;

/**
 * Open-path structure, catalog work only: the table and the trigger. A table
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
  // UPDATE OF prompt fires only for statements that assign the prompt, and
  // the comparison skips the ones that assign it unchanged (most saves).
  database.exec(`
    CREATE TRIGGER IF NOT EXISTS assets_prompt_search_kind_clear
    AFTER UPDATE OF prompt ON assets
    FOR EACH ROW WHEN NEW.prompt IS NOT OLD.prompt
    BEGIN
      DELETE FROM asset_prompt_search_kinds WHERE project_id = NEW.project_id AND asset_id = NEW.id;
    END
  `);
}

/** True when this process may read and write stored kinds. */
export function promptSearchKindsCurrent(database) {
  return derivedMarkerCurrent(database, DERIVED_PROMPT_SEARCH_KIND_MARKER, DERIVED_PROMPT_SEARCH_KIND_VERSION);
}

/**
 * Brings one asset's stored kind in line with the prompt the caller just
 * wrote. Call it inside the write transaction (so the marker cannot change in
 * between) after every statement that inserts an asset or may change its
 * prompt. Writes nothing when the stored kind is already right; drops it while
 * the marker belongs to another rule.
 */
export function syncPromptSearchKind(database, projectId, assetId, prompt) {
  if (!promptSearchKindsCurrent(database)) {
    database.prepare("DELETE FROM asset_prompt_search_kinds WHERE project_id = ? AND asset_id = ?").run(projectId, assetId);
    return;
  }
  database.prepare(`
    INSERT INTO asset_prompt_search_kinds (project_id, asset_id, kind) VALUES (?, ?, ?)
    ON CONFLICT(project_id, asset_id) DO UPDATE SET kind = excluded.kind WHERE kind IS NOT excluded.kind
  `).run(projectId, assetId, dominantPromptSearchKind(prompt));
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
 * The structured-field half of a kind filter as SQL. Every field joins one
 * string with char(31) around and between the values (tags_text already uses
 * it between tags), so an alias can never straddle two values and a value edge
 * reads as a non-alphanumeric neighbour — the same test as one value at a time.
 */
function fieldsMatchSql(database, alias, kind, kindParam, params) {
  const column = (name) => `${alias}.${name}`;
  const js = `mosa_asset_fields_match_search_kind(
      @${kindParam}, ${column("asset")}, ${column("id")}, ${column("skill")}, ${column("style")}, ${column("theme")},
      ${column("group_name")}, ${column("category")}, ${column("tags_text")}
    ) = 1`;
  const plan = searchKindFieldPatterns(kind);
  if (!plan.asciiFoldExact || !sqliteLowerIsAsciiOnly(database) || !plan.aliases.length) return js;
  const folded = `(char(31) || ${["asset", "id", "category", "group_name", "style", "theme", "skill", "tags_text"]
    .map((name) => `lower(COALESCE(${column(name)}, ''))`)
    .join(" || char(31) || ")} || char(31))`;
  params[`${kindParam}FoldUnsafe`] = `*[${plan.foldUnsafeChars}]*`;
  const tests = plan.aliases.map(({ alias: text, wordBounded }, index) => {
    const key = `${kindParam}Alias${index}`;
    params[key] = wordBounded ? `*[^a-z0-9]${globLiteral(text)}[^a-z0-9]*` : `*${globLiteral(text)}*`;
    return `${folded} GLOB @${key}`;
  });
  // GLOB reads text only up to an embedded NUL, so such rows take the
  // JavaScript rule too (instr compares by length and sees past it).
  return `(CASE WHEN instr(${folded}, char(0)) > 0 OR ${folded} GLOB @${kindParam}FoldUnsafe THEN ${js} ELSE (${tests.join(" OR ")}) END)`;
}

/**
 * The whole kind filter for the assets alias `alias`: `kind` is the query's
 * kind, bound as @`kindParam` (this function adds that and its own pattern
 * parameters to `params`). Asks the stored kind first, then the structured
 * fields, and the prompt only where no stored kind may be used.
 */
export function searchKindConditionSql(database, { alias, kind, kindParam, params }) {
  params[kindParam] = kind;
  const fields = fieldsMatchSql(database, alias, kind, kindParam, params);
  const askPrompt = `mosa_prompt_search_kind(${alias}.prompt) = @${kindParam}`;
  if (!promptSearchKindsCurrent(database)) return `(${fields} OR ${askPrompt})`;
  // The CASE operand runs once: 1 / 0 for a stored kind, NULL for a missing row.
  return `(CASE (
      SELECT stored.kind = @${kindParam} FROM asset_prompt_search_kinds stored
      WHERE stored.project_id = ${alias}.project_id AND stored.asset_id = ${alias}.id
    )
    WHEN 1 THEN 1
    WHEN 0 THEN ${fields}
    ELSE (${fields} OR ${askPrompt})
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
      rows = select.all(cursorProject, cursorProject, cursorId, batchSize);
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
 * Background maintenance of the stored kinds, in keyset pages.
 * 1. When the marker is not this process's rule: mark the re-derivation as
 *    pending (no process trusts the stored kinds meanwhile), recompute every
 *    asset, and restore the marker with the last page. Another process taking
 *    the pending mark over stops this walk at its next page.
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
  const store = (rows) => {
    let changed = 0;
    for (const row of rows) changed += derive.run(row.project_id, row.id).changes;
    return changed;
  };
  if (!promptSearchKindsCurrent(database)) {
    database.transaction(() => {
      if (promptSearchKindsCurrent(database)) return;
      writeDerivedMarker(database, DERIVED_PROMPT_SEARCH_KIND_MARKER, PENDING_VALUE);
    }).immediate();
    const finished = await walkPromptPages(database, {
      pageSql: `
        SELECT project_id, id FROM assets
        WHERE (project_id > ? OR (project_id = ? AND id > ?))
        ORDER BY project_id, id
        LIMIT ?
      `,
      batchSize,
      signal,
      onBatchCommitted,
      page: (rows) => {
        // Finished by a concurrent opener with the same rule, or taken over by
        // one with another rule: either way this walk has nothing left to do.
        if (markerValue.get(DERIVED_PROMPT_SEARCH_KIND_MARKER)?.value !== PENDING_VALUE) return false;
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
    pageSql: `
      SELECT a.project_id, a.id FROM assets a
      WHERE NOT EXISTS (
          SELECT 1 FROM asset_prompt_search_kinds stored
          WHERE stored.project_id = a.project_id AND stored.asset_id = a.id
        )
        AND (a.project_id > ? OR (a.project_id = ? AND a.id > ?))
      ORDER BY a.project_id, a.id
      LIMIT ?
    `,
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
