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

type BackupFile = { path: string; size: number; sha256: string };
type BackupManifest = { format: string; createdAt: string; files: BackupFile[] };
type BackupReport = { ok: boolean; backupDir: string; files: number; bytes: number; failures: Array<Record<string, unknown>>; library?: Record<string, unknown> };
type SnapshotAsset = Record<string, string | null> & { project_id: string; id: string; original_path: string; content_sha256: string };
type AttachmentRequirement = { id: string; url: string; hash: string };
type AttachmentEntry = Record<string, unknown> & { id: string; file_name: string; content_sha256: string };
type CopiedDirectories = Map<string, Stats>;

export async function createLibraryBackup(options: {
  libraryDir: string;
  destinationDir: string;
  projectRoot?: string;
  managerDir?: string;
}): Promise<{ backupDir: string; files: number; bytes: number; verification: Record<string, unknown> }> {
  const libraryDir = resolveRequired(options.libraryDir, "libraryDir");
  const destinationDir = resolveRequired(options.destinationDir, "destinationDir");
  await assertSeparateRoots(libraryDir, destinationDir);
  await assertExistingSqliteLibrary(libraryDir);
  const sourceRoot = await realpath(libraryDir);
  const sourceDatabase = openSnapshot(sourceRoot);
  try {
    assertMigrationCompleted(sourceDatabase);
    const staged = await stageLibrary(destinationDir, async (stagingDir) => {
      await sourceDatabase.backup(join(stagingDir, LIBRARY_DATABASE_FILE));
      const snapshot = readSnapshot(stagingDir);

      const paths = new Map<string, string>();
      for (const row of snapshot.rows) {
        for (const column of MANAGED_ASSET_PATH_COLUMNS as readonly string[]) {
          const value = row[column];
          if (!value || paths.has(value)) continue;
          const relativePath = await managedLibraryRelativePath(libraryDir, value);
          if (!relativePath) throw new Error(`Snapshot references a file outside the source library: ${row.project_id}/${row.id} ${column}`);
          paths.set(value, manifestPath(relativePath));
        }
      }
      const copiedDirectories = new Map([[stagingDir, await lstat(stagingDir)]]);
      const media = new Set(paths.values());
      for (const path of media) await copyBackupFile(sourceRoot, stagingDir, path, copiedDirectories);
      await assertReferenceStoreQuiescent(sourceRoot);
      const references = await copySnapshotAttachments(sourceRoot, stagingDir, snapshot.references, copiedDirectories);
      await assertReferenceStoreQuiescent(sourceRoot);

      rewriteSnapshotPaths(stagingDir, destinationDir, paths);
      await writeFile(join(stagingDir, SQLITE_MIGRATION_MARKER_FILE), "completed\n", { flag: "wx" });
      const files = await describeBackupFiles(stagingDir, [
        LIBRARY_DATABASE_FILE, SQLITE_MIGRATION_MARKER_FILE, ...media, ...references,
      ]);
      const verification = await auditSnapshot(stagingDir, files, destinationDir);
      if (verification.failures.length) throw new Error(`Backup snapshot failed backup verification: ${JSON.stringify(verification.failures)}`);

      const manifest: BackupManifest = { format: BACKUP_FORMAT, createdAt: new Date().toISOString(), files: [...files.values()] };
      await writeFile(join(stagingDir, MANIFEST_NAME), `${JSON.stringify(manifest, null, 2)}\n`, { flag: "wx" });
      return { files: manifest.files.length, bytes: totalBytes(manifest.files), verification: verification.library };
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
  const report: BackupReport = { ok: false, backupDir, files: 0, bytes: 0, failures: [] };
  const files = new Map<string, BackupFile>();
  let manifest: BackupManifest;
  try {
    await regularFileInfo(backupDir, MANIFEST_NAME);
    manifest = JSON.parse(await readFile(join(backupDir, MANIFEST_NAME), "utf8"));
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

  report.failures = await verifyManifestFiles(backupDir, files);
  if (report.failures.length) return { report, files };
  try {
    const audit = await auditSnapshot(backupDir, files);
    report.library = audit.library;
    report.failures = audit.failures;
    report.ok = !report.failures.length;
    return { report, files, paths: audit.paths };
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
    throw new Error(`Library migration is not complete (migration_state: ${String(state)}). Run \`gravityport migrate\` on the source library before backing it up.`);
  }
}

function readSnapshot(root: string) {
  const database = openSnapshot(root);
  try {
    const integrity = database.pragma("integrity_check", { simple: true });
    if (integrity !== "ok") throw new Error(`Snapshot failed SQLite integrity check: ${integrity}`);
    if (database.pragma("foreign_key_check").length) throw new Error("Snapshot failed SQLite foreign key check.");
    assertMigrationCompleted(database);
    const rows: SnapshotAsset[] = database.prepare(`
      SELECT project_id, id, content_sha256, ${MANAGED_ASSET_PATH_COLUMNS.join(", ")}
      FROM assets ORDER BY project_id, id
    `).all();
    const tables = new Set<string>(database.prepare("SELECT name FROM sqlite_schema WHERE type = 'table'").pluck().all());
    return {
      rows,
      references: snapshotAttachmentRequirements(database, tables),
      migration: Object.fromEntries(database.prepare("SELECT key, value FROM library_meta").raw().all()),
      migrationIssues: tables.has("migration_issues")
        ? database.prepare("SELECT kind, path, detail FROM migration_issues ORDER BY created_at, path").all()
        : [],
    };
  } finally {
    database.close();
  }
}

async function auditSnapshot(root: string, files: Map<string, BackupFile>, expectedRecordedRoot?: string) {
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
    for (const column of MANAGED_ASSET_PATH_COLUMNS as readonly string[]) {
      const value = row[column];
      if (!value && column !== "original_path") continue;
      const located = locateRecordedPath(value, files, recordedRoot);
      if (!located) {
        failures.push({ projectId: row.project_id, assetId: row.id, reason: column === "original_path" ? "original-outside-backup" : "managed-file-missing", column });
        continue;
      }
      recordedRoot = located.root;
      paths.set(value!, located.path);
      if (column === "original_path" && files.get(located.path)?.sha256 !== row.content_sha256) {
        failures.push({ projectId: row.project_id, assetId: row.id, reason: "content-hash-mismatch" });
      }
    }
  }
  await verifySnapshotAttachments(root, snapshot.references, files);
  const library = {
    ok: failures.length === 0, integrity: "ok", migrationState: "completed", assets: snapshot.rows.length, failures,
    migration: snapshot.migration, migrationIssues: snapshot.migrationIssues,
  };
  return { paths, failures, library };
}

// V1 snapshots spell paths under their original backup directory. Once one
// original identifies that directory, every managed path must use it.
function locateRecordedPath(value: string | null, files: Map<string, BackupFile>, recordedRoot?: string) {
  if (!value) return null;
  const style = posix.isAbsolute(value) ? posix : win32;
  if (!style.isAbsolute(value)) return null;
  const absolute = style.normalize(value);
  if (recordedRoot !== undefined) {
    const prefix = recordedRoot.endsWith(style.sep) ? recordedRoot : recordedRoot + style.sep;
    if (!absolute.startsWith(prefix)) return null;
    const path = absolute.slice(prefix.length).split(style.sep).join("/");
    return files.has(path) ? { root: recordedRoot, path } : null;
  }

  const driveRoot = style.parse(absolute).root;
  const segments = absolute.slice(driveRoot.length).split(style.sep);
  for (let index = 1; index < segments.length; index += 1) {
    const path = segments.slice(index).join("/");
    if (files.has(path)) return { root: driveRoot + segments.slice(0, index).join(style.sep), path };
  }
  return files.has(segments.join("/")) ? { root: driveRoot, path: segments.join("/") } : null;
}

export async function restoreLibraryBackup(options: {
  backupDir: string;
  destinationDir: string;
  projectRoot?: string;
  managerDir?: string;
}): Promise<{ libraryDir: string; files: number; bytes: number; verification: Record<string, unknown> }> {
  const backupDir = resolveRequired(options.backupDir, "backupDir");
  const destinationDir = resolveRequired(options.destinationDir, "destinationDir");
  await assertSeparateRoots(backupDir, destinationDir);
  const { report, files, paths } = await inspectLibraryBackup(backupDir);
  if (!report.ok || !paths) throw new Error(`Backup verification failed: ${JSON.stringify(report.failures)}`);

  const verification = await stageLibrary(destinationDir, async (stagingDir) => {
    const copiedDirectories = new Map([[stagingDir, await lstat(stagingDir)]]);
    for (const path of files.keys()) await copyBackupFile(backupDir, stagingDir, path, copiedDirectories);
    await assertRestoredFileIntegrity(stagingDir, files, (path) => SQLITE_FILES.has(path));
    rewriteSnapshotPaths(stagingDir, destinationDir, paths);
    await assertRestoredFileIntegrity(stagingDir, files, (path) => !SQLITE_FILES.has(path));
    const verified = await auditSnapshot(stagingDir, files, destinationDir);
    if (verified.failures.length) throw new Error(`Restored library failed verification: ${JSON.stringify(verified.failures)}`);
    return verified.library;
  });
  return { libraryDir: destinationDir, files: report.files, bytes: report.bytes, verification };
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
    const columns = MANAGED_ASSET_PATH_COLUMNS as readonly string[];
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
          if (!path) throw new Error(`Unverified snapshot path: ${row.project_id}/${row.id} ${column}`);
          next[column] = join(finalRoot, path);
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
    .map((column) => `SELECT project_id, json_extract(${column}, '$.references') AS refs FROM assets`);
  for (const table of ["generation_events", "recipe_snapshots"]) {
    if (tables.has(table)) queries.push(`SELECT project_id, references_json AS refs FROM ${table}`);
  }
  const byProject = new Map<string, AttachmentRequirement[]>();
  for (const row of database.prepare(queries.join(" UNION ")).iterate()) {
    const refs: unknown = JSON.parse(row.refs ?? "null");
    if (!Array.isArray(refs)) continue;
    for (const ref of refs) {
      const id = String(typeof ref === "string" ? ref : ref?.reference_id || ref?.asset_id || "");
      const url = String(ref?.attachment_url || "");
      // Ordinary asset and external references also use these fields. Only
      // local attachment URLs and the attachment store's IDs need local bytes.
      if (!REFERENCE_ID.test(id) && !/^\/library\/[^/]+\/references\//.test(url)) continue;
      const required = byProject.get(row.project_id) ?? [];
      required.push({ id, url, hash: String(ref?.sha256 || "") });
      byProject.set(row.project_id, required);
    }
  }
  return byProject;
}

function referenceIndexPath(projectId: string): string {
  return `${REFERENCES_ROOT}/${pathSegment(projectId)}/index.json`;
}

function referenceFilePath(projectId: string, fileName: string): string {
  return `${REFERENCES_ROOT}/${pathSegment(projectId)}/files/${pathSegment(fileName)}`;
}

async function readReferenceIndex(root: string, projectId: string): Promise<AttachmentEntry[]> {
  const path = referenceIndexPath(projectId);
  try {
    await regularFileInfo(root, path);
    const items: unknown = JSON.parse(await readFile(join(root, path), "utf8"));
    if (!Array.isArray(items)) throw new Error("expected an array");
    return items;
  } catch (error) {
    throw new Error(`Reference attachment index is unreadable for ${projectId}: ${errorMessage(error)}`);
  }
}

function selectAttachments(projectId: string, items: AttachmentEntry[], requirements: AttachmentRequirement[]): Set<AttachmentEntry> {
  const byId = new Map<string, AttachmentEntry>();
  const byUrl = new Map<string, AttachmentEntry>();
  for (const item of items) {
    if (!item || typeof item.id !== "string") throw new Error(`Invalid reference attachment index for ${projectId}.`);
    const url = `/library/${encodeURIComponent(projectId)}/references/${encodeURIComponent(item.file_name)}`;
    if (byId.has(item.id) || byUrl.has(url)) throw new Error(`Duplicate reference attachment index entry for ${projectId}.`);
    byId.set(item.id, item);
    byUrl.set(url, item);
  }
  const selected = new Set<AttachmentEntry>();
  for (const { id, url, hash } of requirements) {
    const item = id ? byId.get(id) : byUrl.get(url);
    if (!item || (url && byUrl.get(url) !== item)) throw new Error(`Snapshot reference attachment is missing: ${projectId}/${id || url}`);
    if (!SHA256.test(item.content_sha256) || (hash && item.content_sha256 !== hash)) {
      throw new Error(`Snapshot reference attachment digest mismatch: ${projectId}/${item.id}`);
    }
    selected.add(item);
  }
  return selected;
}

async function copySnapshotAttachments(source: string, destination: string, requirements: Map<string, AttachmentRequirement[]>, directories: CopiedDirectories) {
  const copied: string[] = [];
  for (const [projectId, required] of requirements) {
    const selected = selectAttachments(projectId, await readReferenceIndex(source, projectId), required);
    for (const item of selected) {
      const path = referenceFilePath(projectId, item.file_name);
      await copyBackupFile(source, destination, path, directories);
      copied.push(path);
    }
    const indexPath = referenceIndexPath(projectId);
    const output = await prepareCopyDestination(destination, indexPath, directories);
    await writeFile(output, `${JSON.stringify([...selected], null, 2)}\n`, { flag: "wx" });
    copied.push(indexPath);
  }
  return copied;
}

async function verifySnapshotAttachments(root: string, requirements: Map<string, AttachmentRequirement[]>, files: Map<string, BackupFile>) {
  const projects = new Set(requirements.keys());
  for (const path of files.keys()) {
    const match = /^reference-attachments\/([^/]+)\/index\.json$/.exec(path);
    if (match) projects.add(match[1]);
  }
  for (const projectId of projects) {
    if (!files.has(referenceIndexPath(projectId))) throw new Error(`Missing reference attachment index for ${projectId}.`);
    const items = await readReferenceIndex(root, projectId);
    selectAttachments(projectId, items, requirements.get(projectId) ?? []);
    // V1 backups may also carry unreferenced attachments. Verify and restore
    // those entries as written. Only new backups filter the index.
    for (const item of items) {
      const entry = files.get(referenceFilePath(projectId, item.file_name));
      if (!entry || (item.content_sha256 && entry.sha256 !== item.content_sha256)) {
        throw new Error(`Reference attachment is missing or has a digest mismatch: ${projectId}/${item.file_name}`);
      }
    }
  }
}

async function assertReferenceStoreQuiescent(root: string): Promise<void> {
  const referencesRoot = join(root, REFERENCES_ROOT);
  const info = await lstat(referencesRoot).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (!info) return;
  if (!info.isDirectory()) throw new Error("Reference attachment root is not a regular directory.");
  for (const project of await readdir(referencesRoot, { withFileTypes: true })) {
    if (!project.isDirectory()) continue;
    try {
      const lock = await lstat(join(referencesRoot, project.name, ".index.lock"));
      if (lock.isFile()) throw new Error(`Reference attachments are being updated for project ${project.name}; retry the backup after capture finishes.`);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
}

async function describeBackupFiles(root: string, paths: string[]): Promise<Map<string, BackupFile>> {
  const files = new Map<string, BackupFile>();
  const portableNames = new Set<string>();
  for (const path of paths.sort()) {
    const folded = path.toLowerCase();
    if (path.includes("\\") || portableNames.has(folded)) throw new Error(`Non-portable backup path: ${path}`);
    portableNames.add(folded);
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

async function regularFileInfo(root: string, path: string): Promise<Stats> {
  let current = root;
  const segments = path.split("/");
  for (const part of segments.slice(0, -1)) {
    if (!(await lstat(current)).isDirectory()) throw new Error(`Backup path has a non-directory or symlink parent: ${path}`);
    current = join(current, part);
  }
  if (!(await lstat(current)).isDirectory()) throw new Error(`Backup path has a non-directory or symlink parent: ${path}`);
  const info = await lstat(join(current, segments.at(-1)!));
  if (!info.isFile()) throw new Error(`Backup path is not a regular file: ${path}`);
  return info;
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

async function copyBackupFile(source: string, destination: string, path: string, directories: CopiedDirectories): Promise<void> {
  const before = await regularFileInfo(source, path);
  const output = await prepareCopyDestination(destination, path, directories);
  await copyFile(join(source, path), output, constants.COPYFILE_EXCL);
  const after = await regularFileInfo(source, path);
  if (!sameFile(before, after) || before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs
    || (await regularFileInfo(destination, path)).size !== before.size) {
    throw new Error(`Managed file changed while copying: ${path}`);
  }
}

function sameFile(left: Stats, right: Stats): boolean {
  return left.dev === right.dev && left.ino === right.ino;
}

async function stageLibrary<T>(destination: string, prepare: (staging: string) => Promise<T>): Promise<T> {
  try {
    if (!(await lstat(destination)).isDirectory()) throw new Error("Destination already exists and is not a normal directory.");
    if ((await readdir(destination)).length) throw new Error("Destination directory must be empty.");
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
