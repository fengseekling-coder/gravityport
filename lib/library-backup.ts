// @ts-ignore - better-sqlite3 is consumed as an untyped runtime dependency in this repository.
import Database from "better-sqlite3";
import { createHash } from "node:crypto";
import { constants, createReadStream } from "node:fs";
import type { Stats } from "node:fs";
import {
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  rmdir,
  writeFile,
} from "node:fs/promises";
import { isDeepStrictEqual } from "node:util";
import { dirname, isAbsolute, join, posix, resolve, sep, win32 } from "node:path";
import { LIBRARY_DATABASE_FILE, SQLITE_MIGRATION_MARKER_FILE } from "./library-location.mjs";
// @ts-ignore - gradual TypeScript migration: runtime implementation is still .mjs.
import { containsOrEquals, MANAGED_ASSET_PATH_COLUMNS, managedLibraryRelativePath } from "./library-relocation.mjs";
import { assertExistingSqliteLibrary } from "./library-migration.js";

const BACKUP_FORMAT = "mosa-library-backup-v1";
const MANIFEST_NAME = "backup-manifest.json";
const REFERENCES_ROOT = "reference-attachments";
const REFERENCE_ID = /^ref-[a-f0-9]{24}$/;
const SHA256 = /^[a-f0-9]{64}$/;
const SQLITE_SHARED_MEMORY_FILE = `${LIBRARY_DATABASE_FILE}-shm`;
const SQLITE_SIDECARS = ["-wal", "-shm", "-journal"].map((suffix) => LIBRARY_DATABASE_FILE + suffix);
const SQLITE_FILES = new Set([LIBRARY_DATABASE_FILE, ...SQLITE_SIDECARS]);
const ASSET_PATH_COLUMNS: readonly string[] = MANAGED_ASSET_PATH_COLUMNS;

type BackupFile = { path: string; size: number; sha256: string };
type ReferenceSource = { table: string; rowId: string; column: string };
type AttachmentRequirement = { projectId: string; id: string; url: string; hash: string; sources: ReferenceSource[] };
type BackupWarning =
  | { reason: "malformed-references"; projectId: string; detail: string } & ReferenceSource
  | { reason: "legacy-missing-reference-attachment" } & AttachmentRequirement
  | { reason: "case-insensitive-path-conflict"; paths: string[] };
type BackupDiagnostics = { warnings: BackupWarning[]; missingAtSource: AttachmentRequirement[] };
type BackupManifest = { format: string; createdAt: string; files: BackupFile[]; missingAtSource?: AttachmentRequirement[] };
type BackupReport = BackupDiagnostics & {
  ok: boolean; backupDir: string; files: number; bytes: number;
  failures: Array<Record<string, unknown>>; library?: Record<string, unknown>;
};
type BackupResult = BackupDiagnostics & { files: number; bytes: number; verification: Record<string, unknown> };
type SnapshotAsset = Record<string, string | null> & { project_id: string; id: string; original_path: string; content_sha256: string };
type AttachmentEntry = Record<string, unknown> & { id: string; file_name: string; content_sha256: string };
type AttachmentPlan = { projectId: string; selected: Map<AttachmentEntry, Stats> };
type CopiedDirectories = Map<string, Stats>;

export async function createLibraryBackup(options: {
  libraryDir: string;
  destinationDir: string;
  projectRoot?: string;
  managerDir?: string;
}): Promise<BackupResult & { backupDir: string }> {
  const libraryDir = resolveRequired(options.libraryDir, "libraryDir");
  const destinationDir = resolveRequired(options.destinationDir, "destinationDir");
  await assertSeparateRoots(libraryDir, destinationDir);
  await assertExistingSqliteLibrary(libraryDir);
  const sourceRoot = await realpath(libraryDir);
  const attachmentState = await readReferenceStoreState(sourceRoot);
  const sourceDatabase = openSnapshot(sourceRoot);
  try {
    // Keep the same SQLite read view for attachment enumeration and backup.
    sourceDatabase.exec("BEGIN");
    assertMigrationCompleted(sourceDatabase);
    const rows = snapshotAssets(sourceDatabase);
    const { requirements } = snapshotAttachmentRequirements(sourceDatabase, snapshotTables(sourceDatabase));
    const { plans, missingAtSource } = await planSnapshotAttachments(sourceRoot, requirements, attachmentState);
    await assertReferenceStoreUnchanged(sourceRoot, attachmentState);

    const staged = await stageLibrary(destinationDir, async (stagingDir) => {
      const copiedDirectories = new Map([[stagingDir, await lstat(stagingDir)]]);
      await sourceDatabase.backup(join(stagingDir, LIBRARY_DATABASE_FILE));
      sourceDatabase.exec("ROLLBACK");

      const paths = new Map<string, string>();
      for (const row of rows) {
        for (const column of ASSET_PATH_COLUMNS) {
          const value = row[column];
          if (!value || paths.has(value)) continue;
          const relativePath = await managedLibraryRelativePath(libraryDir, value);
          if (relativePath) paths.set(value, manifestPath(relativePath));
          else if (column === "original_path") throw new Error("Backup snapshot failed GravityPort library verification.");
        }
      }
      const media = new Set(paths.values());
      const attachmentPaths = plans.flatMap(({ projectId, selected }) => [
        referenceIndexPath(projectId), ...[...selected.keys()].map(({ file_name }) => referenceFilePath(projectId, file_name)),
      ]);
      const backupPaths = [LIBRARY_DATABASE_FILE, SQLITE_MIGRATION_MARKER_FILE, ...media, ...attachmentPaths];
      assertPortableBackupPaths(backupPaths);

      for (const path of media) await copyBackupFile(sourceRoot, stagingDir, path, copiedDirectories, { librarySource: true });
      await assertReferenceStoreUnchanged(sourceRoot, attachmentState);
      await copySnapshotAttachments(sourceRoot, stagingDir, plans, copiedDirectories);
      await assertReferenceStoreUnchanged(sourceRoot, attachmentState);

      rewriteSnapshotPaths(stagingDir, destinationDir, paths);
      await writeFile(join(stagingDir, SQLITE_MIGRATION_MARKER_FILE), "completed\n", { flag: "wx" });
      const files = await describeBackupFiles(stagingDir, backupPaths);
      const verification = await auditSnapshot(stagingDir, files, missingAtSource, destinationDir);
      if (verification.failures.some(({ column, reason }) => column === "original_path" || reason === "content-hash-mismatch")) {
        throw new Error("Backup snapshot failed GravityPort library verification.");
      }
      if (verification.failures.length) throw new Error(`Backup snapshot failed backup verification: ${JSON.stringify(verification.failures)}`);

      const manifest: BackupManifest = { format: BACKUP_FORMAT, createdAt: new Date().toISOString(), files: [...files.values()], missingAtSource };
      await writeFile(join(stagingDir, MANIFEST_NAME), `${JSON.stringify(manifest, null, 2)}\n`, { flag: "wx" });
      return { files: manifest.files.length, bytes: totalBytes(manifest.files), verification: verification.library, warnings: verification.warnings, missingAtSource };
    });
    return { backupDir: destinationDir, ...staged };
  } finally {
    sourceDatabase.close();
  }
}

export async function verifyLibraryBackup(options: {
  backupDir: string;
  projectRoot?: string;
  managerDir?: string;
}): Promise<BackupReport> {
  const { report } = await inspectLibraryBackup(resolveRequired(options.backupDir, "backupDir"));
  return report;
}

async function inspectLibraryBackup(backupDir: string) {
  const report: BackupReport = { ok: false, backupDir, files: 0, bytes: 0, failures: [], warnings: [], missingAtSource: [] };
  const files = new Map<string, BackupFile>();
  let root: string;
  let manifest: BackupManifest;
  try {
    root = await realpath(backupDir);
    await regularFileInfo(root, MANIFEST_NAME);
    manifest = JSON.parse(await readFile(join(root, MANIFEST_NAME), "utf8"));
  } catch (error) {
    report.failures.push({ reason: "manifest-unreadable", detail: errorMessage(error) });
    return { report, files };
  }
  if (manifest?.format !== BACKUP_FORMAT || !Array.isArray(manifest.files)) {
    report.failures.push({ reason: "manifest-format" });
    return { report, files };
  }

  for (const entry of manifest.files) {
    try {
      const path = manifestPath(entry?.path);
      if (!Number.isSafeInteger(entry.size) || entry.size < 0 || !SHA256.test(entry.sha256)) {
        throw new Error("Invalid backup file size or digest.");
      }
      if (files.has(path)) throw new Error("Duplicate backup manifest path.");
      files.set(path, entry);
    } catch (error) {
      report.failures.push({ reason: "manifest-entry", path: entry?.path, detail: errorMessage(error) });
    }
  }
  report.files = files.size;
  report.bytes = totalBytes(files.values());
  if (report.failures.length) return { report, files };

  for (const paths of caseInsensitiveConflicts(files.keys())) {
    report.warnings.push({ reason: "case-insensitive-path-conflict", paths });
  }
  report.failures = await verifyManifestFiles(root, files);
  if (report.failures.length) return { report, files };
  try {
    const audit = await auditSnapshot(root, files, manifest.missingAtSource);
    report.library = audit.library;
    report.missingAtSource = audit.missingAtSource;
    report.warnings.push(...audit.warnings);
    report.failures = audit.failures;
    report.ok = !report.failures.length;
    return { report, files, root, paths: audit.paths, declaredMissing: manifest.missingAtSource };
  } catch (error) {
    report.failures.push({ reason: "library-verification", detail: errorMessage(error) });
    return { report, files };
  }
}

async function verifyManifestFiles(root: string, files: Map<string, BackupFile>, include = (_path: string) => true) {
  const failures: BackupReport["failures"] = [];
  for (const [path, entry] of files) {
    if (!include(path)) continue;
    try {
      const info = await regularFileInfo(root, path);
      if (info.size !== entry.size) throw new Error(`size ${info.size} != ${entry.size}`);
      if (await sha256File(join(root, path)) !== entry.sha256) throw new Error("sha256 mismatch");
    } catch (error) {
      failures.push({ path: entry.path, reason: "file-integrity", detail: errorMessage(error) });
    }
  }
  return failures;
}

function openSnapshot(root: string) {
  return new Database(join(root, LIBRARY_DATABASE_FILE), { readonly: true, fileMustExist: true });
}

function assertMigrationCompleted(database: Database): void {
  const state = database.prepare("SELECT value FROM library_meta WHERE key = 'migration_state'").get()?.value;
  if (state !== "completed") {
    throw new Error(`Source library migration is not complete (migration_state: ${String(state)}). Run \`gravityport migrate\` on this library before backing it up.`);
  }
}

function snapshotAssets(database: Database): SnapshotAsset[] {
  return database.prepare(`
    SELECT project_id, id, content_sha256, ${ASSET_PATH_COLUMNS.join(", ")}
    FROM assets ORDER BY project_id, id
  `).all();
}

function snapshotTables(database: Database): Set<string> {
  return new Set(database.prepare("SELECT name FROM sqlite_schema WHERE type = 'table'").pluck().all());
}

function readSnapshot(root: string) {
  const database = openSnapshot(root);
  try {
    const integrity = database.pragma("integrity_check", { simple: true });
    if (integrity !== "ok") throw new Error(`Snapshot failed SQLite integrity check: ${integrity}`);
    if (database.pragma("foreign_key_check").length) throw new Error("Snapshot failed SQLite foreign key check.");
    assertMigrationCompleted(database);
    const tables = snapshotTables(database);
    return {
      rows: snapshotAssets(database),
      ...snapshotAttachmentRequirements(database, tables),
      migration: Object.fromEntries(database.prepare("SELECT key, value FROM library_meta").raw().all()),
      migrationIssues: tables.has("migration_issues")
        ? database.prepare("SELECT kind, path, detail FROM migration_issues ORDER BY created_at, path").all()
        : [],
    };
  } finally {
    database.close();
  }
}

async function auditSnapshot(root: string, files: Map<string, BackupFile>, declaredMissing: unknown, expectedRecordedRoot?: string) {
  if (!files.has(LIBRARY_DATABASE_FILE)) throw new Error("Backup manifest does not contain the SQLite snapshot.");
  for (const path of SQLITE_SIDECARS) {
    const info = await regularFileInfo(root, path).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    // A read-only verification of an older WAL-mode backup can leave an
    // empty WAL and its transient index even though mosa.db is self-contained.
    if (info?.size && !files.has(path) && path !== SQLITE_SHARED_MEMORY_FILE) {
      throw new Error(`Unlisted SQLite sidecar: ${path}`);
    }
  }
  const snapshot = readSnapshot(root);
  const paths = new Map<string, string>();
  const failures: BackupReport["failures"] = [];
  let recordedRoot = expectedRecordedRoot;
  for (const row of snapshot.rows) {
    const located = locateRecordedPath(row.original_path, files, recordedRoot);
    if (!located) {
      failures.push({ projectId: row.project_id, assetId: row.id, reason: "original-outside-backup", column: "original_path" });
      continue;
    }
    recordedRoot = located.root;
    paths.set(row.original_path, located.path);
    if (files.get(located.path)?.sha256 !== row.content_sha256) {
      failures.push({ projectId: row.project_id, assetId: row.id, reason: "content-hash-mismatch" });
    }
  }
  if (recordedRoot !== undefined) {
    for (const row of snapshot.rows) {
      for (const column of ASSET_PATH_COLUMNS.slice(1)) {
        const value = row[column];
        if (!value) continue;
        const path = pathUnderRecordedRoot(value, recordedRoot);
        if (path === null) continue; // Legacy derivatives can point outside the library.
        if (files.has(path)) paths.set(value, path);
        else failures.push({ projectId: row.project_id, assetId: row.id, reason: "managed-file-missing", column });
      }
    }
  }
  const missing = await verifySnapshotAttachments(root, snapshot.requirements, files);
  if (declaredMissing === undefined) {
    for (const requirement of missing) {
      snapshot.warnings.push({ reason: "legacy-missing-reference-attachment", ...requirement });
    }
  } else if (!isDeepStrictEqual(declaredMissing, missing)) {
    throw new Error("Backup manifest missingAtSource does not match the missing snapshot reference attachments.");
  }
  const missingAtSource = declaredMissing === undefined ? [] : missing;
  const library = {
    ok: failures.length === 0, integrity: "ok", migrationState: "completed", assets: snapshot.rows.length, failures,
    migration: snapshot.migration, migrationIssues: snapshot.migrationIssues,
  };
  return { paths, failures, library, missingAtSource, warnings: snapshot.warnings };
}

// V1 snapshots spell paths under their original backup directory. Once one
// original identifies that directory, every managed path must use it.
function locateRecordedPath(value: string | null, files: Map<string, BackupFile>, recordedRoot?: string) {
  if (!value) return null;
  if (recordedRoot !== undefined) {
    const path = pathUnderRecordedRoot(value, recordedRoot);
    return path !== null && files.has(path) ? { root: recordedRoot, path } : null;
  }

  const style = posix.isAbsolute(value) ? posix : win32;
  if (!style.isAbsolute(value)) return null;
  const absolute = style.normalize(value);
  const driveRoot = style.parse(absolute).root;
  const segments = absolute.slice(driveRoot.length).split(style.sep);
  for (let index = 1; index < segments.length; index += 1) {
    const path = segments.slice(index).join("/");
    if (files.has(path)) return { root: driveRoot + segments.slice(0, index).join(style.sep), path };
  }
  return files.has(segments.join("/")) ? { root: driveRoot, path: segments.join("/") } : null;
}

function pathUnderRecordedRoot(value: string, recordedRoot: string): string | null {
  const style = posix.isAbsolute(recordedRoot) ? posix : win32;
  if (!style.isAbsolute(value)) return null;
  const absolute = style.normalize(value);
  const prefix = recordedRoot.endsWith(style.sep) ? recordedRoot : recordedRoot + style.sep;
  if (absolute === recordedRoot) return "";
  if (!absolute.startsWith(prefix)) return null;
  return absolute.slice(prefix.length).split(style.sep).join("/");
}

export async function restoreLibraryBackup(options: {
  backupDir: string;
  destinationDir: string;
  projectRoot?: string;
  managerDir?: string;
}): Promise<BackupResult & { libraryDir: string }> {
  const backupDir = resolveRequired(options.backupDir, "backupDir");
  const destinationDir = resolveRequired(options.destinationDir, "destinationDir");
  await assertSeparateRoots(backupDir, destinationDir);
  const { report, files, root, paths, declaredMissing } = await inspectLibraryBackup(backupDir);
  if (!report.ok || !root || !paths) throw new Error(`Backup verification failed: ${JSON.stringify(report.failures)}`);

  const verification = await stageLibrary(destinationDir, async (stagingDir) => {
    const copiedDirectories = new Map([[stagingDir, await lstat(stagingDir)]]);
    for (const path of files.keys()) await copyBackupFile(root, stagingDir, path, copiedDirectories);
    await assertRestoredFileIntegrity(stagingDir, files, (path) => SQLITE_FILES.has(path));
    rewriteSnapshotPaths(stagingDir, destinationDir, paths);
    await assertRestoredFileIntegrity(stagingDir, files, (path) => !SQLITE_FILES.has(path));
    const verified = await auditSnapshot(stagingDir, files, declaredMissing, destinationDir);
    if (verified.failures.length) throw new Error("Restored library failed GravityPort verification.");
    return verified.library;
  });
  return {
    libraryDir: destinationDir, files: report.files, bytes: report.bytes, verification,
    missingAtSource: report.missingAtSource, warnings: report.warnings,
  };
}

async function assertRestoredFileIntegrity(root: string, files: Map<string, BackupFile>, include: (path: string) => boolean) {
  const failures = await verifyManifestFiles(root, files, include);
  if (failures.length) throw new Error(`Restored files failed integrity verification: ${JSON.stringify(failures)}`);
}

function rewriteSnapshotPaths(root: string, finalRoot: string, paths: Map<string, string>): void {
  const database = new Database(join(root, LIBRARY_DATABASE_FILE), { fileMustExist: true });
  try {
    // A standalone snapshot must carry all database changes in mosa.db.
    if (database.pragma("journal_mode = DELETE", { simple: true }) !== "delete") {
      throw new Error("Could not make the SQLite snapshot self-contained.");
    }
    const columns = ASSET_PATH_COLUMNS;
    const rows: SnapshotAsset[] = database.prepare(`SELECT project_id, id, ${columns.join(", ")} FROM assets`).all();
    const update = database.prepare(`UPDATE assets SET ${columns.map((column) => `${column} = @${column}`).join(", ")}
      WHERE project_id = @project_id AND id = @id`);
    database.transaction(() => {
      for (const row of rows) {
        const next = { ...row };
        for (const column of columns) {
          const value = row[column];
          if (!value) continue;
          const path = paths.get(value);
          if (path) next[column] = join(finalRoot, path);
        }
        if (columns.some((column) => next[column] !== row[column])) update.run(next);
      }
    })();
  } finally {
    database.close();
  }
}

function snapshotAttachmentRequirements(database: Database, tables: Set<string>) {
  const queries = ["metadata_json", "business_fields_json", "source_json"]
    .map((column) => ({ table: "assets", column, id: "id" }));
  for (const table of ["generation_events", "recipe_snapshots"]) {
    if (tables.has(table)) queries.push({
      table, column: "references_json", id: table === "recipe_snapshots" ? "asset_id || '/' || snapshot_id" : "id",
    });
  }

  const requirements = new Map<string, Map<string, AttachmentRequirement>>();
  const warnings: BackupWarning[] = [];
  for (const { table, column, id } of queries) {
    const rows = database.prepare(`
      SELECT project_id, ${id} AS rowId, ${column} AS json FROM ${table} ORDER BY project_id, rowId
    `);
    for (const { project_id: projectId, rowId, json } of rows.iterate()) {
      const source = { table, rowId, column };
      try {
        const references = parseAttachmentReferences(json, table === "assets");
        for (const reference of references) {
          const byIdentity = requirements.get(projectId) ?? new Map<string, AttachmentRequirement>();
          const key = JSON.stringify([reference.id, reference.url, reference.hash]);
          const required: AttachmentRequirement = byIdentity.get(key) ?? { projectId, ...reference, sources: [] };
          required.sources.push(source);
          byIdentity.set(key, required);
          requirements.set(projectId, byIdentity);
        }
      } catch (error) {
        warnings.push({ reason: "malformed-references", projectId, ...source, detail: errorMessage(error) });
      }
    }
  }
  return { requirements, warnings };
}

function parseAttachmentReferences(json: string, embedded: boolean) {
  let value;
  try {
    value = JSON.parse(json);
  } catch {
    throw new Error("Invalid JSON.");
  }
  if (embedded) {
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Expected a JSON object.");
    value = value.references;
    if (value === undefined) return [];
  }
  if (!Array.isArray(value)) throw new Error("Expected an array of references.");
  const references: Array<Pick<AttachmentRequirement, "id" | "url" | "hash">> = [];
  for (const ref of value) {
    const item = typeof ref === "string" ? { reference_id: ref } : ref;
    if (!item || typeof item !== "object" || Array.isArray(item)
      || [item.reference_id, item.asset_id, item.attachment_url, item.sha256].some((field) => field != null && typeof field !== "string")) {
      throw new Error("Expected a reference ID or an object with string reference fields.");
    }
    const id = item.reference_id || item.asset_id || "";
    const url = item.attachment_url || "";
    // Ordinary asset references and external URLs do not require local bytes.
    if (REFERENCE_ID.test(id) || /^\/library\/[^/]+\/references\//.test(url)) {
      references.push({ id, url, hash: item.sha256 || "" });
    }
  }
  return references;
}

function referenceIndexPath(projectId: string): string {
  return `${REFERENCES_ROOT}/${pathSegment(projectId)}/index.json`;
}

function referenceFilePath(projectId: string, fileName: string): string {
  if (typeof fileName !== "string" || !fileName || fileName.includes("/") || fileName.includes("\\")) {
    throw new Error("Unsafe reference attachment filename.");
  }
  return `${REFERENCES_ROOT}/${pathSegment(projectId)}/files/${manifestPath(fileName)}`;
}

async function optionalSourceFileInfo(root: string, path: string): Promise<Stats | null> {
  try {
    return await regularFileInfo(root, path, true);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

async function readReferenceIndexFile(root: string, projectId: string, allowMissing: boolean) {
  const path = referenceIndexPath(projectId);
  try {
    const info = allowMissing ? await optionalSourceFileInfo(root, path) : await regularFileInfo(root, path);
    return info ? { info, bytes: await readFile(join(root, path)) } : null;
  } catch (error) {
    throw new Error(`Reference attachment index is unreadable for ${projectId}: ${errorMessage(error)}`);
  }
}

function parseReferenceIndex(projectId: string, bytes?: Buffer): AttachmentEntry[] {
  if (!bytes) return [];
  let items: unknown;
  try {
    items = JSON.parse(bytes.toString("utf8"));
  } catch (error) {
    throw new Error(`Reference attachment index is unreadable for ${projectId}: ${errorMessage(error)}`);
  }
  if (!Array.isArray(items)) throw new Error(`Reference attachment index is invalid for ${projectId}.`);
  return items as AttachmentEntry[];
}

function indexAttachments(projectId: string, items: AttachmentEntry[]) {
  const byId = new Map<string, AttachmentEntry>();
  const byUrl = new Map<string, AttachmentEntry>();
  for (const item of items) {
    referenceFilePath(projectId, item?.file_name);
    if (typeof item.id !== "string") throw new Error(`Invalid reference attachment index for ${projectId}.`);
    const url = `/library/${encodeURIComponent(projectId)}/references/${encodeURIComponent(item.file_name)}`;
    if (byId.has(item.id) || byUrl.has(url)) throw new Error(`Duplicate reference attachment index entry for ${projectId}.`);
    byId.set(item.id, item);
    byUrl.set(url, item);
  }
  return { byId, byUrl };
}

function findAttachment(index: ReturnType<typeof indexAttachments>, requirement: AttachmentRequirement) {
  const { id, url, projectId } = requirement;
  const item = id ? index.byId.get(id) : index.byUrl.get(url);
  if (item && url && index.byUrl.get(url) !== item) {
    throw new Error(`Snapshot reference attachment ID and URL disagree: ${projectId}/${id}`);
  }
  return item;
}

function assertReferenceDigest(item: AttachmentEntry, { hash, projectId }: AttachmentRequirement) {
  if (!SHA256.test(item.content_sha256) || (hash && item.content_sha256 !== hash)) {
    throw new Error(`Snapshot reference attachment digest mismatch: ${projectId}/${item.id}`);
  }
}

async function planSnapshotAttachments(
  root: string, requirements: ReturnType<typeof snapshotAttachmentRequirements>["requirements"],
  state: Awaited<ReturnType<typeof readReferenceStoreState>>,
) {
  const plans: AttachmentPlan[] = [];
  const missingAtSource: AttachmentRequirement[] = [];
  for (const [projectId, required] of requirements) {
    const project = state.projects.get(projectId);
    if (!project && await optionalSourceFileInfo(root, referenceIndexPath(projectId))) {
      throw new Error(`Reference attachment index changed during backup: ${projectId}`);
    }
    const index = indexAttachments(projectId, parseReferenceIndex(projectId, project?.index?.bytes));
    const selected = new Map<AttachmentEntry, Stats>();
    const baseline = new Map<AttachmentEntry, Stats | null>();
    for (const requirement of required.values()) {
      const item = findAttachment(index, requirement);
      if (!item) {
        missingAtSource.push(requirement);
        continue;
      }
      if (!baseline.has(item)) {
        const path = referenceFilePath(projectId, item.file_name);
        baseline.set(item, await optionalSourceFileInfo(root, path));
      }
      const info = baseline.get(item);
      if (!info) {
        missingAtSource.push(requirement);
        continue;
      }
      assertReferenceDigest(item, requirement);
      selected.set(item, info);
    }
    if (selected.size) plans.push({ projectId, selected });
  }
  return { plans, missingAtSource };
}

async function copySnapshotAttachments(source: string, destination: string, plans: AttachmentPlan[], directories: CopiedDirectories) {
  for (const { projectId, selected } of plans) {
    for (const [item, baseline] of selected) {
      const path = referenceFilePath(projectId, item.file_name);
      try {
        await copyBackupFile(source, destination, path, directories, { librarySource: true, baseline });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        throw new Error(`Reference attachment is missing: ${projectId}/${item.file_name}`, { cause: error });
      }
    }
    const output = await prepareCopyDestination(destination, referenceIndexPath(projectId), directories);
    await writeFile(output, `${JSON.stringify([...selected.keys()], null, 2)}\n`, { flag: "wx" });
  }
  for (const { projectId, selected } of plans) {
    for (const [item, baseline] of selected) {
      const path = referenceFilePath(projectId, item.file_name);
      if (!sameFileState(await regularFileInfo(source, path, true), baseline)) {
        throw new Error(`Reference attachment changed during backup: ${projectId}/${item.id}`);
      }
    }
  }
}

async function verifySnapshotAttachments(
  root: string, requirements: ReturnType<typeof snapshotAttachmentRequirements>["requirements"],
  files: Map<string, BackupFile>,
) {
  const projects = new Set(requirements.keys());
  for (const path of files.keys()) {
    const match = /^reference-attachments\/([^/]+)\/index\.json$/.exec(path);
    if (match) projects.add(match[1]);
  }
  const missing: AttachmentRequirement[] = [];
  for (const projectId of projects) {
    const indexFile = files.has(referenceIndexPath(projectId)) ? await readReferenceIndexFile(root, projectId, false) : null;
    const items = parseReferenceIndex(projectId, indexFile?.bytes);
    const index = indexAttachments(projectId, items);
    for (const requirement of requirements.get(projectId)?.values() ?? []) {
      const item = findAttachment(index, requirement);
      if (item) assertReferenceDigest(item, requirement);
      else missing.push(requirement);
    }
    // Old backups can include unused attachments. Verify every indexed file.
    for (const item of items) {
      const entry = files.get(referenceFilePath(projectId, item.file_name));
      if (!entry) throw new Error(`Reference attachment is missing: ${projectId}/${item.file_name}`);
      if (item.content_sha256 && entry.sha256 !== item.content_sha256) {
        throw new Error(`Reference attachment hash mismatch: ${projectId}/${item.file_name}`);
      }
    }
  }
  return missing;
}

async function referenceDirectoryState(root: string, path: string) {
  const info = await lstat(join(root, path), { bigint: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (!info) return null;
  if (info.isSymbolicLink()) throw new Error(`Refusing symlink in backup tree: ${path}`);
  if (!info.isDirectory()) throw new Error(`Unsupported backup entry: ${path}`);
  const { dev, ino, mtimeNs, ctimeNs } = info;
  return { dev, ino, mtimeNs, ctimeNs };
}

async function readReferenceProjectState(root: string, projectId: string) {
  const path = `${REFERENCES_ROOT}/${pathSegment(projectId)}`;
  // The writer creates and removes .index.lock in the project directory.
  // Pruning changes the files directory as soon as it unlinks an attachment,
  // even if it has yet to replace the index. Sample both before the index.
  const directory = await referenceDirectoryState(root, path);
  if (!directory) throw new Error(`Reference attachment directory changed during backup: ${projectId}`);
  const files = await referenceDirectoryState(root, `${path}/files`);
  try {
    await lstat(join(root, path, ".index.lock"));
    throw new Error(`Reference attachments are being updated for project ${projectId}; retry the backup after capture finishes.`);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  return { directory, files, index: await readReferenceIndexFile(root, projectId, true) };
}

async function readReferenceStoreState(root: string) {
  const directory = await referenceDirectoryState(root, REFERENCES_ROOT);
  const projects = new Map<string, Awaited<ReturnType<typeof readReferenceProjectState>>>();
  if (directory) {
    for (const project of await readdir(join(root, REFERENCES_ROOT), { withFileTypes: true })) {
      if (project.isDirectory()) projects.set(project.name, await readReferenceProjectState(root, project.name));
    }
  }
  return { directory, projects };
}

async function assertReferenceStoreUnchanged(root: string, baseline: Awaited<ReturnType<typeof readReferenceStoreState>>) {
  const current = await readReferenceStoreState(root);
  if (!isDeepStrictEqual(baseline.directory, current.directory) || baseline.projects.size !== current.projects.size) {
    throw new Error("Reference attachment directory changed during backup.");
  }
  for (const [projectId, before] of baseline.projects) {
    const after = current.projects.get(projectId);
    if (!after) throw new Error(`Reference attachment directory changed during backup: ${projectId}`);
    const oldIndex = before.index;
    const newIndex = after.index;
    if (oldIndex && newIndex
      ? !sameFileState(oldIndex.info, newIndex.info) || !oldIndex.bytes.equals(newIndex.bytes)
      : oldIndex !== newIndex) {
      throw new Error(`Reference attachment index changed during backup: ${projectId}`);
    }
    if (!isDeepStrictEqual(before.directory, after.directory) || !isDeepStrictEqual(before.files, after.files)) {
      throw new Error(`Reference attachment directory changed during backup: ${projectId}`);
    }
  }
}

function caseInsensitiveConflicts(paths: Iterable<string>): string[][] {
  const spellings = new Map<string, Set<string>>();
  for (const path of paths) {
    // Check directory spellings as well: two differently cased directories
    // can collide on restore even when they hold different files.
    for (let prefix = path; prefix; ) {
      const folded = prefix.toLowerCase();
      const names = spellings.get(folded) ?? new Set<string>();
      if (names.has(prefix)) break;
      names.add(prefix);
      spellings.set(folded, names);
      prefix = prefix.slice(0, Math.max(0, prefix.lastIndexOf("/")));
    }
  }
  return [...spellings.values()].filter((names) => names.size > 1).map((names) => [...names]);
}

function assertPortableBackupPaths(paths: string[]): void {
  const nonPortable = paths.find((path) => path.includes("\\")) ?? caseInsensitiveConflicts(paths)[0]?.[1];
  if (nonPortable !== undefined) throw new Error(`Non-portable backup path: ${nonPortable}`);
}

async function describeBackupFiles(root: string, paths: string[]): Promise<Map<string, BackupFile>> {
  const files = new Map<string, BackupFile>();
  for (const path of paths.sort()) {
    const info = await regularFileInfo(root, path);
    files.set(path, { path, size: info.size, sha256: await sha256File(join(root, path)) });
  }
  return files;
}

function manifestPath(value: string): string {
  if (typeof value !== "string" || isAbsolute(value) || win32.isAbsolute(value) || value.includes("\0")) {
    throw new Error("Unsafe backup manifest path.");
  }
  // Windows v1 writers used native separators. Read their existing manifests
  // on Windows while writing portable, slash-delimited names for new backups.
  const path = sep === "\\" ? value.replaceAll("\\", "/") : value;
  if (path.split("/").some((segment) => !segment || segment === "." || segment === "..")
    || (sep === "\\" && path.includes(":"))) throw new Error("Unsafe backup manifest path.");
  return path;
}

function pathSegment(value: string): string {
  if (typeof value !== "string" || value.includes("/") || value.includes("\\")) throw new Error("Unsafe attachment path segment.");
  return manifestPath(value);
}

async function regularFileInfo(root: string, path: string, librarySource = false): Promise<Stats> {
  let current = root;
  let prefix = "";
  const segments = path.split("/");
  for (const part of segments.slice(0, -1)) {
    const info = await lstat(current);
    if (!info.isDirectory()) throw backupParentError(path, prefix, info, librarySource);
    current = join(current, part);
    prefix = prefix ? `${prefix}/${part}` : part;
  }
  const parent = await lstat(current);
  if (!parent.isDirectory()) throw backupParentError(path, prefix, parent, librarySource);
  const info = await lstat(join(current, segments.at(-1)!));
  if (!info.isFile()) {
    if (!librarySource) throw new Error("not a regular file");
    if (info.isSymbolicLink()) throw new Error(`Refusing symlink in backup tree: ${path}`);
    throw new Error(`Unsupported filesystem entry in backup tree: ${path}`);
  }
  return info;
}

function backupParentError(path: string, prefix: string, info: Stats, librarySource: boolean): Error {
  if (librarySource && prefix === "assets") return new Error("Refusing non-directory backup root: assets");
  if (librarySource && info.isSymbolicLink()) return new Error(`Refusing symlink in backup tree: ${prefix}`);
  return new Error(`Backup path has a non-directory or symlink parent: ${path}`);
}

async function prepareCopyDestination(root: string, path: string, directories: CopiedDirectories): Promise<string> {
  let current = root;
  const parents = path.split("/").slice(0, -1);
  const rootInfo = await lstat(root);
  if (!rootInfo.isDirectory() || !sameFile(rootInfo, directories.get(root)!)) throw new Error("Backup staging directory changed.");
  for (const parent of parents) {
    current = join(current, parent);
    const created = directories.get(current);
    if (!created) await mkdir(current, { mode: 0o700 });
    const info = await lstat(current);
    if (!info.isDirectory() || (created && !sameFile(created, info))) throw new Error(`Backup staging parent changed: ${path}`);
    directories.set(current, info);
  }
  return join(root, path);
}

async function copyBackupFile(
  source: string, destination: string, path: string, directories: CopiedDirectories,
  { librarySource, baseline }: { librarySource?: boolean; baseline?: Stats } = {},
): Promise<void> {
  const before = await regularFileInfo(source, path, librarySource);
  if (baseline && !sameFileState(before, baseline)) throw new Error(`Reference attachment changed during backup: ${path}`);
  const output = await prepareCopyDestination(destination, path, directories);
  await copyFile(join(source, path), output, constants.COPYFILE_EXCL);
  const after = await regularFileInfo(source, path, librarySource);
  if (!sameFileState(before, after) || (await regularFileInfo(destination, path)).size !== before.size) {
    throw new Error(`Managed file changed while copying: ${path}`);
  }
}

function sameFileState(left: Stats, right: Stats): boolean {
  return sameFile(left, right) && left.size === right.size && left.mtimeMs === right.mtimeMs && left.ctimeMs === right.ctimeMs;
}

function sameFile(left: Stats, right: Stats): boolean {
  return left.dev === right.dev && left.ino === right.ino;
}

async function stageLibrary<T>(destination: string, prepare: (staging: string) => Promise<T>): Promise<T> {
  try {
    if (!(await lstat(destination)).isDirectory()) throw new Error("destination already exists and is not a normal directory");
    if ((await readdir(destination)).length) throw new Error("destination directory must be empty");
    await rmdir(destination);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    await mkdir(dirname(destination), { recursive: true });
  }

  const staging = await mkdtemp(`${destination}.partial-`);
  try {
    const result = await prepare(staging);
    try {
      await lstat(destination);
      throw new Error("Destination appeared during backup or restore.");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    await rename(staging, destination);
    return result;
  } catch (error) {
    try {
      await rm(staging, { recursive: true, force: true });
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError],
        `${errorMessage(error)} Could not clean up ${staging}: ${errorMessage(cleanupError)}`);
    }
    throw error;
  }
}

async function assertSeparateRoots(left: string, right: string): Promise<void> {
  if (await containsOrEquals(left, right) || await containsOrEquals(right, left)) {
    throw new Error("Backup source and destination must not contain one another.");
  }
}

function resolveRequired(value: string, name: string): string {
  if (!String(value || "").trim()) throw new Error(`${name} is required.`);
  return resolve(value);
}

function totalBytes(files: Iterable<BackupFile>): number {
  let bytes = 0;
  for (const file of files) bytes += file.size;
  return bytes;
}

async function sha256File(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
