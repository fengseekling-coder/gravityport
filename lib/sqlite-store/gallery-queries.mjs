import { normalizeAssetSort } from "../asset-sort.js";
import { assetSearchKind, normalizeAssetSearchQuery } from "../asset-search.mjs";
import { recentCutoffTimestamp } from "../recent-window.js";
import { attachAssetTags } from "./asset-records.mjs";
import {
  assetTimeFilterKey, encodeCursor, isGalleryRowAfterCursor, isStackRowAfterCursor,
  normalizeLimit, normalizeStackSort, parseCursor, parseStackCursor, SELECTION_PAGE_SIZE,
} from "./cursors.mjs";
import {
  appendFilterConditions, appendSearchConditions, buildCollapsedMatchedCte, listCollapsedAssetPage,
  pageAssetColumns, pageRowToAsset, PAGE_SELECTION_COLUMNS, selectionPageAssets,
} from "./gallery-page.mjs";
import { searchKindConditionSql } from "./prompt-search-kind.mjs";
import { createSearchPageCache } from "./search-page-cache.mjs";
import {
  buildFtsQuery, buildSearchScoreSql, escapeLikePattern, isIndexedShortUnicodeTerm,
  plainAsciiSearchTerms, resolveAssetSearchQuery,
} from "./search-sql.mjs";
import { annotateAssetStackCovers, annotateGalleryNodeSort, stackSummary } from "./stacks.mjs";
import { DEFAULT_PROJECT_ID, sanitizeId, sanitizeProjectId } from "./util.mjs";

const SHORT_UNICODE_CANDIDATE_LIMIT = 250;

// All three reads are synchronous so membership can run inside a SQLite write transaction.
export function createGalleryQueries(database) {
  const ftsPageCache = createSearchPageCache();
  let localAssetRevision = 0;
  return {
    invalidate() {
      localAssetRevision += 1;
      ftsPageCache.clear();
    },
    membership(filters, ids) {
      // Selection rows bypass the page cache and avoid hydrating full assets.
      return this.rows({ ...filters, selectionOnly: true, stackCoverAnnotations: false }, ids, true);
    },
    listAssetPage(filters) {
      // "Recent" is relative to now (rounded to the minute). Pin the cutoff
      // once per call so the query and the search page cache key below use
      // the same window, and a cached page is not served once it has moved.
      if (filters.recent && !Number.isFinite(filters.recentSince)) filters = { ...filters, recentSince: recentCutoffTimestamp() };
      const projectId = sanitizeProjectId(filters.projectId || DEFAULT_PROJECT_ID);
      // Select-all pages are capped; a check of named targets never is.
      const limit = filters.selectionOnly && !filters.everyRow
        ? normalizeLimit(filters.limit, SELECTION_PAGE_SIZE) || SELECTION_PAGE_SIZE
        : normalizeLimit(filters.limit);
      const sort = normalizeAssetSort(filters.sort);
      const searchQuery = resolveAssetSearchQuery(database, projectId, filters.query);
      const cursor = parseCursor(filters.cursor, sort, searchQuery, assetTimeFilterKey(filters));
      // The raw asset collection is the default API contract. Only the gallery
      // opts into collapsed logical nodes. Keeping these semantics separate
      // prevents exports/batch operations from silently losing Stack members.
      if (filters.collapseStacks && !filters.archived && !filters.trash
        && database.prepare("SELECT 1 FROM asset_stacks WHERE project_id = ? LIMIT 1").get(projectId)) {
        return listCollapsedAssetPage(database, { filters, projectId, limit, sort, searchQuery, cursor });
      }
      const baseConditions = [
        "a.project_id = @projectId",
        filters.trash ? "a.deleted_at IS NOT NULL" : "a.deleted_at IS NULL",
      ];
      if (!filters.trash) baseConditions.push(filters.archived ? "a.archived = 1" : "a.archived = 0");
      // Incremental reconciliation: restrict the whole query (page and count) to
      // a caller-provided asset id set so one small request can re-evaluate
      // exactly the affected rows under the full request semantics.
      const reconcileAssetIds = Array.isArray(filters.assetIds) && filters.assetIds.length
        ? [...new Set(filters.assetIds.map((assetId) => sanitizeId(assetId, "asset")))]
        : null;
      if (reconcileAssetIds) baseConditions.push("a.id IN (SELECT CAST(value AS TEXT) FROM json_each(@reconcileAssetIds))");
      const params = { projectId };
      if (reconcileAssetIds) params.reconcileAssetIds = JSON.stringify(reconcileAssetIds);
      appendFilterConditions(baseConditions, params, filters);
      const pageConditions = [...baseConditions];
      if (cursor && !searchQuery) {
        if (sort === "name") {
          pageConditions.push("(a.sort_name > @cursorSortName OR (a.sort_name = @cursorSortName AND a.id > @cursorId))");
          params.cursorSortName = cursor.sortName;
        } else {
          const comparison = sort === "oldest" ? ">" : "<";
          pageConditions.push(`(a.created_at ${comparison} @cursorCreatedAt OR (a.created_at = @cursorCreatedAt AND a.id ${comparison} @cursorId))`);
          params.cursorCreatedAt = cursor.createdAt;
        }
        params.cursorId = cursor.id;
      }
      let pageFrom = "assets a";
      let countFrom = "assets a";
      let totalConditions = [...baseConditions];
      const searchTerms = searchQuery ? searchQuery.split(/\s+/u).filter(Boolean) : [];
      const searchKind = searchTerms.length ? assetSearchKind(searchQuery) : "";
      const indexedShortUnicodeTerms = searchTerms.filter(isIndexedShortUnicodeTerm);
      // An ordered asset scan is fast for common terms, but it has to visit
      // nearly the entire project for a rare term. Probe the short-term index
      // with a cap and use direct asset lookups only for a small candidate set.
      let usesShortUnicodeCandidates = false;
      if (indexedShortUnicodeTerms.length && indexedShortUnicodeTerms.length === searchTerms.length && !searchKind) {
        const candidates = database.prepare(`
          SELECT d.asset_id
          FROM asset_search_terms st
          CROSS JOIN asset_search_docs d ON d.doc_id = st.doc_id AND d.project_id = @projectId
          WHERE st.term = @term
          LIMIT @probeLimit
        `).pluck().all({ projectId, term: indexedShortUnicodeTerms[0], probeLimit: SHORT_UNICODE_CANDIDATE_LIMIT + 1 });
        if (candidates.length <= SHORT_UNICODE_CANDIDATE_LIMIT) {
          usesShortUnicodeCandidates = true;
          params.shortUnicodeCandidates = JSON.stringify(candidates);
          pageFrom = countFrom = `json_each(@shortUnicodeCandidates) candidate
            CROSS JOIN assets a ON a.project_id = @projectId AND a.id = CAST(candidate.value AS TEXT)`;
        }
      }
      // Whole-string exact match: pasting a full id or file name from the
      // Inspector must find that one asset even though machine-generated name
      // segments no longer enter search_text/FTS. Only a single term shaped
      // like an id / file name can be such a string (both stores sanitize
      // spaces out of both values), and kind-intent searches keep their
      // FTS-join page shape, so the OR-ed fallback below only exists on the
      // other paths.
      const exactMatchTerm = searchTerms.length === 1 && !searchKind
        && /^[a-z0-9][a-z0-9._-]*$/i.test(searchTerms[0])
        ? searchQuery
        : "";
      const exactMatchCondition = exactMatchTerm
        ? "mosa_asset_exact_match(a.id, a.asset, @exactMatchTerm) = 1"
        : "";
      if (exactMatchTerm) params.exactMatchTerm = exactMatchTerm;
      indexedShortUnicodeTerms.forEach((term, index) => {
        const key = `shortUnicodeTerm${index}`;
        params[key] = term;
        // Drive the page from the requested sort index and probe the short-term
        // primary key per candidate asset. Using IN here makes SQLite build the
        // entire matching asset-id set first (50k rows for a common term) before
        // LIMIT can stop the page scan, which defeats the purpose of the short
        // term index for broad CJK queries. The doc mapping turns the asset id
        // into its stable integer doc id (task 348).
        const condition = `EXISTS (
          SELECT 1 FROM asset_search_terms short_term
          JOIN asset_search_docs short_doc ON short_doc.doc_id = short_term.doc_id
          WHERE short_term.term = @${key}
            AND short_doc.project_id = a.project_id
            AND short_doc.asset_id = a.id
        )`;
        pageConditions.push(condition);
        totalConditions.push(condition);
      });
      // Query planning may translate or normalize the user input before this
      // point. Every downstream search path must consume the same effective
      // query; mixing raw input here would accidentally AND the rewritten CJK
      // predicates with stale English FTS terms.
      const indexedLikeTerms = !searchKind ? plainAsciiSearchTerms(searchQuery) : [];
      const usesIndexedLike = indexedLikeTerms.length > 0;
      const indexedFtsTerms = usesIndexedLike ? indexedLikeTerms.filter((term) => [...term].length >= 3) : [];
      const indexedShortTerms = usesIndexedLike ? indexedLikeTerms.filter((term) => [...term].length < 3) : [];
      if (indexedFtsTerms.length) params.indexedFtsQuery = buildFtsQuery(indexedFtsTerms.join(" "));
      // FTS5's trigram tokenizer can index substring terms of three or more
      // Unicode characters. Use it to drive the candidate set whenever possible;
      // one/two-character terms remain LIKE predicates on that already narrowed
      // set (or on the project index when every term is short).
      const ftsTerms = usesIndexedLike ? [] : searchTerms.filter((term) => [...term].length >= 3);
      const likeTerms = searchTerms.filter((term) => [...term].length < 3);
      const usesFts = ftsTerms.length > 0;
      const searchScoreSql = searchKind ? buildSearchScoreSql(searchTerms, params) : "1";
      if (usesFts) {
        params.ftsQuery = buildFtsQuery(ftsTerms.join(" "));
        const ftsMembership = "a.id IN (SELECT asset_id FROM asset_fts WHERE project_id = @projectId AND content MATCH @ftsQuery)";
        if (searchKind) {
          // Type-intent searches need global relevance ranking, so FTS drives the
          // candidate rows and the exact scorer ranks only those matches.
          pageFrom = "asset_fts JOIN assets a ON a.project_id = asset_fts.project_id AND a.id = asset_fts.asset_id";
          pageConditions.push("asset_fts.project_id = @projectId", "asset_fts.content MATCH @ftsQuery");
        } else {
          // Generic content searches already have exact AND membership from FTS.
          // Let the requested sort index drive the page so LIMIT can stop after
          // 101 matching assets instead of ranking/sorting every FTS hit.
          pageFrom = `assets a INDEXED BY ${sort === "name" ? "assets_project_name_idx" : "assets_project_created_idx"}`;
          pageConditions.push(exactMatchCondition ? `(${ftsMembership} OR ${exactMatchCondition})` : ftsMembership);
        }
        if (!searchKind && exactMatchCondition) {
          // An exact-only hit has no asset_fts row, so the count must run from
          // the assets table with the FTS membership as one OR arm.
          countFrom = "assets a";
          totalConditions.push(`(${ftsMembership} OR ${exactMatchCondition})`);
        } else {
          countFrom = "asset_fts JOIN assets a ON a.project_id = asset_fts.project_id AND a.id = asset_fts.asset_id";
          totalConditions.push("asset_fts.project_id = @projectId");
          totalConditions.push("asset_fts.content MATCH @ftsQuery");
        }
      } else if (indexedFtsTerms.length) {
        const indexedFtsMembership = "a.id IN (SELECT asset_id FROM asset_fts WHERE project_id = @projectId AND content MATCH @indexedFtsQuery)";
        pageFrom = `assets a INDEXED BY ${sort === "name" ? "assets_project_name_idx" : "assets_project_created_idx"}`;
        pageConditions.push(exactMatchCondition ? `(${indexedFtsMembership} OR ${exactMatchCondition})` : indexedFtsMembership);
        if (exactMatchCondition) {
          countFrom = "assets a";
          totalConditions.push(`(${indexedFtsMembership} OR ${exactMatchCondition})`);
        } else {
          countFrom = "asset_fts JOIN assets a ON a.project_id = asset_fts.project_id AND a.id = asset_fts.asset_id";
          totalConditions.push("asset_fts.project_id = @projectId", "asset_fts.content MATCH @indexedFtsQuery");
        }
      } else if (searchTerms.length && !usesShortUnicodeCandidates) {
        pageFrom = `assets a INDEXED BY ${sort === "name" ? "assets_project_name_idx" : "assets_project_created_idx"}`;
      }
      if (searchTerms.length) {
        const fallbackTerms = (usesIndexedLike ? indexedShortTerms : (usesFts ? likeTerms : searchTerms))
          .filter((term) => !indexedShortUnicodeTerms.includes(term));
        const likeConditions = [];
        fallbackTerms.forEach((term, index) => {
          const key = `likeTerm${index}`;
          // Task 348: the LIKE runs over the FTS content table's copy of the
          // search text (narrow rows: id + project + asset + text) instead of
          // the wide assets rows. Same LOWER() + escape semantics as before;
          // the FTS-content copy exists exactly for live (non-trash) assets,
          // which is also the only place these short ASCII terms previously
          // had an index-driven path.
          likeConditions.push(`a.id IN (
            SELECT short_content.c1 FROM asset_fts_content short_content
            WHERE short_content.c0 = @projectId
              AND LOWER(short_content.c2) LIKE @${key} ESCAPE '\\'
          )`);
          params[key] = `%${escapeLikePattern(term)}%`;
        });
        if (exactMatchCondition) {
          // The exact whole string must not be AND-ed away by the per-term LIKE
          // filters. With no LIKE terms the FTS membership above is already
          // OR-ed with the exact match — pushing the exact arm again as a
          // standalone AND here would drop every non-exact row.
          if (likeConditions.length) {
            const condition = `(${likeConditions.join(" AND ")} OR ${exactMatchCondition})`;
            pageConditions.push(condition);
            totalConditions.push(condition);
          }
        } else {
          pageConditions.push(...likeConditions);
          totalConditions.push(...likeConditions);
        }
      }
      if (searchKind) {
        const kindCondition = searchKindConditionSql(database, { alias: "a", kind: searchKind, kindParam: "searchKind", params });
        pageConditions.push(kindCondition);
        totalConditions.push(kindCondition);
      }
      const cacheKey = !filters.selectionOnly && (usesFts || indexedFtsTerms.length) && limit > 0 ? JSON.stringify([
        projectId, limit, filters.cursor || null, filters.includeTotal !== false, Boolean(filters.archived), Boolean(filters.trash), filters.query,
        filters.source || null, filters.group || null, filters.category || null, filters.style || null,
        filters.conversation || null, filters.generationBatch || null, filters.mediaKind || null,
        Boolean(filters.favorite), Boolean(filters.recent), Boolean(filters.unorganized), filters.recent ? filters.recentSince : null,
        filters.createdAfterMs ?? null, filters.createdBeforeMs ?? null, sort,
        // Card rows and full rows are different answers to the same query.
        Boolean(filters.cardRows),
        // Every other input of the answer: the learning-library filters narrow
        // the rows, cover annotations change them, and a reconciliation id set
        // restricts them.
        filters.learningLibrary || null, filters.learningLibrary ? (filters.learningEntry || null) : null,
        filters.learningLibrary ? (filters.learningRun || null) : null, filters.stackCoverAnnotations !== false,
        Array.isArray(filters.assetIds) && filters.assetIds.length ? [...filters.assetIds] : null,
      ]) : null;
      const dataVersion = cacheKey ? database.pragma("data_version", { simple: true }) : null;
      const cached = cacheKey ? ftsPageCache.get(cacheKey, localAssetRevision, dataVersion) : null;
      if (cached) return cached;
      const orderBy = (alias = "a") => sort === "name"
        ? `${alias}.sort_name ASC, ${alias}.id ASC`
        : (sort === "oldest" ? `${alias}.created_at ASC, ${alias}.id ASC` : `${alias}.created_at DESC, ${alias}.id DESC`);
      let searchCursorCondition = "";
      if (cursor && searchTerms.length) {
        params.cursorId = cursor.id;
        params.cursorCreatedAt = cursor.createdAt;
        params.cursorSortName = cursor.sortName;
        const secondaryAfter = sort === "name"
          ? "(sort_name > @cursorSortName OR (sort_name = @cursorSortName AND id > @cursorId))"
          : (sort === "oldest"
            ? "(created_at > @cursorCreatedAt OR (created_at = @cursorCreatedAt AND id > @cursorId))"
            : "(created_at < @cursorCreatedAt OR (created_at = @cursorCreatedAt AND id < @cursorId))");
        if (searchKind) {
          params.cursorSearchScore = cursor.searchScore;
          const rankedSecondary = secondaryAfter.replaceAll("sort_name", "r.sort_name").replaceAll("created_at", "r.created_at").replaceAll(" id", " r.id");
          searchCursorCondition = ` AND (r._search_score < @cursorSearchScore OR (r._search_score = @cursorSearchScore AND ${rankedSecondary}))`;
        } else {
          const pageSecondary = secondaryAfter.replaceAll("sort_name", "a.sort_name").replaceAll("created_at", "a.created_at").replaceAll(" id", " a.id");
          pageConditions.push(pageSecondary);
        }
      }
      // MATERIALIZED keeps the native relevance expression single-evaluation
      // even though the outer query references it in WHERE, ORDER BY and cursor
      // predicates.
      const columns = filters.selectionOnly ? PAGE_SELECTION_COLUMNS : pageAssetColumns(filters);
      const select = searchKind
        ? `WITH ranked AS MATERIALIZED (
            SELECT ${columns}, (${searchScoreSql}) AS _search_score
            FROM ${pageFrom}
            WHERE ${pageConditions.join(" AND ")}
          )
          SELECT r.* FROM ranked r
          WHERE r._search_score > 0${searchCursorCondition}
          ORDER BY r._search_score DESC, ${orderBy("r")}`
        : `SELECT ${columns}, ${searchTerms.length ? 1 : 0} AS _search_score FROM ${pageFrom} WHERE ${pageConditions.join(" AND ")} ORDER BY ${orderBy("a")}`;
      // Keep the page query free of window aggregates. COUNT(*) OVER() makes SQLite materialise
      // every FTS match before it can apply LIMIT, which turns a 100-row gallery page into a
      // 50k-row sort. The separate count preserves the API's exact total while allowing the page
      // query to stop as soon as it has the next cursor row.
      const rows = limit > 0
        ? database.prepare(`${select} LIMIT @limit`).all({ ...params, limit: limit + 1 })
        : database.prepare(select).all(params);
      const hasMore = limit > 0 && rows.length > limit;
      const pageRows = hasMore ? rows.slice(0, limit) : rows;
      const covers = filters.stackCoverAnnotations !== false;
      let assets;
      if (filters.selectionOnly) {
        assets = selectionPageAssets(database, projectId, pageRows, { covers });
      } else {
        const pageAssets = pageRows.map((row) => pageRowToAsset(database, row, filters));
        // Cover annotations power the raw asset list's data-oriented callers;
        // a caller suppressing them (gallery search flattening) gets plain rows
        // so a matching cover never renders as a stack node.
        assets = attachAssetTags(database, projectId, covers ? annotateAssetStackCovers(database, pageAssets, projectId) : pageAssets);
        // Expose the exact ORDER BY tuple for incremental view updates.
        annotateGalleryNodeSort(assets, pageRows, { collapsed: false, ranked: Boolean(searchKind) });
      }
      const last = pageRows.at(-1);
      const canCountFtsDirectly = usesFts
        && !searchKind
        && likeTerms.length === 0
        && !exactMatchTerm
        && !filters.archived
        && !filters.trash
        && baseConditions.length === 3;
      // FTS5's trigram tokenizer only indexes terms of three or more characters,
      // so a direct MATCH count is only equivalent to the LIKE page query when
      // every term is indexable; otherwise the count would report zero while the
      // page still matches rows ("ab hello" style queries).
      const allIndexedLikeTermsIndexable = indexedLikeTerms.every((term) => [...term].length >= 3);
      const canCountIndexedFtsDirectly = usesIndexedLike
        && allIndexedLikeTermsIndexable
        && !exactMatchTerm
        && !filters.archived
        && !filters.trash
        && baseConditions.length === 3;
      const canUseDirectFtsCount = canCountFtsDirectly || canCountIndexedFtsDirectly;
      const canCountShortUnicodeDirectly = indexedShortUnicodeTerms.length > 0
        && indexedShortUnicodeTerms.length === searchTerms.length
        && !usesShortUnicodeCandidates
        && !searchKind
        && !exactMatchTerm
        && !filters.archived
        && !filters.trash
        && baseConditions.length === 3;
      const hasArchivedAssets = canUseDirectFtsCount && database.prepare(`
        SELECT 1 FROM assets INDEXED BY assets_project_created_idx
        WHERE project_id = @projectId AND archived = 1 AND deleted_at IS NULL LIMIT 1
      `).get(params);
      const includeTotal = filters.includeTotal !== false;
      const directShortUnicodeTotal = includeTotal && canCountShortUnicodeDirectly
        ? database.prepare(`
          SELECT COUNT(*) AS count
          FROM asset_search_terms first_term
          CROSS JOIN asset_search_docs d ON d.doc_id = first_term.doc_id AND d.project_id = @projectId
          CROSS JOIN assets a ON a.project_id = d.project_id AND a.id = d.asset_id
          WHERE first_term.term = @shortUnicodeTerm0
            AND a.deleted_at IS NULL
            AND a.archived = 0
            ${indexedShortUnicodeTerms.slice(1).map((_, index) => `AND EXISTS (
              SELECT 1 FROM asset_search_terms st${index + 1}
              WHERE st${index + 1}.doc_id = d.doc_id
                AND st${index + 1}.term = @shortUnicodeTerm${index + 1}
            )`).join("\n")}
        `).get(params).count
        : null;
      const total = includeTotal
        ? (directShortUnicodeTotal != null
          ? directShortUnicodeTotal
          : canUseDirectFtsCount && !hasArchivedAssets
          ? database.prepare("SELECT COUNT(*) AS count FROM asset_fts WHERE project_id = @projectId AND content MATCH @countFtsQuery").get({
            ...params,
            countFtsQuery: canCountFtsDirectly ? params.ftsQuery : params.indexedFtsQuery,
          }).count
          : database.prepare(`SELECT COUNT(*) AS count FROM ${countFrom} WHERE ${totalConditions.join(" AND ")}`).get(params).count)
        : null;
      const result = {
        assets,
        page: {
          total,
          nextCursor: hasMore && last ? encodeCursor(last, sort, searchQuery, assetTimeFilterKey(filters)) : null,
          limit: limit || total || pageRows.length,
          sort,
        },
      };
      if (cacheKey) ftsPageCache.set(cacheKey, localAssetRevision, dataVersion, result);
      return result;
    },
    /**
     * Incremental reconciliation primitive: for a set of affected asset ids and
     * the *current gallery request*, return exactly the view rows those ids map
     * to under the request's filter/sort/collapse semantics, plus the asset→row
     * mapping. Rows missing from the response no longer match the request, so
     * the client can decide insert/update/remove per row with server semantics
     * instead of re-listing the whole query. Bounded by the affected id count,
     * never by the library size.
     */
    rows(filters, assetIds, membershipOnly = false) {
      const projectId = sanitizeProjectId(filters.projectId || DEFAULT_PROJECT_ID);
      const cleanIds = [...new Set((Array.isArray(assetIds) ? assetIds : []).map((id) => sanitizeId(id, "asset")))];
      // Stack ids alone can identify a replaced cover.
      const requestedStackIds = Array.isArray(filters.requestedStackIds)
        ? [...new Set(filters.requestedStackIds.map((stackId) => sanitizeId(stackId, "stack")))]
        : [];
      if (!cleanIds.length && !requestedStackIds.length) {
        return { rows: [], rowByAssetId: {}, afterCursorRowIds: [], total: null, stack: null };
      }
      const sort = normalizeAssetSort(filters.sort);
      const searchQuery = normalizeAssetSearchQuery(filters.query);

      if (filters.stackId) {
        const cleanStackId = sanitizeId(filters.stackId, "stack");
        const stack = membershipOnly
          ? database.prepare("SELECT 1 FROM asset_stacks WHERE project_id = ? AND id = ?").get(projectId, cleanStackId)
          : stackSummary(database, projectId, cleanStackId);
        if (!stack) return { rows: [], rowByAssetId: {}, afterCursorRowIds: [], total: 0, stack: null };
        const conditions = [
          "a.project_id = @projectId",
          "a.archived = 0",
          "a.deleted_at IS NULL",
          "sm.stack_id = @stackId",
          "a.id IN (SELECT CAST(value AS TEXT) FROM json_each(@reconcileAssetIds))",
        ];
        const params = { projectId, stackId: cleanStackId, reconcileAssetIds: JSON.stringify(cleanIds) };
        appendFilterConditions(conditions, params, filters);
        appendSearchConditions(conditions, params, searchQuery, { alias: "a", prefix: "stack", database });
        const requestedSort = normalizeStackSort(filters.sort);
        const boundaryCursor = filters.boundaryCursor
          ? parseStackCursor(filters.boundaryCursor, cleanStackId, requestedSort, filters)
          : null;
        const orderBy = requestedSort === "name"
          ? "a.sort_name ASC, a.id ASC"
          : requestedSort === "oldest"
            ? "a.created_at ASC, a.id ASC"
            : requestedSort === "newest"
              ? "a.created_at DESC, a.id DESC"
              : "sm.position ASC, a.id ASC";
        const columns = membershipOnly ? "a.id, a.created_at, a.sort_name" : (filters.cardRows ? pageAssetColumns(filters) : "a.*");
        const rows = database.prepare(`
          SELECT sm.position AS stack_position, ${columns}
          FROM asset_stack_members sm
          JOIN assets a ON a.project_id = sm.project_id AND a.id = sm.asset_id
          WHERE ${conditions.join(" AND ")}
          ORDER BY ${orderBy}
        `).all(params);
        if (membershipOnly) {
          return { rows: rows.filter((row) => !isStackRowAfterCursor(row, boundaryCursor, requestedSort)) };
        }
        const assets = attachAssetTags(database, projectId, rows.map((row) => {
          const asset = pageRowToAsset(database, row, filters);
          asset.stack_position = Number(row.stack_position);
          // The real assets.sort_name column, not a rowToAsset fallback: the
          // stack page orders by `a.sort_name`, so the client-side comparator
          // must weigh the same value (theme alone would disagree with SQL).
          asset.node_sort = {
            createdAt: String(row.created_at || ""),
            sortName: String(row.sort_name ?? ""),
            searchScore: null,
          };
          return asset;
        }));
        // Identity mapping is unconditional: an affected id whose row is absent
        // no longer matches the request, which is exactly what the client needs
        // to decide a card removal.
        const rowByAssetId = {};
        for (const assetId of cleanIds) rowByAssetId[assetId] = assetId;
        const afterCursorRowIds = boundaryCursor
          ? assets.filter((asset) => isStackRowAfterCursor(asset, boundaryCursor, requestedSort)).map((asset) => asset.id)
          : [];
        return { rows: assets, rowByAssetId, afterCursorRowIds, total: undefined, stack };
      }

      const useCollapse = Boolean(filters.collapseStacks) && !filters.archived && !filters.trash
        && database.prepare("SELECT 1 FROM asset_stacks WHERE project_id = ? LIMIT 1").get(projectId);
      if (useCollapse) {
        const reconcileFilters = { ...filters, assetIds: cleanIds, includeTotal: false };
        const page = listCollapsedAssetPage(database, {
          filters: reconcileFilters,
          projectId,
          limit: 0,
          sort,
          searchQuery,
          cursor: null,
        });
        if (membershipOnly) return { rows: page.assets, collapsed: true };
        const { matchedCte, params: matchedParams } = buildCollapsedMatchedCte({
          filters: reconcileFilters,
          projectId,
          searchQuery,
          database,
        });
        const rowByAssetId = {};
        // A stack-only request has no asset-to-node mapping.
        if (cleanIds.length) {
          const results = database.prepare(`
            WITH ${matchedCte},
            requested(asset_id) AS (SELECT CAST(value AS TEXT) FROM json_each(@reconcileAssetIds)),
            member_nodes AS (
              SELECT sm.asset_id, matched.node_asset_id
              FROM requested r
              CROSS JOIN asset_stack_members sm ON sm.project_id = @projectId AND sm.asset_id = r.asset_id
              LEFT JOIN matched ON matched.stack_id = sm.stack_id
            )
            SELECT r.asset_id AS asset_id, COALESCE(n.node_asset_id, r.asset_id) AS node_asset_id
            FROM requested r
            LEFT JOIN member_nodes n ON n.asset_id = r.asset_id
          `).all(matchedParams);
          for (const row of results) rowByAssetId[row.asset_id] = row.node_asset_id;
        }
        const boundaryCursor = filters.boundaryCursor ? parseCursor(filters.boundaryCursor, sort, searchQuery, assetTimeFilterKey(filters)) : null;
        const afterCursorRowIds = boundaryCursor
          ? page.assets.filter((asset) => isGalleryRowAfterCursor(asset, boundaryCursor, sort, searchQuery)).map((asset) => asset.id)
          : [];
        return { rows: page.assets, rowByAssetId, afterCursorRowIds, total: undefined, stack: null };
      }

      if (!cleanIds.length) {
        return { rows: [], rowByAssetId: {}, afterCursorRowIds: [], total: undefined, stack: null };
      }
      const page = this.listAssetPage({ ...filters, assetIds: cleanIds, limit: 0, everyRow: membershipOnly, includeTotal: false });
      if (membershipOnly) return { rows: page.assets };
      // Unconditional identity mapping (see the stack branch above): absence of
      // the row is the signal that the asset no longer matches the request.
      const rowByAssetId = {};
      for (const assetId of cleanIds) rowByAssetId[assetId] = assetId;
      const boundaryCursor = filters.boundaryCursor ? parseCursor(filters.boundaryCursor, sort, searchQuery, assetTimeFilterKey(filters)) : null;
      const afterCursorRowIds = boundaryCursor
        ? page.assets.filter((asset) => isGalleryRowAfterCursor(asset, boundaryCursor, sort, searchQuery)).map((asset) => asset.id)
        : [];
      return { rows: page.assets, rowByAssetId, afterCursorRowIds, total: undefined, stack: null };
    },
  };
}
