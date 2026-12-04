// @ts-ignore - better-sqlite3 is consumed as an untyped runtime dependency in this repository.
import Database from "better-sqlite3";
import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import {
  copyFile,
  lstat,
  mkdir,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
// @ts-ignore - gradual TypeScript migration: runtime implementation is still .mjs.
import { finalizeCopiedSqliteLibrary, MANAGED_ASSET_PATH_COLUMNS, managedLibraryRelativePath } from "./library-relocation.mjs";
// @ts-ignore - .mjs module with separate declarations.
import { sqliteDatabasePath } from "./sqlite-asset-store.mjs";
import { assertExistingSqliteLibrary, verifySqliteLibrary } from "./library-migration.js";

const BACKUP_FORMAT = "mosa-library-backup-v1";
const MANIFEST_NAME = "backup-manifest.json";
const ASSETS_ROOT = "assets";
const COPY_ROOTS = [ASSETS_ROOT, "reference-attachments", ".sqlite-migration-completed"];
// Per-project directories that hold nothing but asset media. A backup takes
// from them only the files its database snapshot names, so bytes the snapshot
// does not know (an import that commits while the backup runs, a leftover
// file) never travel with it. Kept in step with the store's imagesDir /
// previewsDir / mediumsDir / thumbnailsDir by test/library-backup.test.mjs.
const SNAPSHOT_SCOPED_MEDIA_DIRS = new Set(["original", "previews", "mediums", "thumbnails"]);
// Work in progress that is never part of the library: browser uploads waiting
// for the import to be confirmed (lib/import-staging.mjs) and files staged for
// permanent deletion (lib/trash-files.mjs).
const IMPORT_STAGING_DIR = "import-staging";
const TRASH_PURGE_PREFIX = ".trash-purge-";

type BackupFile = { path: string; size: number; sha256: string };
type BackupManifest = {
  format: string;
  createdAt: string;
  files: BackupFile[];
};

export async function createLibraryBackup(options: {
  libraryDir: string;
  destinationDir: string;
  projectRoot?: string;
  managerDir?: string;
}): Promise<{ backupDir: string; files: number; bytes: number; verification: Record<string, unknown> }> {
  const libraryDir = resolveRequired(options.libraryDir, "libraryDir");
  const destinationDir = resolveRequired(options.destinationDir, "destinationDir");
  assertSeparateRoots(libraryDir, destinationDir);
  // Source checks must run before any destination side effect: an unmigrated
  // or missing library produces no destination directory and no `.partial-*`.
  await assertExistingSqliteLibrary(libraryDir);
  await assertMigrationCompleted(libraryDir);
  await assertDirectoryTargetAvailable(destinationDir);

  const stagingDir = `${destinationDir}.partial-${randomUUID()}`;
  await mkdir(stagingDir, { recursive: true });
  let published = false;
  try {
    const sourceDatabase = new Database(sqliteDatabasePath(libraryDir), { readonly: true, fileMustExist: true });
    try {
      await sourceDatabase.backup(sqliteDatabasePath(stagingDir));
    } finally {
      sourceDatabase.close();
    }

    // The database snapshot above is the boundary of this backup: asset media
    // is copied by what the snapshot references, not by what happens to sit
    // in the library directory.
    const referencedMedia = await snapshotReferencedMedia(sqliteDatabasePath(stagingDir), libraryDir);
    for (const name of COPY_ROOTS) {
      if (name === "reference-attachments") await assertReferenceStoreQuiescent(libraryDir);
      if (name === ASSETS_ROOT) await copyAssetsForSnapshot(libraryDir, stagingDir, referencedMedia);
      else await copyManagedEntry(libraryDir, stagingDir, name);
      if (name === "reference-attachments") await assertReferenceStoreQuiescent(libraryDir);
    }

    // Absolute managed paths must be rewritten only after the copied tree has
    // its final pathname. `backup-manifest.json` is written last and is the
    // completion marker; a directory without it is never a valid backup.
    await rename(stagingDir, destinationDir);
    published = true;

    // Snapshot DB paths still point at the live library. Rebase them into the
    // backup only after all managed files have been copied and size-checked.
    // A concurrent permanent delete therefore fails closed instead of yielding
    // a database that references a missing backup byte.
    await finalizeCopiedSqliteLibrary({
      sourceLibraryDir: libraryDir,
      destinationLibraryDir: destinationDir,
    });
    await verifyReferenceAttachments(destinationDir);
    const verification = await verifySqliteLibrary({
      projectRoot: resolve(options.projectRoot || process.cwd()),
      managerDir: resolve(options.managerDir || process.cwd()),
      libraryDir: destinationDir,
    });
    if (verification.ok !== true) throw new Error("Backup snapshot failed GravityPort library verification.");

    const files = await describeBackupFiles(destinationDir);
    // Run the exact read-only audit that `backup-verify` will run later, before
    // the completion marker is written: a published backup must never fail a
    // subsequent backup-verify. A failure here cleans up via the catch below.
    // File hashes were computed from these exact bytes a moment ago by
    // describeBackupFiles, so re-hashing here would only double the read I/O.
    const snapshot = await verifyBackupSnapshot(destinationDir, files, { rehashFiles: false });
    if (snapshot.failures.length) {
      throw new Error(`Backup snapshot failed backup verification: ${JSON.stringify(snapshot.failures)}`);
    }
    const manifest: BackupManifest = {
      format: BACKUP_FORMAT,
      createdAt: new Date().toISOString(),
      files,
    };
    await writeFile(join(destinationDir, MANIFEST_NAME), `${JSON.stringify(manifest, null, 2)}\n`, { encoding: "utf8", flag: "wx" });
    return {
      backupDir: destinationDir,
      files: files.length,
      bytes: files.reduce((sum, file) => sum + file.size, 0),
      verification,
    };
  } catch (error) {
    await rm(stagingDir, { recursive: true, force: true }).catch(() => {});
    if (published) await rm(destinationDir, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
}

type BackupReport = { ok: boolean; backupDir: string; files: number; bytes: number; failures: Array<Record<string, unknown>>; library?: Record<string, unknown> };

export async function verifyLibraryBackup(options: {
  backupDir: string;
  projectRoot?: string;
  managerDir?: string;
}): Promise<BackupReport> {
  // recordedRoot is where the backup used to live on the machine that wrote
  // it: restore needs it, a verification report has no business printing it.
  const { recordedRoot: _recordedRoot, ...report } = await inspectLibraryBackup(resolveRequired(options.backupDir, "backupDir"));
  return report;
}

async function inspectLibraryBackup(backupDir: string): Promise<BackupReport & { recordedRoot?: string }> {
  let manifest: BackupManifest;
  try {
    manifest = JSON.parse(await readFile(join(backupDir, MANIFEST_NAME), "utf8")) as BackupManifest;
  } catch (error) {
    return { ok: false, backupDir, files: 0, bytes: 0, failures: [{ reason: "manifest-unreadable", detail: errorMessage(error) }] };
  }
  if (manifest.format !== BACKUP_FORMAT || !Array.isArray(manifest.files)) {
    return { ok: false, backupDir, files: 0, bytes: 0, failures: [{ reason: "manifest-format" }] };
  }

  const snapshot = await verifyBackupSnapshot(backupDir, manifest.files);
  return {
    ok: snapshot.failures.length === 0,
    backupDir,
    files: manifest.files.length,
    bytes: manifest.files.reduce((sum, file) => sum + Number(file.size || 0), 0),
    failures: snapshot.failures,
    library: snapshot.library,
    recordedRoot: snapshot.recordedRoot,
  };
}

/**
 * The single verification standard for a backup snapshot's contents: every
 * manifest entry must match the bytes on disk, reference attachments must be
 * intact, and a read-only pass over the snapshot database must accept it.
 * Both verifyLibraryBackup and the publish gate of createLibraryBackup run
 * this, so the two never drift apart.
 */
async function verifyBackupSnapshot(backupDir: string, files: BackupFile[], { rehashFiles = true }: { rehashFiles?: boolean } = {}): Promise<{ failures: Array<Record<string, unknown>>; library?: Record<string, unknown>; recordedRoot?: string }> {
  const failures: Array<Record<string, unknown>> = [];
  for (const entry of files) {
    try {
      const path = safeBackupPath(backupDir, entry.path);
      const info = await lstat(path);
      if (!info.isFile() || info.isSymbolicLink()) throw new Error("not a regular file");
      if (info.size !== entry.size) throw new Error(`size ${info.size} != ${entry.size}`);
      if (rehashFiles && await sha256File(path) !== entry.sha256) throw new Error("sha256 mismatch");
    } catch (error) {
      failures.push({ path: entry.path, reason: "file-integrity", detail: errorMessage(error) });
    }
  }
  let library: Record<string, unknown> | undefined;
  let recordedRoot: string | undefined;
  if (!failures.length) {
    try {
      await verifyReferenceAttachments(backupDir);
      const audit = await verifyBackupSqliteReadOnly(backupDir, new Set(files.map((entry) => entry.path)));
      library = audit.library;
      recordedRoot = audit.recordedRoot;
      if (library.ok !== true) failures.push({ reason: "library-verification", detail: library });
    } catch (error) {
      failures.push({ reason: "library-verification", detail: errorMessage(error) });
    }
  }
  return { failures, library, recordedRoot };
}

/**
 * Read-only audit of the snapshot database. The database spells every managed
 * path as an absolute path under the directory the backup was written to; a
 * backup that has since been renamed or moved to another disk still carries
 * that old spelling. Each original is therefore located by its position
 * inside the backup: the tail of its recorded path must be a manifest entry,
 * every original must sit under one and the same recorded root, and the bytes
 * found at that position must match the asset's content hash.
 */
async function verifyBackupSqliteReadOnly(libraryDir: string, manifestPaths: Set<string>): Promise<{ library: Record<string, unknown>; recordedRoot?: string }> {
  const database = new Database(sqliteDatabasePath(libraryDir), { readonly: true, fileMustExist: true });
  try {
    const integrity = database.pragma("integrity_check", { simple: true });
    if (integrity !== "ok") return { library: { ok: false, integrity, failures: [{ reason: "sqlite-integrity" }] } };
    const foreignKeys = database.pragma("foreign_key_check");
    if (Array.isArray(foreignKeys) && foreignKeys.length) {
      return { library: { ok: false, integrity, failures: [{ reason: "foreign-key-check", count: foreignKeys.length }] } };
    }
    const migrationState = database.prepare("SELECT value FROM library_meta WHERE key = 'migration_state'").get()?.value;
    if (migrationState !== "completed") {
      return { library: { ok: false, integrity, migrationState, failures: [{ reason: "migration-incomplete" }] } };
    }
    const rows = database.prepare("SELECT project_id, id, original_path, content_sha256 FROM assets ORDER BY project_id, id").all();
    const failures: Array<Record<string, unknown>> = [];
    const backupRoot = resolve(libraryDir);
    let recordedRoot: string | undefined;
    for (const row of rows) {
      try {
        const located = locateRecordedPath(String(row.original_path || ""), backupRoot, manifestPaths);
        if (!located || (recordedRoot !== undefined && located.root !== recordedRoot)) {
          failures.push({ projectId: row.project_id, assetId: row.id, reason: "original-outside-backup" });
          continue;
        }
        recordedRoot = located.root;
        const actual = await sha256File(safeBackupPath(backupRoot, located.relativePath));
        if (actual !== String(row.content_sha256 || "")) {
          failures.push({ projectId: row.project_id, assetId: row.id, reason: "content-hash-mismatch" });
        }
      } catch {
        failures.push({ projectId: row.project_id, assetId: row.id, reason: "original-missing" });
      }
    }
    return {
      library: { ok: failures.length === 0, integrity, migrationState, assets: rows.length, failures },
      recordedRoot: recordedRoot ?? backupRoot,
    };
  } finally {
    database.close();
  }
}

/**
 * Where a path recorded in the snapshot database sits inside the backup, and
 * which library root that recording implies. A path under the backup's
 * current location is taken as is. Otherwise the longest tail of the path
 * that names a manifest entry is its position, and everything before that
 * tail is the root the backup was written under.
 */
function locateRecordedPath(value: string, backupRoot: string, manifestPaths: Set<string>): { root: string; relativePath: string } | null {
  if (!value) return null;
  const recorded = resolve(value);
  if (recorded.startsWith(`${backupRoot}${sep}`)) {
    const relativePath = relative(backupRoot, recorded);
    return manifestPaths.has(relativePath) ? { root: backupRoot, relativePath } : null;
  }
  const segments = recorded.split(sep);
  for (let index = 1; index < segments.length; index += 1) {
    const relativePath = segments.slice(index).join(sep);
    if (manifestPaths.has(relativePath)) return { root: segments.slice(0, index).join(sep) || sep, relativePath };
  }
  return null;
}

export async function restoreLibraryBackup(options: {
  backupDir: string;
  destinationDir: string;
  projectRoot?: string;
  managerDir?: string;
}): Promise<{ libraryDir: string; files: number; bytes: number; verification: Record<string, unknown> }> {
  const backupDir = resolveRequired(options.backupDir, "backupDir");
  const destinationDir = resolveRequired(options.destinationDir, "destinationDir");
  assertSeparateRoots(backupDir, destinationDir);
  await assertDirectoryTargetAvailable(destinationDir);
  const verified = await inspectLibraryBackup(backupDir);
  if (!verified.ok) throw new Error(`Backup verification failed: ${JSON.stringify(verified.failures)}`);

  const stagingDir = `${destinationDir}.partial-${randomUUID()}`;
  await mkdir(stagingDir, { recursive: true });
  let published = false;
  try {
    const manifest = JSON.parse(await readFile(join(backupDir, MANIFEST_NAME), "utf8")) as BackupManifest;
    for (const entry of manifest.files) {
      const sourcePath = safeBackupPath(backupDir, entry.path);
      const destinationPath = safeBackupPath(stagingDir, entry.path);
      await mkdir(dirname(destinationPath), { recursive: true });
      await copyFile(sourcePath, destinationPath);
    }
    await rename(stagingDir, destinationDir);
    published = true;
    // The snapshot database still spells its paths under the directory the
    // backup was written to, which is not where the backup is now if it was
    // moved; the audit above established that root.
    await finalizeCopiedSqliteLibrary({
      sourceLibraryDir: backupDir,
      recordedLibraryDir: verified.recordedRoot,
      destinationLibraryDir: destinationDir,
    });
    await verifyReferenceAttachments(destinationDir);
    const verification = await verifySqliteLibrary({
      projectRoot: resolve(options.projectRoot || process.cwd()),
      managerDir: resolve(options.managerDir || process.cwd()),
      libraryDir: destinationDir,
    });
    if (verification.ok !== true) throw new Error("Restored library failed GravityPort verification.");
    return { libraryDir: destinationDir, files: verified.files, bytes: verified.bytes, verification };
  } catch (error) {
    await rm(stagingDir, { recursive: true, force: true }).catch(() => {});
    if (published) await rm(destinationDir, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
}

async function assertMigrationCompleted(libraryDir: string): Promise<void> {
  const database = new Database(sqliteDatabasePath(libraryDir), { readonly: true, fileMustExist: true });
  try {
    const state = database.prepare("SELECT value FROM library_meta WHERE key = 'migration_state'").get()?.value;
    if (state !== "completed") {
      throw new Error(`Source library migration is not complete (migration_state: ${String(state)}). Run \`gravityport migrate\` on this library before backing it up.`);
    }
  } finally {
    database.close();
  }
}

async function assertDirectoryTargetAvailable(path: string): Promise<void> {
  try {
    const info = await lstat(path);
    if (!info.isDirectory() || info.isSymbolicLink()) throw new Error("destination already exists and is not a normal directory");
    const entries = await readdir(path);
    if (entries.length) throw new Error("destination directory must be empty");
    await rm(path, { recursive: false });
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
      await mkdir(dirname(path), { recursive: true });
      return;
    }
    throw error;
  }
}

function assertSeparateRoots(left: string, right: string): void {
  if (left === right || right.startsWith(`${left}${sep}`) || left.startsWith(`${right}${sep}`)) {
    throw new Error("Backup source and destination must not contain one another.");
  }
}

async function copyManagedEntry(sourceRoot: string, destinationRoot: string, name: string): Promise<void> {
  const source = join(sourceRoot, name);
  let info;
  try { info = await lstat(source); } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return;
    throw error;
  }
  if (info.isSymbolicLink()) throw new Error(`Refusing symlink in backup root: ${name}`);
  if (info.isFile()) {
    await copyFile(source, join(destinationRoot, name));
    return;
  }
  if (!info.isDirectory()) throw new Error(`Unsupported backup entry: ${name}`);
  for (const relativePath of await regularFilesUnder(source)) {
    const from = join(source, relativePath);
    const to = join(destinationRoot, name, relativePath);
    await mkdir(dirname(to), { recursive: true });
    await copyFile(from, to);
  }
}

/**
 * Library-relative paths of every managed file the snapshot database names.
 * A path the database places outside the library is not ours to copy; the
 * rebase that follows leaves it untouched, as relocation always has.
 */
async function snapshotReferencedMedia(snapshotDatabasePath: string, libraryDir: string): Promise<string[]> {
  const database = new Database(snapshotDatabasePath, { readonly: true, fileMustExist: true });
  let rows: Array<Record<string, unknown>>;
  try {
    rows = database.prepare(`SELECT ${MANAGED_ASSET_PATH_COLUMNS.join(", ")} FROM assets`).all();
  } finally {
    database.close();
  }
  const referenced = new Set<string>();
  for (const row of rows) {
    for (const column of MANAGED_ASSET_PATH_COLUMNS as readonly string[]) {
      const relativePath = await managedLibraryRelativePath(libraryDir, row[column]);
      if (relativePath) referenced.add(relativePath);
    }
  }
  return [...referenced].sort();
}

/**
 * Copy `assets/` as the snapshot sees it: the media files the snapshot
 * references, plus whatever else the library keeps there, minus the media
 * directories' unreferenced files and minus work in progress. A referenced
 * file that is gone by now (a permanent delete racing the backup) fails the
 * backup instead of yielding a database that points at a missing byte.
 */
async function copyAssetsForSnapshot(libraryDir: string, stagingDir: string, referencedMedia: string[]): Promise<void> {
  const assetsDir = join(libraryDir, ASSETS_ROOT);
  let info;
  try { info = await lstat(assetsDir); } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") throw error;
  }
  if (info) {
    if (info.isSymbolicLink() || !info.isDirectory()) throw new Error(`Refusing non-directory backup root: ${ASSETS_ROOT}`);
    const others = await regularFilesUnder(assetsDir, "", (relativePath) => {
      const segments = relativePath.split(sep);
      const name = segments[segments.length - 1];
      if (segments.length === 1 && name === IMPORT_STAGING_DIR) return true;
      if (name.startsWith(TRASH_PURGE_PREFIX)) return true;
      return segments.length === 2 && SNAPSHOT_SCOPED_MEDIA_DIRS.has(name);
    });
    for (const relativePath of others) {
      const to = join(stagingDir, ASSETS_ROOT, relativePath);
      await mkdir(dirname(to), { recursive: true });
      await copyFile(join(assetsDir, relativePath), to);
    }
  }
  const checkedDirectories = new Set<string>();
  for (const relativePath of referencedMedia) {
    // The tree walk above refuses symlinks; hold referenced files to the same
    // rule, including the directories that lead to them.
    const segments = relativePath.split(sep);
    for (let depth = 1; depth <= segments.length; depth += 1) {
      const partial = segments.slice(0, depth).join(sep);
      if (depth < segments.length && checkedDirectories.has(partial)) continue;
      const entry = await lstat(join(libraryDir, partial));
      if (entry.isSymbolicLink()) throw new Error(`Refusing symlink in backup tree: ${partial}`);
      if (depth < segments.length) checkedDirectories.add(partial);
      else if (!entry.isFile()) throw new Error(`Unsupported filesystem entry in backup tree: ${partial}`);
    }
    const to = join(stagingDir, relativePath);
    await mkdir(dirname(to), { recursive: true });
    await copyFile(join(libraryDir, relativePath), to);
  }
}

async function regularFilesUnder(root: string, prefix = "", skipDirectory?: (relativePath: string) => boolean): Promise<string[]> {
  const result: string[] = [];
  const entries = await readdir(join(root, prefix), { withFileTypes: true });
  for (const entry of entries) {
    if (entry.name === ".index.lock" || entry.name.endsWith(".tmp")) continue;
    const relativePath = prefix ? join(prefix, entry.name) : entry.name;
    if (entry.isDirectory() && skipDirectory?.(relativePath)) continue;
    const fullPath = join(root, relativePath);
    const info = await lstat(fullPath);
    if (info.isSymbolicLink()) throw new Error(`Refusing symlink in backup tree: ${relativePath}`);
    if (info.isDirectory()) result.push(...await regularFilesUnder(root, relativePath, skipDirectory));
    else if (info.isFile()) result.push(relativePath);
    else throw new Error(`Unsupported filesystem entry in backup tree: ${relativePath}`);
  }
  return result;
}

async function assertReferenceStoreQuiescent(libraryDir: string): Promise<void> {
  const root = join(libraryDir, "reference-attachments");
  let projects;
  try { projects = await readdir(root, { withFileTypes: true }); } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return;
    throw error;
  }
  for (const project of projects) {
    if (!project.isDirectory() || project.isSymbolicLink()) continue;
    try {
      const info = await lstat(join(root, project.name, ".index.lock"));
      if (info.isFile()) {
        throw new Error(`Reference attachments are being updated for project ${project.name}; retry the backup after capture finishes.`);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") throw error;
    }
  }
}

async function describeBackupFiles(root: string): Promise<BackupFile[]> {
  const relativePaths = await regularFilesUnder(root);
  const files: BackupFile[] = [];
  for (const relativePath of relativePaths.sort()) {
    if (relativePath === MANIFEST_NAME) continue;
    const path = join(root, relativePath);
    const info = await stat(path);
    files.push({ path: relativePath, size: info.size, sha256: await sha256File(path) });
  }
  return files;
}

async function verifyReferenceAttachments(libraryDir: string): Promise<void> {
  const root = join(libraryDir, "reference-attachments");
  let projects;
  try { projects = await readdir(root, { withFileTypes: true }); } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return;
    throw error;
  }
  for (const project of projects) {
    if (!project.isDirectory() || project.isSymbolicLink()) throw new Error("Invalid reference attachment project entry.");
    const projectRoot = join(root, project.name);
    let items: Array<Record<string, unknown>>;
    try { items = JSON.parse(await readFile(join(projectRoot, "index.json"), "utf8")); }
    catch (error) { throw new Error(`Reference attachment index is unreadable for ${project.name}: ${errorMessage(error)}`); }
    if (!Array.isArray(items)) throw new Error(`Reference attachment index is invalid for ${project.name}.`);
    for (const item of items) {
      const fileName = String(item?.file_name || "");
      if (!fileName || fileName.includes("/") || fileName.includes("\\")) throw new Error("Unsafe reference attachment filename.");
      const path = join(projectRoot, "files", fileName);
      const info = await lstat(path);
      if (!info.isFile() || info.isSymbolicLink()) throw new Error(`Reference attachment is missing: ${project.name}/${fileName}`);
      const expectedHash = String(item?.content_sha256 || "");
      if (expectedHash && await sha256File(path) !== expectedHash) throw new Error(`Reference attachment hash mismatch: ${project.name}/${fileName}`);
    }
  }
}

function safeBackupPath(root: string, relativePath: string): string {
  const clean = String(relativePath || "");
  if (!clean || clean.startsWith("/") || clean.includes("\0")) throw new Error("Unsafe backup manifest path.");
  const candidate = resolve(root, clean);
  if (candidate === root || !candidate.startsWith(`${root}${sep}`) || relative(root, candidate).startsWith("..")) {
    throw new Error("Unsafe backup manifest path.");
  }
  return candidate;
}

function resolveRequired(value: string, name: string): string {
  if (!String(value || "").trim()) throw new Error(`${name} is required.`);
  return resolve(value);
}

async function sha256File(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
