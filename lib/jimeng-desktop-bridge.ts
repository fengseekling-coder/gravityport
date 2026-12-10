import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, readFile, readdir, realpath, stat } from "node:fs/promises";
import type { Stats } from "node:fs";
import { basename, dirname, extname, isAbsolute, relative, resolve, sep } from "node:path";
import { pipeline } from "node:stream/promises";
import { PIXEL_HASH_VERSION, safePixelDigest } from "./image-pixel-hash.js";
import { resolveSourceLocations } from "./source-locations.js";
import { createDirectoryWatch, type WatchImpl } from "./directory-watch.js";
import { mapJimengReceiptKey, parseJimengReceiptKey, type JimengIdentity } from "./jimeng-desktop-identity.js";
import {
  createIngestLookup,
  ingestIntoLibrary,
  recordIngestOccurrence,
  type IngestAsset,
  type IngestStore,
} from "./library-ingest.mjs";

/**
 * Jimeng desktop auto-save channel.
 *
 * The desktop app records every work it saves into an account receipt
 * (`<userData>/local-outputs/<64 hex>.json`). The receipt is the only thing
 * this bridge reads on its own: it never scans the user's save folders. A
 * file in the save folder is read only when a receipt entry names it, and only
 * when it is a plain file whose size equals the receipt's `size`. The receipt
 * is never written. Dedupe, stacking and the deleted-stays-deleted lists run
 * through the shared ingest gate under the same identity the browser extension
 * uses (provider `jimeng`, source type `web-jimeng`).
 */

const IMAGE_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif", ".avif"]);
const VIDEO_EXTENSIONS = new Set([".mp4", ".mov", ".webm"]);
const RECEIPT_NAME = /^[a-f0-9]{64}\.json$/;
const SUPPORTED_RECEIPT_VERSION = 1;
const MAX_RECEIPT_BYTES = 64 * 1024 * 1024;
const DEFAULT_PROJECT_ID = "default";
const PROVIDER = "jimeng";
const SOURCE_TYPE = "web-jimeng";
const CAPTURE_CHANNEL = "jimeng-desktop";

type Json = Record<string, unknown>;
interface Store extends IngestStore { updateMetadata(projectId: string, assetId: string, metadata: Record<string, unknown>): Promise<IngestAsset>; }
interface BridgeStatus {
  registryDir: string; enabled: boolean; watching: boolean; polling: boolean; busy: boolean;
  lastScanAt: string | null; lastImportedAt: string | null; lastImportCount: number; totalImported: number; lastSkippedCount: number;
  lastError: string | null; lastErrorCode: string | null; lastErrorDir: string | null; lastWarning: string | null;
  /** Whether the app's receipt folder exists and an account in it uses auto-save; null before the first scan. */
  sourceFound: boolean | null;
  /** A receipt with a version this bridge does not know was found; nothing from it is read. */
  unsupportedVersion: boolean;
}
interface ReconcileResult {
  imported: unknown[]; skipped: Array<{ path: string; reason: string; error?: string }>; updated: string[]; candidates: number; warnings: string[];
  queued?: boolean; deferred?: number; sourceFound?: boolean; unsupportedVersion?: boolean; failure?: { error: unknown; dir: string } | null;
}
interface DeferredObservation { size: number; mtimeMs: number; firstSeenAt: number; }
interface ReceiptCache { size: number; mtimeMs: number; document: Json | null; unsupported: boolean; }
interface Bridge { start(): Promise<BridgeStatus>; stop(): Promise<void>; reconcile(): Promise<ReconcileResult>; scheduleReconcile(): void; status(): BridgeStatus; }
export interface JimengDesktopScanState {
  /** Receipt entries that reached a final outcome, keyed by receipt file and entry key; the value is the entry signature. */
  processed: Map<string, string>;
  deferred: Map<string, DeferredObservation>;
  receipts: Map<string, ReceiptCache>;
}

export function createJimengDesktopScanState(): JimengDesktopScanState {
  return { processed: new Map(), deferred: new Map(), receipts: new Map() };
}

export function createJimengDesktopBridge(options: { store?: Store; registryDir?: string; projectId?: string; debounceMs?: number; pollIntervalMs?: number; stableWindowMs?: number; nowMs?: () => number; signal?: AbortSignal; watchImpl?: WatchImpl; env?: NodeJS.ProcessEnv; } = {}): Bridge {
  const store = options.store;
  if (!store || typeof store.createAsset !== "function" || typeof store.listAssets !== "function") throw new Error("Jimeng desktop bridge requires a GravityPort store.");
  const { jimengDesktopDir: registryDir } = resolveSourceLocations({
    env: options.env || process.env,
    overrides: { jimengDesktopDir: options.registryDir },
  });
  const projectId = options.projectId || DEFAULT_PROJECT_ID;
  const debounceMs = options.debounceMs != null && Number.isFinite(options.debounceMs) ? Math.max(0, options.debounceMs) : 500;
  const pollIntervalMs = options.pollIntervalMs != null && Number.isFinite(options.pollIntervalMs) ? Math.max(250, options.pollIntervalMs) : 30000;
  const stableWindowMs = options.stableWindowMs != null && Number.isFinite(options.stableWindowMs) ? Math.max(0, options.stableWindowMs) : 2000;
  const nowMs = options.nowMs || Date.now;
  const scanState = createJimengDesktopScanState();
  // Only receipt rewrites matter; the app's delivery notes and temporary
  // files in the same folder churn on every save and must not trigger scans.
  const registryWatch = createDirectoryWatch(registryDir, (_event, filename) => {
    const name = filename == null ? "" : basename(String(filename));
    if (!name || RECEIPT_NAME.test(name)) scheduleReconcile();
  }, { watchImpl: options.watchImpl });
  let poller: ReturnType<typeof setInterval> | null = null; let timer: ReturnType<typeof setTimeout> | null = null; let stableRescanTimer: ReturnType<typeof setTimeout> | null = null;
  let enabled = false; let reconciling = false; let reconcileAgain = false;
  let activeReconcile: Promise<ReconcileResult> | null = null; let stopPromise: Promise<void> | null = null;
  const state: Omit<BridgeStatus, "watching" | "polling" | "busy"> = { registryDir, enabled: false, lastScanAt: null, lastImportedAt: null, lastImportCount: 0, totalImported: 0, lastSkippedCount: 0, lastError: null, lastErrorCode: null, lastErrorDir: null, lastWarning: null, sourceFound: null, unsupportedVersion: false };
  async function reconcile(): Promise<ReconcileResult> {
    if (!enabled) return emptyResult({ queued: true });
    if (reconciling) { reconcileAgain = true; return emptyResult({ queued: true }); }
    reconciling = true;
    const run = (async (): Promise<ReconcileResult> => {
      try {
        const result = await reconcileJimengDesktop({ store: store!, registryDir, projectId, scanState, stableWindowMs, nowMs, shouldContinue: () => enabled && !options.signal?.aborted });
        if ((result.deferred || 0) > 0) armStableRescan();
        state.lastScanAt = new Date().toISOString(); state.lastImportCount = result.imported.length; state.lastSkippedCount = result.skipped.length; state.totalImported += result.imported.length;
        if (typeof result.sourceFound === "boolean") state.sourceFound = result.sourceFound;
        state.unsupportedVersion = Boolean(result.unsupportedVersion);
        state.lastWarning = result.warnings?.length ? result.warnings.slice(0, 5).join("; ") : null;
        if (result.imported.length > 0) state.lastImportedAt = state.lastScanAt;
        if (result.failure) {
          state.lastError = result.failure.error instanceof Error ? result.failure.error.message : String(result.failure.error);
          state.lastErrorCode = lastErrorCodeOf(result.failure.error); state.lastErrorDir = result.failure.dir || null;
          throw result.failure.error;
        }
        state.lastError = null; state.lastErrorCode = null; state.lastErrorDir = null;
        return result;
      } catch (error) {
        if (!state.lastError) { state.lastScanAt = new Date().toISOString(); state.lastError = error instanceof Error ? error.message : String(error); state.lastErrorCode = lastErrorCodeOf(error); state.lastErrorDir = registryDir; }
        throw error;
      } finally { reconciling = false; activeReconcile = null; ensureWatchers(); if (reconcileAgain && enabled) { reconcileAgain = false; scheduleReconcile(); } else reconcileAgain = false; }
    })();
    activeReconcile = run;
    return run;
  }
  function scheduleReconcile(): void { if (!enabled) return; if (timer) clearTimeout(timer); timer = setTimeout(() => { timer = null; if (enabled) reconcile().catch(() => {}); }, debounceMs); }
  // A deferred file is rescanned about one stability window after it was first
  // seen, even when no fs event or poll fires in between.
  function armStableRescan(): void {
    if (stableWindowMs <= 0 || stableRescanTimer) return;
    stableRescanTimer = setTimeout(() => { stableRescanTimer = null; if (enabled) scheduleReconcile(); }, stableWindowMs);
  }
  async function start(): Promise<BridgeStatus> {
    if (enabled) return apiStatus();
    enabled = true;
    state.enabled = true;
    // The receipt folder belongs to the Jimeng app: the bridge never creates
    // it, so a machine without the app reports sourceFound:false.
    try { await reconcile(); } catch { /* reconcile() recorded lastError; the watcher and poller still start. */ }
    if (!enabled) return apiStatus();
    ensureWatchers();
    poller = setInterval(() => { if (enabled) reconcile().catch(() => {}); }, pollIntervalMs);
    return apiStatus();
  }
  function stop(): Promise<void> { if (stopPromise) return stopPromise; enabled = false; state.enabled = false; reconcileAgain = false; if (timer) clearTimeout(timer); timer = null; if (stableRescanTimer) clearTimeout(stableRescanTimer); stableRescanTimer = null; if (poller) clearInterval(poller); poller = null; registryWatch.close(); const currentReconcile = activeReconcile; stopPromise = Promise.resolve(currentReconcile).catch(() => {}).then(() => {}).finally(() => { stopPromise = null; }); return stopPromise; }
  function ensureWatchers(): void { if (!enabled) return; registryWatch.ensure(); }
  function apiStatus(): BridgeStatus { return { ...state, watching: registryWatch.watching, polling: Boolean(poller), busy: reconciling || reconcileAgain || Boolean(timer) }; }
  return { start, stop, reconcile, scheduleReconcile, status: apiStatus };
}

function emptyResult(extra: Partial<ReconcileResult> = {}): ReconcileResult {
  return { imported: [], skipped: [], updated: [], candidates: 0, warnings: [], ...extra };
}

interface ReceiptEntry { key: string; receiptFile: string; path: string; root: string; size: number; mediaKind: "image" | "video"; extension: string; mtimeMs: number | null; }

export async function reconcileJimengDesktop(options: { store: Store; registryDir: string; projectId?: string; scanState?: JimengDesktopScanState; stableWindowMs?: number; nowMs?: () => number; sha256FileImpl?: typeof sha256File; shouldContinue?: () => boolean; }): Promise<ReconcileResult> {
  const { store, projectId = DEFAULT_PROJECT_ID, sha256FileImpl = sha256File } = options;
  const scan = options.scanState || createJimengDesktopScanState();
  const stableWindowMs = options.stableWindowMs != null && Number.isFinite(options.stableWindowMs) ? Math.max(0, options.stableWindowMs) : 2000;
  const nowMs = options.nowMs || Date.now;
  const registryDir = resolve(options.registryDir);
  const result = emptyResult({ deferred: 0, sourceFound: false, unsupportedVersion: false, failure: null });

  let names: string[];
  try {
    names = (await readdir(registryDir, { withFileTypes: true })).filter((entry) => entry.isFile() && RECEIPT_NAME.test(entry.name)).map((entry) => entry.name).sort();
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT" || (error as NodeJS.ErrnoException)?.code === "ENOTDIR") { scan.processed.clear(); scan.deferred.clear(); scan.receipts.clear(); return result; }
    throw error;
  }
  for (const known of [...scan.receipts.keys()]) if (!names.includes(known)) scan.receipts.delete(known);

  const lookup = createIngestLookup(store, projectId, { sourcePathKeys: ["jimeng_desktop_path"] });
  const liveKeys = new Set<string>(); const liveDeferred = new Set<string>();
  const rememberFailure = (error: unknown, dir: string): void => { if (!result.failure) result.failure = { error, dir }; };
  let sourceFound = false;

  for (const name of names) {
    if (options.shouldContinue?.() === false) break;
    let receipt: ReceiptCache | null;
    try { receipt = await readReceipt(registryDir, name, scan.receipts, result.warnings); } catch (error) { rememberFailure(error, registryDir); continue; }
    if (!receipt) continue;
    if (receipt.unsupported) { result.unsupportedVersion = true; continue; }
    const document = receipt.document!;
    const files = isPlainObject(document.files) ? document.files : null;
    if (document.enabled === true || (files && Object.keys(files).length > 0)) sourceFound = true;
    if (!files) { if (document.files !== undefined) result.warnings.push(`${name.slice(0, 8)}: files is not an object`); continue; }
    const declaredRoots = declaredRootsOf(document);
    for (const [key, value] of Object.entries(files)) {
      if (options.shouldContinue?.() === false) break;
      const processedKey = `${name}\u0000${key}`;
      liveKeys.add(processedKey);
      const entry = receiptEntryOf(name, key, value);
      if (!entry) continue;
      // An entry's own root only bounds the file if the receipt declares it
      // as a save location (a root or a folder bound to a group); otherwise a
      // rewritten entry could name any folder on the machine.
      if (!declaredRoots.has(entry.root)) {
        result.skipped.push({ path: entry.path, reason: "undeclared-root" });
        continue;
      }
      const signature = `${entry.path}\u0000${entry.size}\u0000${entry.mtimeMs ?? ""}`;
      if (scan.processed.get(processedKey) === signature) continue;
      result.candidates += 1;
      const outcome = await processEntry(entry, document);
      if (outcome === "deferred") { result.deferred = (result.deferred || 0) + 1; liveDeferred.add(entry.path); }
      else if (outcome !== "retry") scan.processed.set(processedKey, signature);
    }
  }
  result.sourceFound = sourceFound;
  for (const path of [...scan.deferred.keys()]) if (!liveDeferred.has(path)) scan.deferred.delete(path);
  for (const processedKey of [...scan.processed.keys()]) if (!liveKeys.has(processedKey)) scan.processed.delete(processedKey);
  return result;

  // Returns "done" (final, remember it), "retry" (try again next scan) or "deferred" (waiting out the stability window).
  async function processEntry(entry: ReceiptEntry, document: Json): Promise<"done" | "retry" | "deferred"> {
    let linkStat: Stats;
    try { linkStat = await lstat(entry.path); } catch (error) {
      if (isMissing(error)) return "retry";
      if (isPermission(error)) { rememberFailure(error, dirname(entry.path)); return "retry"; }
      result.skipped.push({ path: entry.path, reason: "not-ready", error: errorText(error) }); return "retry";
    }
    if (linkStat.isSymbolicLink()) { result.skipped.push({ path: entry.path, reason: "symlink-rejected" }); return "done"; }
    if (!linkStat.isFile()) { result.skipped.push({ path: entry.path, reason: "not-a-file" }); return "done"; }
    // The receipt is written after the file lands, so a size that does not
    // match yet means a copy in progress (or a stale receipt): wait.
    if (linkStat.size !== entry.size || linkStat.size <= 0) { result.skipped.push({ path: entry.path, reason: "not-ready" }); return "retry"; }
    let rootReal: string; let fileReal: string;
    try { rootReal = await realpath(entry.root); fileReal = await realpath(entry.path); } catch (error) {
      if (isMissing(error)) return "retry";
      if (isPermission(error)) { rememberFailure(error, dirname(entry.path)); return "retry"; }
      result.skipped.push({ path: entry.path, reason: "not-ready", error: errorText(error) }); return "retry";
    }
    if (!isSafeChildPath(rootReal, fileReal)) { result.skipped.push({ path: entry.path, reason: "out-of-root" }); return "done"; }
    let fileStat: Stats;
    try { fileStat = await stat(fileReal); } catch (error) { if (isPermission(error)) rememberFailure(error, dirname(entry.path)); return "retry"; }
    if (!fileStat.isFile() || fileStat.size !== entry.size) { result.skipped.push({ path: entry.path, reason: "not-ready" }); return "retry"; }

    // Short stability window: the app falls back to copying in place on some
    // volumes, where the final name briefly holds a partial file.
    if (stableWindowMs > 0) {
      const observation = scan.deferred.get(entry.path);
      const unchanged = Boolean(observation && observation.size === fileStat.size && observation.mtimeMs === fileStat.mtimeMs);
      const stable = !observation
        ? nowMs() - fileStat.mtimeMs >= stableWindowMs
        : unchanged && nowMs() - observation.firstSeenAt >= stableWindowMs;
      if (!stable) {
        scan.deferred.set(entry.path, { size: fileStat.size, mtimeMs: fileStat.mtimeMs, firstSeenAt: observation && unchanged ? observation.firstSeenAt : nowMs() });
        result.skipped.push({ path: entry.path, reason: "not-ready" });
        return "deferred";
      }
      scan.deferred.delete(entry.path);
    }

    const identity = mapJimengReceiptKey(entry.key, { directoryPath: dirname(fileReal) });
    const providerAssetId = identity.providerAssetId;
    const logicalOutputId = providerAssetId ? `${projectId}\u001f${PROVIDER}\u001fasset:${providerAssetId}` : "";
    const capturedAt = new Date(nowMs()).toISOString();
    const occurrence = {
      provider: PROVIDER, type: SOURCE_TYPE, media_kind: entry.mediaKind, page_url: null,
      conversation_id: identity.conversationId, message_id: null, generation_context_id: identity.generationContextId,
      captured_at: capturedAt, capture_mode: "automatic", capture_channel: CAPTURE_CHANNEL, source_path: fileReal,
    };
    try {
      // An asset the library already holds under the same site id only gains
      // an occurrence; no byte is read, so a restart never re-hashes the
      // whole save folder.
      if (providerAssetId) {
        const known = await lookup.byProviderIdentity(PROVIDER, providerAssetId, logicalOutputId, entry.mediaKind);
        if (known) {
          await recordIngestOccurrence(store, known, occurrence);
          result.skipped.push({ path: fileReal, reason: "already-archived-same-identity" });
          return "done";
        }
      }
      let contentHash: string;
      try { contentHash = await sha256FileImpl(fileReal); } catch (error) {
        if (isPermission(error)) rememberFailure(error, dirname(entry.path));
        result.skipped.push({ path: fileReal, reason: "not-ready", error: errorText(error) }); return "retry";
      }
      // The receipt's own contentSha256 is never trusted: the store hashes the
      // bytes it actually copies.
      const pixelHash = entry.mediaKind === "image" ? await safePixelDigest(fileReal).catch(() => "") : "";
      const title = sessionTitleFor(document, identity, entry, fileReal);
      const mimeType = mimeTypeForExtension(entry.extension);
      const ingest = await ingestIntoLibrary(store, {
        projectId,
        identity: { provider: PROVIDER, providerAssetId: providerAssetId || "", logicalOutputId, mediaKind: entry.mediaKind, sourcePathKeys: ["jimeng_desktop_path"] },
        findExistingOrder: ["provider-identity", "content", "pixel"],
        contentHash,
        pixelHash,
        incomingOwner: `web:${PROVIDER}`,
        occurrence,
        prepareMedia: async () => ({
          fileName: basename(fileReal),
          assetInput: {
            projectId,
            imagePath: fileReal,
            asset: basename(fileReal),
            assetId: buildJimengDesktopAssetId(entry.mediaKind, providerAssetId || contentHash),
            prompt: "",
            skill: "Jimeng desktop auto-save",
            theme: "",
            tags: [PROVIDER, "auto-archived", ...(entry.mediaKind === "video" ? ["video"] : [])],
            created_at: new Date(fileStat.mtimeMs).toISOString(),
            sourceType: SOURCE_TYPE,
            business_fields: {
              auto_archived: true, capture_mode: "automatic", capture_channel: CAPTURE_CHANNEL, media_kind: entry.mediaKind,
              generation_context_id: identity.generationContextId, capture_context_id: identity.generationContextId,
              verification_level: "observed", is_reference: false, prompt_status: "not-available", file_bytes: fileStat.size, mime_type: mimeType,
            },
            source: {
              generation_tool: CAPTURE_CHANNEL, provider: PROVIDER, type: SOURCE_TYPE, media_kind: entry.mediaKind,
              capture_mode: "automatic", capture_channel: CAPTURE_CHANNEL, verification_level: "observed",
              provider_asset_id: providerAssetId, logical_output_id: logicalOutputId || null,
              conversation_id: identity.conversationId, generation_context_id: identity.generationContextId, capture_context_id: identity.generationContextId,
              capture_session_id: identity.conversationId ? `${PROVIDER}:${identity.conversationId}` : null,
              generation_session_id: identity.generationSessionId,
              ...(title ? { generation_session_title: title } : {}),
              prompt_status: "not-available", capture_occurrences: [occurrence], captured_at: capturedAt,
              jimeng_desktop_path: fileReal, jimeng_desktop_provider: identity.provider || null,
              content_sha256: contentHash, pixel_sha256: pixelHash || null, pixel_hash_version: pixelHash ? PIXEL_HASH_VERSION : null,
            },
          },
        }),
        retryAssetId: (input: Json) => `${String(input.assetId || "jimeng-desktop").slice(0, 140)}-${randomUUID().slice(0, 8)}`,
        trustedSourceRoots: [rootReal],
        ingestMode: "automatic",
      });
      if (ingest.status === "imported") { if (ingest.asset) lookup.remember(ingest.asset); result.imported.push(ingest.asset); }
      else result.skipped.push({ path: fileReal, reason: ingest.reason || "skipped" });
      return "done";
    } catch (error) {
      if (isPermission(error)) rememberFailure(error, dirname(entry.path));
      result.skipped.push({ path: fileReal, reason: "import-failed", error: errorText(error) });
      return "retry";
    }
  }
}

// The save locations a receipt declares: every root it has used (`roots`,
// including retired ones that still hold earlier saves) and every folder the
// user bound to a group (`groupBindings`).
function declaredRootsOf(document: Json): Set<string> {
  const declared = new Set<string>();
  const add = (value: unknown): void => {
    if (isPlainObject(value) && typeof value.path === "string" && isAbsolute(value.path)) declared.add(resolve(value.path));
  };
  if (Array.isArray(document.roots)) for (const root of document.roots) add(root);
  if (isPlainObject(document.groupBindings)) for (const binding of Object.values(document.groupBindings)) add(binding);
  return declared;
}

function receiptEntryOf(receiptFile: string, key: string, value: unknown): ReceiptEntry | null {
  if (!isPlainObject(value)) return null;
  if (value.removed === true) return null;
  const path = value.path; const root = value.root; const size = value.size;
  if (typeof path !== "string" || !isAbsolute(path) || typeof root !== "string" || !isAbsolute(root)) return null;
  if (typeof size !== "number" || !Number.isSafeInteger(size) || size <= 0) return null;
  const extension = extname(path).toLowerCase();
  const mediaKind = IMAGE_EXTENSIONS.has(extension) ? "image" : VIDEO_EXTENSIONS.has(extension) ? "video" : null;
  if (!mediaKind) return null;
  return { key, receiptFile, path: resolve(path), root: resolve(root), size, mediaKind, extension, mtimeMs: typeof value.mtimeMs === "number" ? value.mtimeMs : null };
}

async function readReceipt(registryDir: string, name: string, cache: Map<string, ReceiptCache>, warnings: string[]): Promise<ReceiptCache | null> {
  const filePath = resolve(registryDir, name);
  let linkStat: Stats;
  try { linkStat = await lstat(filePath); } catch (error) { if (isMissing(error)) return null; throw error; }
  if (linkStat.isSymbolicLink() || !linkStat.isFile()) { warnings.push(`${name.slice(0, 8)}: receipt is not a plain file`); return null; }
  if (linkStat.size > MAX_RECEIPT_BYTES) { warnings.push(`${name.slice(0, 8)}: receipt is too large`); return null; }
  const cached = cache.get(name);
  if (cached && cached.size === linkStat.size && cached.mtimeMs === linkStat.mtimeMs) return cached;
  let parsed: unknown;
  try { parsed = JSON.parse(await readFile(filePath, "utf8")); } catch (error) {
    if (isPermission(error)) throw error;
    // The app replaces receipts atomically, so unreadable JSON is a format
    // this bridge does not understand; keep what was read before.
    warnings.push(`${name.slice(0, 8)}: receipt is not readable JSON`);
    return cached || null;
  }
  const next: ReceiptCache = { size: linkStat.size, mtimeMs: linkStat.mtimeMs, document: null, unsupported: false };
  if (!isPlainObject(parsed) || parsed.version !== SUPPORTED_RECEIPT_VERSION) next.unsupported = true;
  else next.document = parsed;
  cache.set(name, next);
  return next;
}

// A canvas project keeps its title in the receipt's groups; the other
// per-session folders are named after the session. Flat scene folders
// (motion, marketing, short drama) hold several sessions and get no title.
function sessionTitleFor(document: Json, identity: JimengIdentity, entry: ReceiptEntry, fileReal: string): string {
  if (!identity.generationSessionId || identity.sharedSceneDirectory) return "";
  const fromGroups = identity.groupKey ? groupTitle(document, identity.provider, identity.groupKey, entry.root) : "";
  if (fromGroups) return fromGroups;
  if (identity.kind === "canvas" || identity.kind === "creation") return basename(dirname(fileReal)).slice(0, 80);
  return "";
}

function groupTitle(document: Json, provider: string, groupKey: string, root: string): string {
  const roots = Array.isArray(document.roots) ? document.roots : [];
  const rootIds = new Set(roots.filter((candidate): candidate is Json => isPlainObject(candidate) && typeof candidate.path === "string" && resolve(candidate.path) === root).map((candidate) => String(candidate.id)));
  let fallback = "";
  for (const collection of [document.groups, document.groupBindings]) {
    if (!isPlainObject(collection)) continue;
    for (const [key, value] of Object.entries(collection)) {
      const parsed = safeParse(key);
      if (!Array.isArray(parsed) || parsed[0] !== provider) continue;
      const group = parsed.length === 3 ? parsed[2] : parsed[1];
      if (String(group) !== groupKey) continue;
      const title = isPlainObject(value) && typeof value.title === "string" ? value.title.trim() : "";
      if (!title) continue;
      if (parsed.length === 3 && rootIds.has(String(parsed[1]))) return title;
      fallback ||= title;
    }
  }
  return fallback;
}

export function buildJimengDesktopAssetId(mediaKind: string, identity: string): string {
  return `jimeng-desktop-${mediaKind === "video" ? "video" : "image"}-${createHash("sha256").update(identity).digest("hex").slice(0, 16)}`;
}

function safeParse(text: string): unknown { try { return JSON.parse(text); } catch { return undefined; } }
function isPlainObject(value: unknown): value is Json { return Boolean(value) && typeof value === "object" && !Array.isArray(value); }
function isMissing(error: unknown): boolean { const code = (error as NodeJS.ErrnoException)?.code; return code === "ENOENT" || code === "ENOTDIR"; }
function isPermission(error: unknown): boolean { const code = (error as NodeJS.ErrnoException)?.code; return code === "EACCES" || code === "EPERM"; }
function errorText(error: unknown): string { return error instanceof Error ? error.message : String(error); }
function lastErrorCodeOf(error: unknown): string | null { const code = (error as NodeJS.ErrnoException | undefined)?.code; return typeof code === "string" && code ? code : null; }
function mimeTypeForExtension(ext: string): string { return ({ ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp", ".gif": "image/gif", ".avif": "image/avif", ".mp4": "video/mp4", ".mov": "video/quicktime", ".webm": "video/webm" } as Record<string, string>)[ext] || "application/octet-stream"; }
export async function sha256File(filePath: string): Promise<string> { const hash = createHash("sha256"); await pipeline(createReadStream(filePath), hash); return hash.digest("hex"); }
function isSafeChildPath(parent: string, child: string): boolean { const p = relative(resolve(parent), resolve(child)); return Boolean(p) && !p.startsWith("..") && !p.includes(`..${sep}`) && !isAbsolute(p); }
export const __test = { parseJimengReceiptKey, receiptEntryOf, groupTitle, isSafeChildPath, declaredRootsOf, RECEIPT_NAME };
