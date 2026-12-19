import { createRequire } from "node:module";
import { Worker } from "node:worker_threads";
import { assetOrganizedSql } from "../asset-organized.mjs";
import { LEARNING_LIBRARIES_SQL } from "./learning-libraries.mjs";

// The JSON terms read overflow pages. Even a small window can stall on cold
// storage. Run the whole read transaction on a separate, read-only WAL reader.
// As in schema-upgrade-verify, resolve the native module on the host for asar.
const betterSqliteEntry = createRequire(import.meta.url).resolve("better-sqlite3");
const WORKER_SOURCE = String.raw`
const { parentPort, workerData } = require("node:worker_threads");
const { databasePath, projectId, queries } = workerData;
const Database = require(workerData.betterSqliteEntry);
const db = new Database(databasePath, { readonly: true, fileMustExist: true });
let result;
try {
  result = db.transaction(() => ({
    stats: db.prepare(queries.totals).get(projectId),
    groupRows: db.prepare(queries.groups).all(projectId),
    sourceRows: db.prepare(queries.sources).all(projectId),
    libraries: db.prepare(queries.libraries).all(projectId),
  }))();
} finally {
  db.close();
}
parentPort.postMessage(result);
`;

// Count original bytes only, excluding hard links. The id range retains the
// old keyset scan's lower bound and keeps the read within this project.
export const NAVIGATION_TOTALS_SQL = `
  SELECT
    SUM(CASE WHEN a.archived = 0 AND a.deleted_at IS NULL THEN 1 ELSE 0 END) AS total,
    SUM(CASE WHEN a.archived = 0 AND a.deleted_at IS NULL AND (a.rating > 0 OR a.favorite = 1) THEN 1 ELSE 0 END) AS favorites,
    SUM(CASE WHEN a.archived = 0 AND a.deleted_at IS NULL
      AND NOT ${assetOrganizedSql("a")} THEN 1 ELSE 0 END) AS unorganized,
    SUM(CASE WHEN a.deleted_at IS NOT NULL THEN 1 ELSE 0 END) AS trash,
    SUM(CASE WHEN a.deleted_at IS NOT NULL
      AND COALESCE(json_extract(a.source_json, '$.storage_mode'), '') != 'hard-link'
      AND CAST(json_extract(a.business_fields_json, '$.file_bytes') AS REAL) > 0
      THEN CAST(json_extract(a.business_fields_json, '$.file_bytes') AS REAL)
      ELSE 0 END) AS trash_reclaimable_bytes
  FROM assets a
  WHERE a.project_id = ? AND a.id > ''
`;

const GROUPS_SQL = `
  SELECT g.name, COUNT(live.id) AS count, g.color, COALESCE(g.position, 0) AS position
  FROM groups g
  LEFT JOIN assets a
    ON a.project_id = g.project_id
    AND a.group_name = g.name
    AND a.archived = 0
  LEFT JOIN assets live INDEXED BY assets_project_status_idx
    ON live.project_id = a.project_id AND live.id = a.id AND live.deleted_at IS NULL
  WHERE g.project_id = ?
  GROUP BY g.name, g.color, g.position
  ORDER BY position ASC, g.name COLLATE NOCASE
`;

const SOURCES_SQL = `
  SELECT a.source_group AS name, COUNT(*) AS count
  FROM assets a
  WHERE a.project_id = ? AND a.archived = 0 AND a.deleted_at IS NULL
  GROUP BY name
  HAVING name != ''
  ORDER BY count DESC, name COLLATE NOCASE
`;

export function readGroupCounts(database, projectId) {
  return groupCounts(database.prepare(GROUPS_SQL).all(projectId), database.prepare(SOURCES_SQL).all(projectId));
}

function groupCounts(groupRows, sourceRows) {
  const groups = groupRows.map((row) => ({
    name: row.name,
    count: Number(row.count || 0),
    color: String(row.color || ""),
    position: Number(row.position || 0),
  }));
  const sourceTypes = sourceRows.map((row) => [row.name, Number(row.count || 0)]);
  return { groups, sourceTypes };
}

function navigationResult({ stats, groupRows, sourceRows, libraries }) {
  const { groups, sourceTypes } = groupCounts(groupRows, sourceRows);
  const learningLibraries = libraries.map(
    (library) => ({ id: library.id, name: library.name, count: library.count }),
  );
  return {
    total: Number(stats.total || 0),
    favorites: Number(stats.favorites || 0),
    unorganized: Number(stats.unorganized || 0),
    trash: Number(stats.trash || 0),
    trashReclaimableBytes: Number(stats.trash_reclaimable_bytes || 0),
    sourceTypes,
    groups,
    // Task 459: sidebar 学习库 rows. The JSON store never sends this key;
    // its clients treat it as absent and render an empty section.
    learningLibraries,
  };
}

const NAVIGATION_QUERIES = Object.freeze({
  totals: NAVIGATION_TOTALS_SQL, groups: GROUPS_SQL, sources: SOURCES_SQL, libraries: LEARNING_LIBRARIES_SQL,
});

/**
 * The same four reads as the scan worker, run on a connection the caller
 * owns. Only the resident read worker calls this (its connection is already
 * off the service thread); the writer must never run it inline.
 */
export function readNavigationSnapshot(database, projectId) {
  const read = () => ({
    stats: database.prepare(NAVIGATION_QUERIES.totals).get(projectId),
    groupRows: database.prepare(NAVIGATION_QUERIES.groups).all(projectId),
    sourceRows: database.prepare(NAVIGATION_QUERIES.sources).all(projectId),
    libraries: database.prepare(NAVIGATION_QUERIES.libraries).all(projectId),
  });
  // Inside the worker's per-request read transaction already: one snapshot.
  return navigationResult(database.inTransaction ? read() : database.transaction(read)());
}

export function startNavigationScan(databasePath, projectId) {
  const worker = new Worker(WORKER_SOURCE, {
    eval: true,
    execArgv: [],
    workerData: {
      databasePath, projectId, betterSqliteEntry,
      queries: NAVIGATION_QUERIES,
    },
  });
  const result = new Promise((resolve, reject) => {
    const earlyExit = (code) => reject(new Error(`Navigation worker exited before answering (code ${code})`));
    worker.once("exit", earlyExit);
    worker.once("error", reject);
    worker.once("message", (message) => {
      worker.off("exit", earlyExit);
      resolve(message);
    });
  });
  return { worker, result: result.then(navigationResult) };
}
