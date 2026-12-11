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
// Asset keys per page of the background walks — the same paging as the
// capture-history repair. A page visits exactly this many keys (fewer on the
// last), whether or not any of them needs a kind, and each write transaction
// covers one page at most.
export const PROMPT_SEARCH_KIND_PAGE_SIZE = 200;
// The key pages of the background walks, with whether each key already has a
// stored kind. Neither filters, so LIMIT bounds the rows a page visits. The
// first page has no cursor condition at all, so no key — not even the smallest
// possible one — falls on the wrong side of it; later pages use a row-value
// comparison, which SQLite turns into a seek on the primary key (the OR
// spelling of the same condition rescans the key from its start).
const WALK_PAGE_COLUMNS = `
  a.project_id, a.id, EXISTS (
    SELECT 1 FROM asset_prompt_search_kinds stored
    WHERE stored.project_id = a.project_id AND stored.asset_id = a.id
  ) AS stored`;
export const PROMPT_SEARCH_KIND_WALK_SQL = Object.freeze({
  first: `SELECT ${WALK_PAGE_COLUMNS} FROM assets a ORDER BY a.project_id, a.id LIMIT ?`,
  next: `SELECT ${WALK_PAGE_COLUMNS} FROM assets a WHERE (a.project_id, a.id) > (?, ?) ORDER BY a.project_id, a.id LIMIT ?`,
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

// One background walk over every asset key, a page at a time. Each page:
// 1. reads its keys in a plain read snapshot, taking no lock;
// 2. works out the kinds of the keys it has to write (every key, or the keys
//    without a stored kind) outside any lock, reading one prompt at a time, so
//    no more than one full prompt is alive at once;
// 3. writes them in one short IMMEDIATE transaction that checks again: the
//    walk still owns the marker (`stillOurs`), the asset row still exists, and
//    — for the fill — the stored kind is still missing. If another connection
//    committed anything since the page was read, a prompt may have changed
//    under the kinds worked out in step 2, so that page works its kinds out
//    again inside the lock from the prompts as they are now.
// The three steps of a page run without yielding: data_version only moves for
// commits by other connections, so a write through this same connection in
// between would go unnoticed. The walk yields between pages only. Pages with
// nothing to write take no write lock at all. `finish` runs inside the last
// page's write transaction.
async function walkPromptPages(database, { everyAsset, batchSize, signal, onBatchCommitted, stillOurs, finish = null }) {
  const firstPage = database.prepare(PROMPT_SEARCH_KIND_WALK_SQL.first);
  const nextPage = database.prepare(PROMPT_SEARCH_KIND_WALK_SQL.next);
  const promptOf = database.prepare("SELECT prompt FROM assets WHERE project_id = ? AND id = ?").pluck();
  // Changes only when another connection commits.
  const dataVersion = database.prepare("PRAGMA data_version").pluck();
  const onConflict = everyAsset
    ? "DO UPDATE SET kind = excluded.kind WHERE kind IS NOT excluded.kind"
    : "DO NOTHING";
  const storeWorkedOut = database.prepare(`
    INSERT INTO asset_prompt_search_kinds (project_id, asset_id, kind)
    SELECT project_id, id, ? FROM assets WHERE project_id = ? AND id = ?
    ON CONFLICT(project_id, asset_id) ${onConflict}
  `);
  const storeFromPrompt = database.prepare(`
    INSERT INTO asset_prompt_search_kinds (project_id, asset_id, kind)
    SELECT project_id, id, mosa_prompt_search_kind(prompt) FROM assets WHERE project_id = ? AND id = ?
    ON CONFLICT(project_id, asset_id) ${onConflict}
  `);
  let written = 0;
  let lastKey = null;
  for (;;) {
    // A shutdown abort stops between two pages, never inside a transaction.
    if (signal?.aborted || !stillOurs()) return { finished: false, written };
    const versionRead = dataVersion.get();
    const keys = lastKey ? nextPage.all(lastKey.project_id, lastKey.id, batchSize) : firstPage.all(batchSize);
    const lastPage = keys.length < batchSize;
    const work = everyAsset ? keys : keys.filter((key) => !key.stored);
    const kinds = work.map((key) => dominantPromptSearchKind(promptOf.get(key.project_id, key.id) ?? ""));
    if (work.length || (lastPage && finish)) {
      const proceed = database.transaction(() => {
        if (!stillOurs()) return false;
        const unchanged = dataVersion.get() === versionRead;
        work.forEach((key, index) => {
          written += (unchanged
            ? storeWorkedOut.run(kinds[index], key.project_id, key.id)
            : storeFromPrompt.run(key.project_id, key.id)).changes;
        });
        if (lastPage && finish) finish();
        return true;
      }).immediate();
      if (!proceed) return { finished: false, written };
    }
    if (typeof onBatchCommitted === "function") onBatchCommitted();
    if (lastPage) return { finished: true, written };
    lastKey = keys[keys.length - 1];
    await new Promise((resolve) => setImmediate(resolve));
  }
}

/**
 * Background maintenance of the stored kinds, in pages of asset keys (see
 * walkPromptPages: no lock while reading, one short write per page at most).
 * 1. When the marker is not this process's rule: mark the re-derivation as
 *    pending under a token of this walk alone (no process trusts the stored
 *    kinds meanwhile), recompute every asset, and restore the marker with the
 *    last page. Any other walk taking the pending mark over — another rule, or
 *    another opener with this same rule — stops this one at its next page, so
 *    a marker is only ever restored by the walk that recomputed every row
 *    since it was set.
 * 2. Fill every asset without a stored kind (a new table, prompt edits by
 *    processes that predate it, writes made while the marker was pending).
 *    On a filled library this reads the assets primary key and the table's
 *    own key, page by page, and writes nothing.
 * Never changes what a search returns, so nothing is announced.
 */
export async function derivePromptSearchKindsBatched(database, { batchSize = PROMPT_SEARCH_KIND_PAGE_SIZE, signal, onBatchCommitted } = {}) {
  const stats = { recomputed: 0, filled: 0 };
  const markerValue = database.prepare("SELECT value FROM library_meta WHERE key = ?").pluck();
  const pendingToken = `pending:${DERIVED_PROMPT_SEARCH_KIND_VERSION}:${randomUUID()}`;
  if (!promptSearchKindsCurrent(database)) {
    database.transaction(() => {
      if (promptSearchKindsCurrent(database)) return;
      writeDerivedMarker(database, DERIVED_PROMPT_SEARCH_KIND_MARKER, pendingToken);
    }).immediate();
    const rederived = await walkPromptPages(database, {
      everyAsset: true,
      batchSize,
      signal,
      onBatchCommitted,
      // Finished by a concurrent opener with the same rule, or taken over by
      // one with another rule: either way this walk has nothing left to do.
      stillOurs: () => markerValue.get(DERIVED_PROMPT_SEARCH_KIND_MARKER) === pendingToken,
      finish: () => writeDerivedMarker(database, DERIVED_PROMPT_SEARCH_KIND_MARKER, DERIVED_PROMPT_SEARCH_KIND_VERSION),
    });
    stats.recomputed = rederived.written;
    if (!rederived.finished && !promptSearchKindsCurrent(database)) return stats;
  }
  const filled = await walkPromptPages(database, {
    everyAsset: false,
    batchSize,
    signal,
    onBatchCommitted,
    stillOurs: () => promptSearchKindsCurrent(database),
  });
  stats.filled = filled.written;
  return stats;
}
