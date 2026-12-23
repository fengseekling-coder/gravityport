import { createServer } from "node:http";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, extname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { createAssetStore, mimeTypeForFile, SUPPORTED_MEDIA_EXTENSIONS } from "./asset-store.mjs";
import { createChatgptDesktopSync } from "./chatgpt-desktop-sync.mjs";
import { createCodexImageBridge } from "./codex-image-bridge.js";
import { createCowartBridgeManager } from "./cowart-bridge-manager.js";
import { createCowartCanvasDiscovery } from "./cowart-canvas-discovery.js";
import { createCowartProjectRegistry } from "./cowart-project-registry.js";
import { createGrokMediaBridge } from "./grok-media-bridge.js";
import { createJimengDesktopBridge } from "./jimeng-desktop-bridge.js";
import { isWebCaptureApiPath, WEB_CAPTURE_PAIR_POLL_PATTERN } from "./api/bridge-routes.mjs";
import {
  isAllowedFetchMetadata,
  isAllowedIngestOrigin,
  isAllowedLocalOrigin,
  isApprovedExtensionOrigin,
  isAuthorizedMosaClientRequest,
  mosaClientTokenFingerprint,
  normalizeMosaClientToken,
  parseAllowedIngestOrigins,
  requiresMosaClientToken,
} from "./server-security.js";
import { createDerivativeWorker } from "./derivative-worker.js";
import { createSqliteReadWorker } from "./sqlite-read-worker.mjs";
import { installDiagnosticLog } from "./diagnostic-log.mjs";
import { getBuildIdentity } from "./build-identity.mjs";
import { acquireMosaRuntimeLock } from "./runtime-lock.js";
import { cleanupWebCaptureTemp, createWebCaptureIngest } from "./web-capture-ingest.js";
import { createWebCapturePairRequests } from "./web-capture-pair-requests.mjs";
import { createLiveDeletionRequests } from "./live-deletion-requests.mjs";
import { handleLiveDeletionRoute } from "./api/live-deletion-routes.mjs";
import { handleApiRequest } from "./api-routes.mjs";
import { pipeStreamToResponse, sendJson } from "./http-response.mjs";
import { cleanupOrphanStagedFiles, importStagingDir } from "./import-staging.mjs";
import { createLibraryChangeStream } from "./library-change-stream.mjs";
import { ensureLibraryId, libraryDigest } from "./library-identity.mjs";
import { DEFAULT_MOSA_PORT, MOSA_RESERVED_PRODUCTION_PORTS, normalizeMosaPort } from "./runtime-defaults.mjs";
import { parseDisabledBridges } from "./runtime-bridges.mjs";
import { validateRuntimeIsolation } from "./runtime-isolation-guard.mjs";
import { LIBRARY_DATABASE_FILE, defaultLibraryDir, legacyDefaultLibraryDir, resolveBackgroundLibraryDir, resolveLibraryLocation } from "./library-location.mjs";
import { resolveSourceLocations } from "./source-locations.js";
import { assertNoHostSourcesUnderTest } from "./test-host-source-guard.mjs";
import { readGravityPortEnv } from "./env-aliases.mjs";
import { createPinterestClient } from "./pinterest/client.mjs";

const moduleDir = resolve(fileURLToPath(new URL(".", import.meta.url)));
const CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "base-uri 'none'",
  "object-src 'none'",
  "frame-ancestors 'none'",
  "form-action 'self'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' blob: https://i.pinimg.com",
  // Pinterest video Pins play straight from Pinterest's video CDN in a native
  // <video> (no fetch, so connect-src stays closed). Same host list as
  // PINTEREST_VIDEO_HOSTS in lib/pinterest/client.mjs.
  "media-src 'self' blob: https://v1.pinimg.com",
  // Pinterest's official player for one Pin (the viewer's sandboxed iframe), used
  // when Pinterest supplies no playable address. Nothing else may be framed.
  "frame-src https://assets.pinterest.com/ext/embed.html",
  "connect-src 'self'",
].join("; ");
let managerDir;
let cowartProjectDir;
let projectRoot;
let port;
let libraryDir;
let codexImagesDir;
let codexSessionsDir;
let cowartCanvasDir;
let cowartRegistryPath;
let grokSessionsDir;
let jimengDesktopDir;
let webCaptureOrigins;
let runtimeLock;
let store;
let cowartProjectRegistry;
let cowartBridge;
let codexBridge;
let chatgptDesktopSync;
let grokBridge;
let jimengDesktopBridge;
let webCaptureIngest;
let webCapturePairingEnabled;
let webCapturePairRequests;
// Task 385 — the .live/ protocol instance, its 1 s poll timer and the last
// pending-set fingerprint the poll pushed to the UI (SSE fires only on change).
let liveDeletionRequests = null;
let liveDeletionPollTimer = null;
let liveDeletionPendingKey = "";
let managedExtension;
let cowartCanvasDiscovery;
let derivativeWorker;
// Task roworker: the resident read worker (lib/sqlite-read-worker.mjs) for
// SQLite libraries; null for JSON libraries or when switched off.
let readWorker = null;
let libraryChangeStream;
let trashPurgeTimer = null;
let trashPurgeNow = null;
let appDir;
let runtimeBuildIdentity = null;
// BUG-01 fix: exact import staging root trusted for the desktop shell's
// staged imports; null outside Electron so the default boundary is unchanged.
let importStagingRoot = null;
let server;
// Task 312 rework 1: the side listener on [::1] (same port, same handler as
// `server`) and its tri-state, "bound" | "unavailable" | "taken"; null until a
// listen attempt settles. Read through getIpv6LoopbackState() and handed to
// beginConnect via apiContext.
let ipv6Server = null;
let ipv6ListenState = null;
let activeRuntime = null;
let shutdownPromise = null;
let startupInProgress = false;
let bridgeStartupTask = null;
let cancelBridgeStartup = null;
let bridgeAbortController = null;
let maintenanceStartTimer = null;
// Task 383: stop handle for the slow medium-backfill scheduler (below);
// cleanupRuntime() invokes and clears it, the scheduler itself checks
// shutdownPromise on every tick.
let mediumBackfillStop = null;
const DEFAULT_BRIDGE_START_DELAY_MS = 1000;
const DEFAULT_MAINTENANCE_START_DELAY_MS = 1800;
const DEFAULT_MEDIUM_BACKFILL_INTERVAL_MS = 20 * 1000;
const DEFAULT_MEDIUM_BACKFILL_BATCH_LIMIT = 8;
// Maintenance barrier: settles once the post-listen historical orphan
// derivative sweep is done and the derivative worker may start. Shutdown
// awaits it before closing resources. The sweep and the startup scan yield
// to the event loop between pages, so shutdown aborts their signal first and
// the wait only spans the page in flight (the next launch redoes both).
let derivativeMaintenanceSettled = null;
let derivativeMaintenanceAbort = null;
// Task 347 (rule 27): barrier for the store's startDeferredMaintenance()
// chain (post-upgrade verification, derived-column re-derivations, one-time
// repairs). Shutdown awaits it too, so a repair batch never commits against
// a closing database. Rework 1: shutdown aborts the chain's signal FIRST, so
// the wait only spans the batch in flight (the verify worker is terminated)
// — a slow background sweep can no longer hang exit for minutes and lose the
// update handoff's 5-second takeover window.
let deferredMaintenanceSettled = null;
let deferredMaintenanceAbort = null;
let actualUserData = null;
let clientToken = "";
let libraryIdentityDigest = "";
let pinterest = null;

/**
 * Starts the HTTP server, bridge watchers, and derivative worker without
 * installing process signal handlers. CLI and desktop hosts own their own
 * shutdown policy through the returned stop function.
 */
export async function startMosaRuntime(options = {}) {
  if (activeRuntime || startupInProgress) {
    throw new Error("A GravityPort runtime is already active in this process.");
  }

  const env = options.env || process.env;
  // Feedback diagnostics (task 158): the ring buffer covers this service
  // process for its whole lifetime; installing is idempotent, so repeated
  // start/stop cycles in one process keep a single wrapper.
  installDiagnosticLog();
  // The isolation context resolved by the desktop shell (or the web server
  // CLI) carries the QA parameters through every layer; it wins over loose
  // per-call options so the same verified values reach the guard here.
  const isolation = options.isolationContext || {};
  managerDir = resolve(options.managerDir || join(moduleDir, ".."));
  cowartProjectDir = resolve(options.cowartProjectDir || managerDir);
  projectRoot = resolve(options.projectRoot || env.MOSA_PROJECT_DIR || join(managerDir, ".."));
  port = normalizeMosaPort(options.port ?? env.MOSA_PORT ?? DEFAULT_MOSA_PORT, { allowZero: true });
  // `libraryDir` always exists (resolved through the shared library-location
  // rules, so an untouched machine keeps ~/MOSA Library and only a machine
  // without any library defaults to the new ~/GravityPort Library) so SQLite
  // detection, the runtime lock, and health reporting keep working.
  // `explicitLibraryDir` records whether the caller actually configured a
  // location; the JSON store must only reroot its assets away from
  // managerDir/assets when this is set.
  const explicitLibraryDir = options.libraryDir || readGravityPortEnv(env, "GRAVITYPORT_LIBRARY_DIR") || null;
  // The background supervisor starts this runtime with MOSA_BACKGROUND_RUNTIME=1
  // (see scripts/macos-web-capture-supervisor.mjs): it may attach to an existing
  // library only, and never creates one. The desktop App never sets it.
  libraryDir = env.MOSA_BACKGROUND_RUNTIME === "1"
    ? resolveBackgroundLibraryDir({ homeDir: homedir(), envLibraryDir: explicitLibraryDir })
    : explicitLibraryDir
      ? resolve(explicitLibraryDir)
      : resolveLibraryLocation({ homeDir: homedir() }).libraryDir;
  let codexThreadHistoryDir;
  ({ codexImagesDir, codexSessionsDir, codexThreadHistoryDir, cowartCanvasDir, cowartRegistryPath, grokSessionsDir, jimengDesktopDir } = resolveSourceLocations({
    env,
    // A QA/test run that names no Jimeng receipt folder gets an inert one,
    // never the real app-data folder (lib/source-locations.ts).
    isolatedRun: isQaRunFlag(isolation.qaRun ?? options.qaRun ?? env.MOSA_QA_RUN),
    overrides: {
      codexImagesDir: options.codexImagesDir,
      codexSessionsDir: options.codexSessionsDir,
      codexThreadHistoryDir: options.codexThreadHistoryDir,
      cowartCanvasDir: options.cowartCanvasDir,
      cowartRegistryPath: options.cowartRegistryPath,
      grokSessionsDir: options.grokSessionsDir,
      jimengDesktopDir: options.jimengDesktopDir,
    },
  }));
  // No-op outside `npm test`; inside it, refuse to start against the real
  // ~/.codex / ~/.grok before any lock, watcher, or registry touches them.
  assertNoHostSourcesUnderTest({
    env,
    sources: { codexImagesDir, codexSessionsDir, codexThreadHistoryDir, cowartCanvasDir, cowartRegistryPath, grokSessionsDir, jimengDesktopDir },
  });
  webCaptureOrigins = parseAllowedIngestOrigins(options.webCaptureOrigins || readGravityPortEnv(env, "GRAVITYPORT_WEB_CAPTURE_ORIGINS"));
  // Desktop enables silent pairing for the fixed allowlisted extension origins.
  // Headless/source runtimes remain disabled unless the owning process opts in.
  webCapturePairingEnabled = options.webCapturePairingEnabled === true;
  managedExtension = options.managedExtension && typeof options.managedExtension.read === "function" ? options.managedExtension : null;
  clientToken = normalizeMosaClientToken(options.clientToken || env.MOSA_CLIENT_TOKEN || randomBytes(32).toString("base64url"));
  // Web runtime serves the built GravityPort React UI by default.
  appDir = resolve(options.appDir || join(managerDir, "web", "gravityport", "dist"));
  // Freeze the identity of the code/UI pair this process started with. Static
  // assets are deliberately read from disk on every request, so without this
  // snapshot a long-lived old runtime could read a newly-written
  // build-identity.json later and falsely report itself as the new build.
  runtimeBuildIdentity = Object.freeze({ ...getBuildIdentity(appDir) });
  importStagingRoot = options.importStagingRoot ? resolve(options.importStagingRoot) : null;
  // `disabledBridges` is validated through the shared helper so the server CLI
  // and the desktop shell can never silently accept an unknown bridge name. An
  // explicit array wins over the GRAVITYPORT_DISABLE_BRIDGES environment variable.
  const disabledBridges = parseDisabledBridges({
    explicit: options.disabledBridges,
    env,
  });
  const disabledBridgeSet = new Set(disabledBridges);
  const isBridgeEnabled = (name) => !disabledBridgeSet.has(name);
  shutdownPromise = null;
  startupInProgress = true;

  // ---- Runtime isolation guard: fail closed before any production write ----
  const guard = validateRuntimeIsolation({
    libraryDir: explicitLibraryDir,
    port,
    runtimeMode: isolation.runtimeMode ?? options.runtimeMode ?? env.MOSA_RUNTIME_MODE,
    qaRun: isolation.qaRun ?? options.qaRun ?? env.MOSA_QA_RUN,
    userData: isolation.expectedUserData ?? options.userData ?? env.MOSA_USER_DATA,
    actualUserData: isolation.actualUserData ?? options.actualUserData,
    argv: isolation.argv ?? options.argv ?? process.argv,
    defaultUserData: isolation.productionDefaultUserData,
    runtimeKind: isolation.runtimeKind,
    productionLibraryDir: [legacyDefaultLibraryDir(homedir()), defaultLibraryDir(homedir())],
    productionPorts: MOSA_RESERVED_PRODUCTION_PORTS,
  });
  if (!guard.ok) {
    const err = new Error(`ISOLATION_GUARD_REJECTED: ${guard.field} ${guard.reason}`);
    err.code = "ERR_ISOLATION_GUARD";
    err.field = guard.field;
    startupInProgress = false;
    throw err;
  }

  actualUserData = isolation.actualUserData ?? options.actualUserData ?? env.MOSA_USER_DATA ?? null;

  try {
    runtimeLock = await acquireMosaRuntimeLock({ libraryDir });
    bridgeAbortController = new AbortController();
    store = createAssetStore({
      projectRoot,
      managerDir,
      libraryDir,
      explicitLibraryDir: explicitLibraryDir ? resolve(explicitLibraryDir) : null,
      assetsRoot: options.assetsRoot,
      generatedImagesDir: options.generatedImagesDir,
      codexImagesDir,
      cowartCanvasDir,
    });
    readWorker = startReadWorker(store, { enabled: options.readWorker, env });
    libraryChangeStream = createLibraryChangeStream({
      store,
      isLibraryAvailable: () => existsSync(libraryDir) && existsSync(join(libraryDir, LIBRARY_DATABASE_FILE)),
    });
    // Browser/manual uploads use a server-owned staging directory below the
    // library assets root. Sweep only stale plain files there so cancelled or
    // interrupted imports cannot accumulate indefinitely.
    cleanupOrphanStagedFiles(importStagingDir(store.assetsRoot)).catch((error) => {
      console.warn(`[MOSA] browser import-staging orphan sweep failed: ${error?.message || error}`);
    });

    // Pinterest client: only create if actualUserData is available.
    if (actualUserData) {
      try {
        pinterest = createPinterestClient({ userDataDir: actualUserData });
      } catch (error) {
        pinterest = null;
        console.warn(`[MOSA] Pinterest client disabled: ${error?.message || error}`);
      }
    }

    cowartProjectRegistry = createCowartProjectRegistry({
    managerDir: cowartProjectDir,
    registryPath: cowartRegistryPath,
  });
  cowartBridge = createCowartBridgeManager({
    store,
    registry: cowartProjectRegistry,
    managerDir: cowartProjectDir,
    canvasDir: store.cowartCanvasDir,
  });
  codexBridge = createCodexImageBridge({
    store,
    imagesDir: store.codexImagesDir,
    sessionsDir: codexSessionsDir,
    // Resolved with the runtime env above so CODEX_HOME / CODEX_THREAD_HISTORY_DIR
    // move thread history together with the sessions it annotates.
    threadHistoryDir: codexThreadHistoryDir,
    signal: bridgeAbortController.signal,
  });
  grokBridge = createGrokMediaBridge({
    store,
    sessionsDir: grokSessionsDir,
    signal: bridgeAbortController.signal,
  });
  jimengDesktopBridge = createJimengDesktopBridge({
    store,
    registryDir: jimengDesktopDir,
    signal: bridgeAbortController.signal,
  });
  // The ChatGPT desktop app shares the Codex home; its chats are captured by
  // the paired browser extension, so this only tracks which ones to open.
  chatgptDesktopSync = createChatgptDesktopSync({
    globalStatePath: join(dirname(codexSessionsDir), ".codex-global-state.json"),
    statePath: join(store.libraryDir || libraryDir, ".chatgpt-desktop-sync.json"),
  });
  webCaptureIngest = createWebCaptureIngest({
    store,
    libraryDir,
    token: options.webCaptureToken || readGravityPortEnv(env, "GRAVITYPORT_WEB_CAPTURE_TOKEN"),
    allowedOrigins: webCaptureOrigins,
    onLibraryChange: (projectId) => libraryChangeStream?.checkNow?.(projectId),
  });
  // Task 333 — pending pairing requests live in this process's memory. The
  // App window (whether it owns the service or the background runtime does)
  // reaches the same table over HTTP; the change stream only signals the UI
  // to refetch, so a no-window runtime needs no callback into the shell.
  webCapturePairRequests = createWebCapturePairRequests({
    getToken: () => String(webCaptureIngest?.token || ""),
    onChange: () => libraryChangeStream?.notifyPairRequests?.(),
  });
  // Task 385 — the .live/ delete-confirmation protocol. Files live under the
  // library directory so the MCP server process (a different process sharing
  // the same library) can read and write them; the 1 s poll below only runs
  // while this process's own viewer record is fresh (nobody is watching → no
  // polling), and stops with the runtime.
  liveDeletionRequests = createLiveDeletionRequests({ libraryDir });
  liveDeletionPendingKey = "";
  if (liveDeletionPollTimer) clearInterval(liveDeletionPollTimer);
  liveDeletionPollTimer = setInterval(() => {
    void liveDeletionPollTick();
  }, 1000);
  cleanupWebCaptureTemp(webCaptureIngest.tempRoot).catch((error) => {
    console.warn(`[MOSA] web-capture temp orphan sweep failed: ${error?.message || error}`);
  });
  if (typeof store.purgeExpiredTrash === "function") {
    const purgeStore = store;
    const purgeIngest = webCaptureIngest;
    let purgeTrashInFlight = null;
    const purgeTrash = () => {
      if (purgeTrashInFlight) return purgeTrashInFlight;
      purgeTrashInFlight = (async () => {
        await cleanupWebCaptureTemp(purgeIngest.tempRoot).catch((error) => {
          console.warn(`[MOSA] web-capture temp orphan sweep failed: ${error?.message || error}`);
        });
        if (typeof purgeStore.cleanupPermanentDeletionStaging === "function") {
          const staged = await purgeStore.cleanupPermanentDeletionStaging();
          if (staged?.failed) console.warn(`[MOSA] permanent-delete staging recovery deferred ${staged.failed} transaction(s).`);
        }
        let cursor = null;
        let removed = 0;
        let failed = 0;
        const changedProjects = new Set();
        do {
          const result = await purgeStore.purgeExpiredTrash({ cursor });
          removed += Number(result?.removed || 0);
          failed += Number(result?.failed || 0);
          for (const projectId of result?.projects || []) changedProjects.add(projectId);
          cursor = result?.nextCursor || null;
          // Yield between bounded database/file-system batches so a large
          // expired backlog never monopolizes the runtime event loop.
          if (cursor) await new Promise((resolveYield) => setImmediate(resolveYield));
        } while (cursor);
        if (failed) console.warn(`[MOSA] trash purge deferred ${failed} busy item(s); they will be retried.`);
        if (removed && typeof purgeIngest?.pruneReferences === "function" && typeof purgeStore.listReferencedAttachmentIds === "function") {
          for (const projectId of changedProjects) {
            const referencedIds = await purgeStore.listReferencedAttachmentIds(projectId);
            await purgeIngest.pruneReferences(projectId, referencedIds);
          }
        }
        return { removed, failed, projects: [...changedProjects] };
      })().finally(() => { purgeTrashInFlight = null; });
      return purgeTrashInFlight;
    };
    trashPurgeNow = purgeTrash;
    trashPurgeTimer = setInterval(() => {
      void purgeTrash().catch((error) => console.warn(`[MOSA] trash purge failed: ${error?.message || error}`));
    }, 60 * 60 * 1000);
    trashPurgeTimer.unref?.();
  }
  cowartCanvasDiscovery = createCowartCanvasDiscovery({
    sessionsDir: codexSessionsDir,
    managerDir: cowartProjectDir,
    dedicatedCanvasDir: store.cowartCanvasDir,
    knownProjectDirs: () => cowartBridge.sources().map((source) => source.projectDir),
    onDiscover: ({ projectDir }) => cowartBridge.addProject({ projectDir }),
    signal: bridgeAbortController.signal,
  });
  const isLibraryAvailable = () => existsSync(libraryDir) && existsSync(join(libraryDir, LIBRARY_DATABASE_FILE));
  derivativeWorker = createDerivativeWorker({ store, isLibraryAvailable });

  await store.ensureProject("default");
  // Task 314: the library identity lives inside the library, so relocation
  // carries it along while a plain copy stays distinguishable by path. The
  // digest (never the path) is what /api/health publishes. A failure must not
  // take the runtime down: health then answers with an empty digest and the
  // desktop falls back to treating the service as unmatchable, which is the
  // conservative direction.
  try {
    const identityLibraryDir = store?.libraryDir || (store?.assetsRoot ? dirname(store.assetsRoot) : libraryDir);
    libraryIdentityDigest = libraryDigest(await ensureLibraryId(identityLibraryDir), identityLibraryDir);
  } catch (error) {
    libraryIdentityDigest = "";
    console.warn(`[MOSA] library identity unavailable; /api/health will omit the digest: ${error?.message || error}`);
  }
  // The derivative worker is started by startDerivativeMaintenance() once the
  // runtime is listening and the historical orphan sweep has settled, so
  // generation can never race the sweep's unreferenced-file check.
  server = createServer(handleRuntimeRequest);
  await listen(server, port);
  const boundPort = boundPortFor(server, port);
  // Task 312 rework 1: bind the same handler on [::1] at the same port, so a
  // browser that resolves "localhost" to ::1 lands on this process instead of
  // a squatter. The tri-state is settled before startMosaRuntime resolves.
  await startIpv6LoopbackListener(boundPort);
  const runtime = {
    url: `http://127.0.0.1:${boundPort}`,
    port: boundPort,
    libraryDir,
    storage: store?.storageKind || "json",
    productVersion: runtimeBuildIdentity?.productVersion,
    gitSha: runtimeBuildIdentity?.gitSha,
    uiFingerprint: runtimeBuildIdentity?.uiFingerprint,
    runtimeFingerprint: runtimeBuildIdentity?.runtimeFingerprint,
    distribution: runtimeBuildIdentity?.distribution,
    clientToken,
    stop: shutdown,
  };
  activeRuntime = runtime;
  scheduleBridgeStartup({
    isBridgeEnabled,
    delayMs: options.bridgeStartupDelayMs,
    gate: options.bridgeStartupGate,
  });
  // Managed-file cleanup and historical orphan derivative reclamation are
  // maintenance, not a prerequisite for serving the library: both start only
  // after the runtime is listening so large/external libraries cannot turn
  // directory enumeration into startup latency, and neither may fail startup.
  schedulePostListenMaintenance(options.maintenanceStartDelayMs);
  server.once("error", (error) => {
    console.error(error);
    // shutdown() rejects when cleanup fails (AggregateError from store/lock
    // release); fire-and-forget here would otherwise become an unhandled
    // rejection and kill the process mid-teardown.
    void shutdown().catch((cleanupError) => {
      console.warn(`[MOSA] runtime cleanup after server error failed: ${cleanupError?.message || cleanupError}`);
    });
  });
  return runtime;
  } catch (error) {
    await cleanupRuntime();
    throw error;
  } finally {
    startupInProgress = false;
  }
}

// The one request handler shared by the 127.0.0.1 listener and the [::1] side
// listener (task 312 rework 1): both transports run the identical audited
// pipeline — Host check, CORS, fetch-metadata gate, client token — so a
// browser that resolves "localhost" to ::1 serves exactly what 127.0.0.1
// serves.
async function handleRuntimeRequest(req, res) {
  try {
    if (shutdownPromise) {
      res.setHeader("Connection", "close");
      sendJson(res, 503, { error: "GravityPort runtime is shutting down.", code: "RUNTIME_SHUTTING_DOWN" });
      return;
    }
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
    res.setHeader("Content-Security-Policy", CONTENT_SECURITY_POLICY);
    // Requests the app's pages make to Pinterest's CDNs (Pin images, video
    // and its range requests) carry no Referer, so the local port never
    // leaves the machine. Nothing on this server reads Referer, and the
    // Origin checks below are unaffected: the page's API calls are CORS-mode
    // fetch/EventSource requests, which keep their Origin under this policy.
    res.setHeader("Referrer-Policy", "no-referrer");

    const activePort = boundPortFor(server, port);
    // DNS-rebinding guard (task 314): the Host HEADER is validated directly —
    // not the hostname parsed out of the request line. With absolute-form
    // request lines (`GET http://host/path`) a forged Host header previously
    // escaped the check, so both must now name a loopback host on the actual
    // bound port. The origin checks below only protect cross-origin requests,
    // but a rebinding page is "same-origin" to this loopback service and sends
    // no Origin header at all; the Host header is the last line of defense.
    if (!isAllowedLoopbackHostHeader(req.headers.host, activePort)) {
      sendJson(res, 403, { error: "Forbidden host.", code: "FORBIDDEN_HOST" });
      return;
    }
    let url;
    try {
      url = new URL(req.url, `http://127.0.0.1:${activePort}`);
    } catch (error) {
      if (error instanceof URIError) throw error;
      sendJson(res, 400, { error: "Malformed request target.", code: "MALFORMED_REQUEST_TARGET" });
      return;
    }
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(String(req.url || ""))) {
      // Absolute-form target: the request line's own authority is untrusted
      // and must satisfy the same loopback + bound-port rule as Host.
      const absoluteHost = url.hostname.toLowerCase();
      const absolutePort = url.port ? Number(url.port) : 0;
      const absoluteLoopback = absoluteHost === "127.0.0.1" || absoluteHost === "localhost" || absoluteHost === "::1";
      if (!absoluteLoopback || (absolutePort !== 0 && absolutePort !== activePort)) {
        sendJson(res, 403, { error: "Forbidden host.", code: "FORBIDDEN_HOST" });
        return;
      }
    }
    // Task 333: pairing (POST /pair), its per-request poll (GET /pair/<id>)
    // and the service-identity challenge stay on the strict extension-origin
    // rule — an approved extension Origin only, never an implicit local page.
    const isWebCapturePairRoute = url.pathname === "/api/web-capture/pair"
      || WEB_CAPTURE_PAIR_POLL_PATTERN.test(url.pathname)
      || url.pathname === "/api/web-capture/identity";
    const isWebCaptureHealthRoute = url.pathname === "/api/health" && isApprovedExtensionOrigin(req.headers.origin, webCaptureOrigins);
    const isWebCaptureRoute = isWebCapturePairRoute || isWebCaptureHealthRoute || isWebCaptureApiPath(url.pathname);

    // Fetch Metadata gate (task 319): refuse same-site and cross-tagged
    // browser requests (another loopback port counts as same-site to the
    // browser). Web Capture routes keep their own Origin + bearer boundary
    // and are exempt here.
    if (!isWebCaptureRoute && !isAllowedFetchMetadata({
      method: req.method,
      pathname: url.pathname,
      site: req.headers["sec-fetch-site"],
      mode: req.headers["sec-fetch-mode"],
      dest: req.headers["sec-fetch-dest"],
      origin: req.headers.origin,
      port: activePort,
    })) {
      sendJson(res, 403, { error: "Cross-site requests are not allowed.", code: "CROSS_SITE_REQUEST" });
      return;
    }

    if (isWebCaptureRoute) {
      const originAllowed = isWebCapturePairRoute || isWebCaptureHealthRoute
        ? isApprovedExtensionOrigin(req.headers.origin, webCaptureOrigins)
        : isAllowedIngestOrigin(req.headers.origin, activePort, webCaptureOrigins);
      if (!originAllowed) {
        sendJson(res, 403, { error: "Cross-origin requests are not allowed.", code: "CROSS_SITE_REQUEST" });
        return;
      }
      if (req.headers.origin) {
        res.setHeader("Access-Control-Allow-Origin", req.headers.origin);
        res.setHeader("Cross-Origin-Resource-Policy", "cross-origin");
        res.setHeader("Vary", "Origin");
      }
    } else if (!isAllowedLocalOrigin(req.headers.origin, activePort)) {
      sendJson(res, 403, { error: "Cross-origin requests are not allowed.", code: "CROSS_SITE_REQUEST" });
      return;
    }

    // Web-capture allows chrome-extension preflight; other routes stay same-origin only.
    if (req.method === "OPTIONS") {
      const webCapturePreflightAllowed = isWebCapturePairRoute || isWebCaptureHealthRoute
        ? isApprovedExtensionOrigin(req.headers.origin, webCaptureOrigins)
        : isAllowedIngestOrigin(req.headers.origin, activePort, webCaptureOrigins);
      if (isWebCaptureRoute && webCapturePreflightAllowed) {
        res.statusCode = 204;
        if (req.headers.origin) res.setHeader("Access-Control-Allow-Origin", req.headers.origin);
        res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
        res.setHeader("Access-Control-Allow-Headers", "content-type, authorization, x-mosa-token");
        res.setHeader("Access-Control-Max-Age", "600");
        res.end();
        return;
      }
      res.statusCode = 204;
      res.end();
      return;
    }

    // The service-identity challenge (task 311) must stay reachable without a
    // credential: the desktop asks it precisely to decide whether this process
    // may be trusted with one. It still passes the Host/Origin checks above.
    // requiresMosaClientToken holds the public-path whitelist itself, so the
    // exemption lives in one audited place (lib/server-security.ts).
    if (!isWebCaptureRoute && requiresMosaClientToken(req.method, url.pathname)) {
      if (!isAuthorizedMosaClientRequest(
        req.headers["x-mosa-client-token"],
        req.headers.cookie,
        clientToken,
        activePort,
      )) {
        sendJson(res, 401, { error: "Unauthorized GravityPort client.", code: "MOSA_CLIENT_UNAUTHORIZED" });
        return;
      }
    }

    if (url.pathname.startsWith("/api/")) {
      // Task 385: the live-deletion routes mount ahead of the domain
      // dispatch; their paths never collide, and the client-token gate above
      // covers them exactly like every other non-public API path.
      if (await handleLiveDeletionRoute({ req, res, url, context: apiContext() })) return;
      const handled = await handleApiRequest({ req, res, url, context: apiContext() });
      if (!handled) sendJson(res, 404, { error: "Not found", code: "NOT_FOUND" });
      return;
    }

    if (url.pathname.startsWith("/library/")) {
      // Library media are user content (task 314): <img>/<video> cannot carry
      // headers, so the browser cookie is accepted alongside the header token.
      if (!isAuthorizedMosaClientRequest(
        req.headers["x-mosa-client-token"],
        req.headers.cookie,
        clientToken,
        activePort,
      )) {
        sendJson(res, 401, { error: "Unauthorized GravityPort client.", code: "MOSA_CLIENT_UNAUTHORIZED" });
        return;
      }
      await handleLibrary(req, res, url);
      return;
    }

    await handleStatic(res, url.pathname);
  } catch (error) {
    const statusCode = error instanceof URIError ? 400 : (Number(error?.statusCode) || 500);
    const internal = statusCode >= 500;
    if (internal) console.error("MOSA request failed:", error);
    const exposeMessage = !internal || error?.expose === true;
    const payload = { error: exposeMessage ? (error instanceof Error ? error.message : String(error)) : "Internal server error." };
    if (error instanceof URIError) payload.code = "MALFORMED_URL_ENCODING";
    if (error?.statusCode && error?.code) payload.code = error.code;
    // A streaming/static handler may have committed response headers before an
    // asynchronous failure reaches this outer boundary. Writing a second JSON
    // response would throw ERR_HTTP_HEADERS_SENT from inside the catch handler
    // itself, turning a single bad request into an unhandled rejection. Once a
    // response has started, terminate that response instead of trying to
    // replace its wire format.
    if (res.writableEnded || res.destroyed) return;
    if (res.headersSent) {
      res.destroy(error instanceof Error ? error : undefined);
      return;
    }
    sendJson(res, statusCode, payload);
  }
}

// Task 312 rework 1: the OAuth redirect URI stays on http://localhost, which
// a browser may resolve to ::1; listening here at the same port closes that
// hole. A failed bind must never fail startup and never opens a dialog — the
// tri-state ("unavailable" without an IPv6 stack, "taken" when another
// process holds the port) is what beginConnect reads before handing out an
// authorize URL. Log lines carry the error code only.
async function startIpv6LoopbackListener(requestedPort) {
  const sideServer = createServer(handleRuntimeRequest);
  ipv6Server = sideServer;
  ipv6ListenState = await new Promise((resolveState) => {
    let settled = false;
    sideServer.on("error", (error) => {
      const code = error?.code || "UNKNOWN";
      if (settled) {
        // The side listener may no longer hold [::1]; treat it as taken so
        // beginConnect stops handing out authorize URLs until the next start.
        console.error(`[MOSA] IPv6 loopback listener error: ${code}`);
        if (ipv6Server === sideServer) ipv6ListenState = "taken";
        return;
      }
      settled = true;
      console.error(`[MOSA] IPv6 loopback listen failed: ${code}`);
      resolveState(code === "EADDRNOTAVAIL" || code === "EAFNOSUPPORT" ? "unavailable" : "taken");
    });
    sideServer.once("listening", () => {
      settled = true;
      resolveState("bound");
    });
    sideServer.listen(requestedPort, "::1");
  });
}

// `gate` (optional promise) holds the bridges back until the host releases it.
// The desktop uses it right after an in-app update: a bridge that watches a
// folder macOS protects blocks this process on a permission prompt, and that
// must not stop the new version from reporting readiness to the updater.
// Same truthiness the isolation guard applies to its qaRun marker.
function isQaRunFlag(value) {
  return Boolean(value) && String(value).trim() !== "0";
}

function scheduleBridgeStartup({ isBridgeEnabled, delayMs, gate: hostGate } = {}) {
  const waitMs = Number.isFinite(Number(delayMs))
    ? Math.max(0, Number(delayMs))
    : DEFAULT_BRIDGE_START_DELAY_MS;
  const captured = {
    cowartBridge,
    cowartCanvasDiscovery,
    codexBridge,
    chatgptDesktopSync,
    grokBridge,
    jimengDesktopBridge,
  };
  let timer = null;
  let releaseGate;
  const gate = new Promise((resolveGate) => {
    releaseGate = resolveGate;
    timer = setTimeout(() => {
      timer = null;
      if (hostGate && typeof hostGate.then === "function") {
        Promise.resolve(hostGate).then(() => resolveGate(true), () => resolveGate(true));
      } else {
        resolveGate(true);
      }
    }, waitMs);
    timer.unref?.();
  });
  cancelBridgeStartup = () => {
    if (timer) clearTimeout(timer);
    timer = null;
    releaseGate(false);
  };

  const startOne = async (name, task) => {
    if (shutdownPromise) return false;
    try {
      await task();
      return true;
    } catch (error) {
      console.warn(`[MOSA] ${name} bridge startup failed; library remains available: ${error?.message || error}`);
      return false;
    }
  };

  bridgeStartupTask = gate.then(async (shouldStart) => {
    if (!shouldStart || shutdownPromise) return;
    const cowartSequence = async () => {
      let cowartReady = true;
      if (isBridgeEnabled?.("cowart")) {
        cowartReady = await startOne("Cowart", () => captured.cowartBridge.start());
      }
      if (cowartReady && isBridgeEnabled?.("cowartDiscovery")) {
        await startOne("Cowart discovery", () => captured.cowartCanvasDiscovery.start());
      }
    };
    await Promise.all([
      cowartSequence(),
      isBridgeEnabled?.("codex") ? startOne("Codex", () => captured.codexBridge.start()) : Promise.resolve(),
      isBridgeEnabled?.("codex") ? startOne("ChatGPT desktop", () => captured.chatgptDesktopSync.start()) : Promise.resolve(),
      isBridgeEnabled?.("grok") ? startOne("Grok", () => captured.grokBridge.start()) : Promise.resolve(),
      isBridgeEnabled?.("jimengDesktop") ? startOne("Jimeng desktop", () => captured.jimengDesktopBridge.start()) : Promise.resolve(),
    ]);
  }).finally(() => {
    bridgeStartupTask = null;
    cancelBridgeStartup = null;
  });
}

// ---- Task 385: live deletion protocol wiring --------------------------------
// The service process owns two duties: the 1 s poll that flips expired
// pending requests to timeout and pushes SSE on pending-set changes, and the
// startup sweep of request files left behind by an earlier service process.
// The requester (an MCP AI assistant) reads the decision from the request
// file itself.

/**
 * One decision from the App UI: write it into the request file (the route
 * layer already mapped allow/deny/timeout).
 */
async function liveDeletionDecide(id, result) {
  const requests = liveDeletionRequests;
  if (!requests) return { httpStatus: 404 };
  const statusByResult = { allow: "allowed", deny: "denied", timeout: "timeout" };
  const status = statusByResult[result];
  const existing = await requests.readRequest(id);
  if (!existing) return { httpStatus: 404 };
  // Expired while pending: the answer is always "no answer in time" (409),
  // whatever the user pressed — an allow after the window must not stand.
  if (existing.status === "pending" && Date.now() > Number(existing.expiresAt)) {
    await requests.writeDecision(id, "timeout", { enforceExpiry: false });
    return { httpStatus: 409, status: "timeout", changed: true };
  }
  const { request, changed } = await requests.writeDecision(id, status);
  return { httpStatus: 200, status: request.status, changed };
}

async function liveDeletionPollTick() {
  const requests = liveDeletionRequests;
  if (!requests || shutdownPromise) return;
  try {
    const viewer = await requests.readViewer();
    // Poll only while this process wrote the presence record and it is fresh
    // (task 385 12): nobody watching means no polling at all.
    if (!viewer || Number(viewer.pid) !== process.pid || !requests.isViewerFresh(viewer)) {
      liveDeletionPendingKey = "";
      return;
    }
    await requests.cleanupOldRequests();
    await requests.markExpiredPendingAsTimeout();
    const pending = await requests.listPendingRequests();
    const key = pending.map((request) => `${request.id}:${request.status}`).sort().join("|");
    if (key !== liveDeletionPendingKey) {
      liveDeletionPendingKey = key;
      libraryChangeStream?.notifyLiveDeletionRequests?.();
    }
  } catch (error) {
    console.warn(`[MOSA] live deletion poll failed: ${error?.message || error}`);
  }
}

/** Startup pass (task 385 13): sweep request files older than the retention window. */
async function liveDeletionStartupScan() {
  const requests = liveDeletionRequests;
  if (!requests) return;
  try {
    await requests.cleanupOldRequests();
  } catch (error) {
    console.warn(`[MOSA] live deletion startup scan failed: ${error?.message || error}`);
  }
}

function schedulePostListenMaintenance(delayMs) {
  const waitMs = Number.isFinite(Number(delayMs))
    ? Math.max(0, Number(delayMs))
    : DEFAULT_MAINTENANCE_START_DELAY_MS;
  if (maintenanceStartTimer) clearTimeout(maintenanceStartTimer);
  maintenanceStartTimer = setTimeout(() => {
    maintenanceStartTimer = null;
    if (shutdownPromise || !store) return;
    // Task 385 13: sweep live deletion request files left by an earlier run.
    void liveDeletionStartupScan();
    if (trashPurgeNow) {
      void trashPurgeNow().catch((error) => console.warn(`[MOSA] trash purge failed: ${error?.message || error}`));
    }
    startDerivativeMaintenance();
    if (typeof store.cleanupOrphanedManagedFiles === "function") {
      const hasDerivativeSweep = typeof store.cleanupOrphanedDerivativeFiles === "function";
      void store.cleanupOrphanedManagedFiles({ includeDerivatives: !hasDerivativeSweep }).catch((error) => {
        console.warn(`[MOSA] managed-file orphan sweep failed: ${error?.message || error}`);
      });
    }
  }, waitMs);
  maintenanceStartTimer.unref?.();
}

// Historical orphan derivative reclamation is maintenance, never a startup
// prerequisite. The sweep runs only after the runtime is listening, so a large
// or external library can never pay an O(N) scan before serving requests, and
// a failed sweep is logged and skipped instead of failing the runtime. The
// derivative worker starts only once the sweep settles so generation can
// never race the sweep's unreferenced-file check; shutdown awaits the barrier
// before closing resources, which also cancels a not-yet-started worker.
function startDerivativeMaintenance() {
  const maintenanceStore = store;
  const maintenanceWorker = derivativeWorker;
  // Task 347 (rule 27): the whole-library checks and repairs that used to run
  // inside createSqliteAssetStore now happen here, after the service is
  // listening. The returned promise never rejects; shutdown aborts its
  // signal (stopping between two batches, terminating the verify worker) and
  // then only waits out the batch in flight.
  if (typeof maintenanceStore?.startDeferredMaintenance === "function") {
    const abort = new AbortController();
    deferredMaintenanceAbort = abort;
    const deferred = maintenanceStore.startDeferredMaintenance({ signal: abort.signal });
    if (deferred && typeof deferred.then === "function") {
      deferredMaintenanceSettled = deferred;
    }
  }
  // Task 291: once the service is up, backfill perceptual hashes for
  // pre-existing images in the background (batched, event-loop yielding), so
  // manual-import dedupe can compare against the whole library.
  maintenanceStore?.startPerceptualHashBackfill?.();
  // Re-queue assets whose dimensions/thumbnails are missing (older imports
  // never recorded them; their long-completed jobs never re-run). Same
  // maintenance rules as the sweep: never a startup prerequisite, a failure
  // is logged and skipped. It must settle before the worker starts so the
  // jobs it creates are claimed only after all of them exist.
  const derivativeAbort = new AbortController();
  derivativeMaintenanceAbort = derivativeAbort;
  const enqueueStartup = typeof maintenanceStore?.enqueueMissingDerivatives === "function"
    ? Promise.resolve()
      .then(() => maintenanceStore.enqueueMissingDerivatives({ mode: "startup", signal: derivativeAbort.signal }))
      .then((enqueued) => {
        if (enqueued > 0) console.warn(`[MOSA] re-queued ${enqueued} asset(s) with missing dimensions or thumbnails.`);
      })
      .catch((error) => {
        console.warn(`[MOSA] startup derivative enqueue failed; continuing without it: ${error?.message || error}`);
      })
    : Promise.resolve();
  if (typeof maintenanceStore?.cleanupOrphanedDerivativeFiles !== "function") {
    enqueueStartup.finally(() => {
      if (!shutdownPromise && derivativeWorker === maintenanceWorker) maintenanceWorker?.start?.();
      startMediumBackfill(maintenanceStore);
    });
    return;
  }
  derivativeMaintenanceSettled = Promise.resolve()
    .then(() => maintenanceStore.cleanupOrphanedDerivativeFiles({ signal: derivativeAbort.signal }))
    .then((sweep) => {
      if (sweep?.removed > 0) console.warn(`[MOSA] reclaimed ${sweep.removed} orphan derivative file(s).`);
    })
    .catch((error) => {
      console.warn(`[MOSA] orphan derivative sweep failed; continuing without it: ${error?.message || error}`);
    })
    .then(() => enqueueStartup)
    .then(() => {
      // Shutdown nulls derivativeWorker only after awaiting this barrier, and
      // a newer runtime lifecycle replaces the captured worker, so a stale
      // barrier can never start a worker it no longer owns.
      if (!shutdownPromise && derivativeWorker === maintenanceWorker) maintenanceWorker?.start?.();
      startMediumBackfill(maintenanceStore);
    });
}

// Task 383: drip medium-only derivative gaps back in (see
// enqueueMediumBackfill in the sqlite store). One small batch per tick,
// only while the derivative queue holds no pending/running work — fresh
// imports claim ahead of every backfill row anyway because their jobs carry
// now() timestamps and the backfill's carry the asset's own. Same
// maintenance rules as the rest of this file: never a startup prerequisite,
// an error logs exactly one [MOSA] line and ends this launch's backfill, a
// tick that enqueues nothing ends it too (the next launch rescans), and
// cleanupRuntime() stops the chain. JSON stores without
// enqueueMediumBackfill do nothing. Returns the stop handle (tests use it).
export function startMediumBackfill(maintenanceStore, options = {}) {
  const noStoreSupport = () => {};
  if (typeof maintenanceStore?.enqueueMediumBackfill !== "function") return noStoreSupport;
  if (mediumBackfillStop) return mediumBackfillStop;
  const intervalMs = Number.isFinite(Number(options.intervalMs)) && Number(options.intervalMs) > 0
    ? Number(options.intervalMs)
    : DEFAULT_MEDIUM_BACKFILL_INTERVAL_MS;
  const batchLimit = Number.isSafeInteger(options.batchLimit) && options.batchLimit > 0
    ? options.batchLimit
    : DEFAULT_MEDIUM_BACKFILL_BATCH_LIMIT;
  let timer = null;
  let stopped = false;
  const stop = () => {
    stopped = true;
    if (timer) clearTimeout(timer);
    timer = null;
    if (mediumBackfillStop === stop) mediumBackfillStop = null;
  };
  const schedule = () => {
    if (stopped || shutdownPromise) return;
    timer = setTimeout(() => { void tick(); }, intervalMs);
    timer.unref?.();
  };
  const tick = async () => {
    timer = null;
    if (stopped || shutdownPromise) return;
    try {
      const status = await maintenanceStore.derivativeStatus?.();
      if (status && (Number(status.pending) > 0 || Number(status.running) > 0)) return schedule();
      const enqueued = await maintenanceStore.enqueueMediumBackfill({ limit: batchLimit });
      // Task 412: once the medium gaps have drained, drip the animation-flag
      // backfill in before ending this launch's pass. Stores without the
      // method (JSON backend) simply skip it.
      let animationEnqueued = 0;
      if (!(enqueued > 0) && typeof maintenanceStore.enqueueAnimationBackfill === "function") {
        animationEnqueued = await maintenanceStore.enqueueAnimationBackfill({ limit: batchLimit });
      }
      if (!(enqueued > 0) && !(animationEnqueued > 0)) return; // nothing left to backfill this launch
    } catch (error) {
      console.warn(`[MOSA] medium backfill failed; stopping until the next launch: ${error?.message || error}`);
      return;
    }
    schedule();
  };
  mediumBackfillStop = stop;
  schedule();
  return stop;
}

async function cleanupRuntime() {
  bridgeAbortController?.abort();
  if (maintenanceStartTimer) clearTimeout(maintenanceStartTimer);
  maintenanceStartTimer = null;
  mediumBackfillStop?.();
  mediumBackfillStop = null;
  cancelBridgeStartup?.();
  const bridgeStartup = bridgeStartupTask;
  if (bridgeStartup) {
    try { await bridgeStartup; } catch { /* integration startup failures are isolated. */ }
  }
  const maintenance = derivativeMaintenanceSettled;
  derivativeMaintenanceSettled = null;
  try { derivativeMaintenanceAbort?.abort(); } catch { /* never throws */ }
  derivativeMaintenanceAbort = null;
  if (maintenance) {
    // Shutdown owns the in-flight maintenance barrier: the sweep reads the
    // store, so it must settle before resources close, and its completion
    // callback must observe the shutdown before it may start the worker.
    try { await maintenance; } catch { /* the barrier chain never rejects. */ }
  }
  const deferredMaintenance = deferredMaintenanceSettled;
  const deferredMaintenanceStop = deferredMaintenanceAbort;
  deferredMaintenanceSettled = null;
  deferredMaintenanceAbort = null;
  if (deferredMaintenance) {
    // Rework 1: signal first, then wait — the chain stops between two batches
    // (or terminates the verify worker), so this await only ever spans the
    // batch in flight. Uncommitted work is idempotent and redone on the next
    // open; the verification record stays pending.
    try { deferredMaintenanceStop?.abort(); } catch { /* never throws */ }
    try { await deferredMaintenance; } catch { /* the chain never rejects. */ }
  }
  const resources = {
    liveDeletionRequests,
    libraryChangeStream,
    derivativeWorker,
    readWorker,
    grokBridge,
    jimengDesktopBridge,
    codexBridge,
    chatgptDesktopSync,
    cowartCanvasDiscovery,
    cowartBridge,
    store,
    runtimeLock,
    trashPurgeTimer,
  };
  if (trashPurgeTimer) clearInterval(trashPurgeTimer);
  if (liveDeletionPollTimer) clearInterval(liveDeletionPollTimer);
  liveDeletionPollTimer = null;
  liveDeletionPendingKey = "";
  derivativeWorker = null;
  readWorker = null;
  liveDeletionRequests = null;
  libraryChangeStream = null;
  trashPurgeTimer = null;
  trashPurgeNow = null;
  grokBridge = null;
  jimengDesktopBridge = null;
  codexBridge = null;
  chatgptDesktopSync = null;
  cowartCanvasDiscovery = null;
  cowartBridge = null;
  cowartProjectRegistry = null;
  webCaptureIngest = null;
  webCapturePairingEnabled = false;
  webCapturePairRequests = null;
  managedExtension = null;
  store = null;
  runtimeLock = null;
  importStagingRoot = null;
  runtimeBuildIdentity = null;
  actualUserData = null;
  clientToken = "";
  libraryIdentityDigest = "";
  pinterest = null;
  bridgeStartupTask = null;
  cancelBridgeStartup = null;
  bridgeAbortController = null;
  if (!server?.listening) server = null;
  // Task 312 rework 1: a failed startup must not leave the [::1] side
  // listener holding its port for the next start; shutdown() has usually
  // closed it already, so this only ever fires on the failure path.
  if (ipv6Server?.listening) await closeServer(ipv6Server);
  ipv6Server = null;
  ipv6ListenState = null;

  const bridgeResults = await Promise.allSettled([
    // Task 385: the service's own viewer record goes with it — but only when
    // this process wrote it (clearViewer checks the pid).
    () => resources.liveDeletionRequests?.clearViewer(process.pid),
    () => resources.libraryChangeStream?.close?.(),
    () => resources.derivativeWorker?.stop?.(),
    () => resources.grokBridge?.stop?.(),
    () => resources.jimengDesktopBridge?.stop?.(),
    () => resources.codexBridge?.stop?.(),
    () => resources.chatgptDesktopSync?.stop?.(),
    () => resources.cowartCanvasDiscovery?.stop?.(),
    () => resources.cowartBridge?.stop?.(),
  ].map(async (cleanup) => cleanup()));
  // The read worker closes its connection before the writer closes, so the
  // writer is the library's last connection and checkpoints and removes the
  // WAL on close. close() never waits on a native query for more than its
  // timeout.
  const readWorkerResults = await Promise.allSettled([
    () => resources.readWorker?.close?.(),
  ].map(async (cleanup) => cleanup()));
  // Cowart shutdown can still be importing an asset when stop() begins. Close
  // the store only after every bridge has drained its active reconciliation.
  const storageResults = await Promise.allSettled([
    () => resources.store?.close?.(),
    () => resources.runtimeLock?.release?.(),
  ].map(async (cleanup) => cleanup()));
  const results = [...bridgeResults, ...readWorkerResults, ...storageResults];
  const failures = results.filter((result) => result.status === "rejected");
  if (failures.length > 0) {
    throw new AggregateError(failures.map((result) => result.reason), "GravityPort runtime cleanup failed.");
  }
}

function shutdown() {
  if (shutdownPromise) return shutdownPromise;
  shutdownPromise = (async () => {
    // Finish the current import, but do not scan/hash every remaining asset
    // while Desktop is waiting for this runtime to release the library lock.
    bridgeAbortController?.abort();
    const serverToClose = server;
    server = null;
    // Task 312 rework 1: the [::1] side listener closes with the same pattern
    // — long-lived responses first, then the server — or its port would be
    // held by this dead process on the next start.
    const ipv6ToClose = ipv6Server;
    ipv6Server = null;
    try {
      // Long-lived SSE responses must be ended before http.Server.close()
      // begins waiting for active responses to finish. The rest of runtime
      // cleanup still happens after the server stops accepting new work.
      libraryChangeStream?.close?.();
      // Likewise the read worker: its queued and running reads finish on the
      // writer, which is still open, instead of holding server.close() until
      // the worker works through them. cleanupRuntime() awaits the same close.
      void readWorker?.close?.();
      try {
        if (serverToClose?.listening) await closeServer(serverToClose);
      } finally {
        // Closed even when the main close throws: ipv6Server is already null,
        // so cleanupRuntime() could not reach it afterwards.
        if (ipv6ToClose?.listening) await closeServer(ipv6ToClose);
      }
    } finally {
      try {
        await cleanupRuntime();
      } finally {
        activeRuntime = null;
      }
    }
  })();
  return shutdownPromise;
}

function closeServer(serverInstance) {
  return new Promise((resolveClose, rejectClose) => {
    serverInstance.close((error) => {
      if (error && error.code !== "ERR_SERVER_NOT_RUNNING") rejectClose(error);
      else resolveClose();
    });
  });
}

function boundPortFor(serverInstance, fallbackPort) {
  const address = serverInstance.address();
  return typeof address === "object" && address ? address.port : fallbackPort;
}

/**
 * Validates the raw Host HEADER (task 314, finding ④): loopback hostnames
 * only, with the port either omitted or equal to the actually bound port.
 * IPv6 must be bracketed per RFC 7230, so a bare "::1" is refused rather than
 * guessed at. Used for both the Host header and absolute-form request lines.
 */
export function isAllowedLoopbackHostHeader(hostHeader, activePort) {
  const value = Array.isArray(hostHeader) ? String(hostHeader[0] || "") : String(hostHeader || "");
  const trimmed = value.trim().toLowerCase();
  if (!trimmed) return false;
  const bracketed = /^\[([0-9a-f:.]+)\](?::(\d+))?$/.exec(trimmed);
  let host;
  let portPart;
  if (bracketed) {
    host = bracketed[1];
    portPart = bracketed[2] || "";
  } else {
    const separator = trimmed.lastIndexOf(":");
    if (separator > trimmed.indexOf(":")) return false; // unbracketed multiple colons are never a valid authority
    host = separator >= 0 ? trimmed.slice(0, separator) : trimmed;
    portPart = separator >= 0 ? trimmed.slice(separator + 1) : "";
  }
  if (host !== "127.0.0.1" && host !== "localhost" && host !== "::1") return false;
  if (!portPart) return true;
  if (!/^(0|[1-9]\d*)$/.test(portPart)) return false;
  return Number(portPart) === activePort;
}

/**
 * Test seam (task 312 rework 1): the [::1] side listener's tri-state —
 * "bound", "unavailable", or "taken"; null before a listen attempt settles.
 * Routes receive the same value through apiContext(); this export lets tests
 * read it directly without opening a request.
 */
export function getIpv6LoopbackState() {
  return ipv6ListenState;
}

/**
 * Task roworker: one resident read worker per runtime for a SQLite library.
 * Started right after the store is built (the writer has already refused,
 * upgraded and compacted the library by then) and not awaited: reads that
 * arrive before it is ready wait in its queue, and any read it cannot answer
 * runs on this thread as before. `options.readWorker === false` or
 * MOSA_READ_WORKER=0 keeps every read here.
 */
function startReadWorker(activeStore, { enabled, env }) {
  if (enabled === false || String(env?.MOSA_READ_WORKER ?? "") === "0") return null;
  // Without the writer's file identity the worker could not prove it opened
  // the same library; reads then stay on this thread.
  if (activeStore?.storageKind !== "sqlite" || !activeStore.databaseIdentity) return null;
  const testDelayMs = Number(env?.MOSA_TEST_READ_WORKER_DELAY_MS) > 0 ? Number(env.MOSA_TEST_READ_WORKER_DELAY_MS) : 0;
  const reader = createSqliteReadWorker({
    storeOptions: {
      projectRoot: activeStore.projectRoot,
      managerDir: activeStore.managerDir,
      libraryDir: activeStore.libraryDir,
      legacyAssetsRoot: activeStore.legacyAssetsRoot || undefined,
      generatedImagesDir: activeStore.generatedImagesDir,
      codexImagesDir: activeStore.codexImagesDir,
      cowartCanvasDir: activeStore.cowartCanvasDir,
      // The worker reopens the library by path (also after a crash); it must
      // land on the file this writer has open, never a swapped-in copy: same
      // device and inode around its open, then a token this writer commits
      // after that open (issueBinding, once per worker start).
      expectedDatabaseIdentity: activeStore.databaseIdentity,
    },
    issueBinding: () => activeStore.issueReadBinding(),
    testDelayMs,
  });
  return reader.start();
}

function apiContext() {
  // Compute effectiveLibraryDir on-the-fly from store, which is module-level scope.
  // SQLite uses store.libraryDir; JSON fallback uses dirname(store.assetsRoot).
  const effectiveLibraryDir = store?.libraryDir || (store?.assetsRoot ? dirname(store.assetsRoot) : libraryDir);
  return {
    appDir,
    buildIdentity: runtimeBuildIdentity,
    clientToken,
    clientAuthFingerprint: mosaClientTokenFingerprint(clientToken),
    libraryDigest: libraryIdentityDigest,
    libraryDir: effectiveLibraryDir,
    actualUserData,
    grokSessionsDir,
    jimengDesktopDir,
    supportedMediaExtensions: SUPPORTED_MEDIA_EXTENSIONS,
    // BUG-01 fix: only the desktop shell's exact staging root is trusted for
    // asset creation; Web/server runs keep an empty array (unchanged default).
    trustedSourceRoots: importStagingRoot ? [importStagingRoot] : [],
    importStagingRoot,
    store,
    cowartBridge,
    codexBridge,
    chatgptDesktopSync,
    grokBridge,
    jimengDesktopBridge,
    webCaptureIngest,
    webCapturePairingEnabled,
    webCapturePairRequests,
    liveDeletionRequests,
    liveDeletion: {
      decide: liveDeletionDecide,
    },
    managedExtension,
    cowartCanvasDiscovery,
    derivativeWorker,
    readWorker,
    libraryChangeStream,
    pinterest,
    port: boundPortFor(server, port),
    // Task 312 rework 1: beginConnect refuses to authorize while another
    // process holds the [::1] side of the callback port.
    ipv6ListenState,
  };
}

function listen(serverInstance, requestedPort) {
  return new Promise((resolveListen, rejectListen) => {
    const onError = (error) => {
      serverInstance.off("listening", onListening);
      rejectListen(error);
    };
    const onListening = () => {
      serverInstance.off("error", onError);
      resolveListen();
    };
    serverInstance.once("error", onError);
    serverInstance.once("listening", onListening);
    serverInstance.listen(requestedPort, "127.0.0.1");
  });
}

async function handleLibrary(req, res, url) {
  const referenceMatch = /^\/library\/([^/]+)\/references\/([^/]+)$/.exec(url.pathname);
  if (referenceMatch) {
    try {
      const reference = await webCaptureIngest.readReference(decodeURIComponent(referenceMatch[1]), decodeURIComponent(referenceMatch[2]));
      res.statusCode = 200;
      res.setHeader("content-type", mimeTypeForFile(reference.fileName));
      res.setHeader("Cache-Control", "private, max-age=31536000, immutable");
      pipeStreamToResponse(reference.stream, res, {
        errorPayload: { error: "Reference attachment unavailable" },
      });
    } catch {
      sendJson(res, 404, { error: "Reference attachment not found", code: "REFERENCE_NOT_FOUND" });
    }
    return;
  }
  const derivativeMatch = /^\/library\/([^/]+)\/(thumbnails|mediums|previews)\/([^/]+)\.webp$/.exec(url.pathname);
  if (derivativeMatch) {
    const kind = derivativeMatch[2] === "previews" ? "preview" : derivativeMatch[2] === "mediums" ? "medium" : "thumbnail";
    try {
      if (typeof store.derivativeReadStream !== "function") throw new Error("Derivatives unavailable.");
      const imageStream = await store.derivativeReadStream(decodeURIComponent(derivativeMatch[1]), decodeURIComponent(derivativeMatch[3]), kind);
      res.statusCode = 200;
      res.setHeader("content-type", "image/webp");
      res.setHeader("Cache-Control", "private, max-age=31536000, immutable");
      pipeStreamToResponse(imageStream, res, {
        errorStatusCode: 404,
        errorPayload: { error: "Derivative not found" },
      });
    } catch {
      sendJson(res, 404, { error: "Derivative not found", code: "DERIVATIVE_NOT_FOUND" });
    }
    return;
  }
  const match = /^\/library\/([^/]+)\/images\/([^/]+)$/.exec(url.pathname);
  if (!match) {
    sendJson(res, 404, { error: "Not found", code: "NOT_FOUND" });
    return;
  }

  const fileName = decodeURIComponent(match[2]);
  const projectId = decodeURIComponent(match[1]);
  let fileInfo;
  try {
    if (typeof store.assetFileInfo !== "function") throw new Error("Asset file info unavailable.");
    fileInfo = await store.assetFileInfo(projectId, fileName);
  } catch {
    sendJson(res, 404, { error: "Asset not found", code: "ASSET_NOT_FOUND" });
    return;
  }

  const size = Number(fileInfo?.size);
  if (!Number.isSafeInteger(size) || size < 0) {
    sendJson(res, 500, { error: "Asset size unavailable", code: "ASSET_SIZE_UNAVAILABLE" });
    return;
  }
  const range = parseSingleByteRange(req.headers.range, size);
  const svgz = extname(fileName).toLowerCase() === ".svgz";
  if (svgz && url.searchParams.get("download") === "1") {
    // The gzip stream is the file itself. A content coding here would let
    // the browser transparently decompress the bytes before saving them.
    res.setHeader("Content-Type", "application/octet-stream");
    res.setHeader("Content-Disposition", "attachment");
  } else {
    res.setHeader("Content-Type", mimeTypeForFile(fileName));
    if (svgz) res.setHeader("Content-Encoding", "gzip");
  }
  res.setHeader("Accept-Ranges", "bytes");
  // Library media are copied under unique asset filenames and never mutate in place.
  // Keep a loaded gallery item available for the inspector without another network round trip.
  res.setHeader("Cache-Control", "private, max-age=31536000, immutable");
  if (range?.unsatisfiable) {
    res.statusCode = 416;
    res.setHeader("Content-Range", `bytes */${size}`);
    res.setHeader("Content-Length", "0");
    res.end();
    return;
  }

  const start = range?.start ?? 0;
  const end = range?.end ?? Math.max(0, size - 1);
  const contentLength = range ? end - start + 1 : size;
  res.statusCode = range ? 206 : 200;
  res.setHeader("Content-Length", String(contentLength));
  if (range) res.setHeader("Content-Range", `bytes ${start}-${end}/${size}`);
  if (req.method === "HEAD" || size === 0) {
    res.end();
    return;
  }

  let imageStream;
  try {
    imageStream = await store.assetReadStream(projectId, fileName, range ? { start, end } : undefined);
  } catch {
    if (!res.headersSent) sendJson(res, 404, { error: "Asset not found", code: "ASSET_NOT_FOUND" });
    else res.destroy();
    return;
  }
  pipeStreamToResponse(imageStream, res, {
    errorStatusCode: 404,
    errorPayload: { error: "Asset not found" },
  });
}

/**
 * Chromium's media stack only needs a single byte range for normal metadata,
 * playback, and seeking. Multiple ranges are intentionally rejected instead
 * of buffering multipart responses in the local runtime.
 */
function parseSingleByteRange(header, size) {
  if (!header) return null;
  const value = Array.isArray(header) ? header[0] : String(header);
  if (!value.toLowerCase().startsWith("bytes=")) return null;
  const match = /^bytes=(\d*)-(\d*)$/i.exec(value.trim());
  if (!match || size <= 0 || (!match[1] && !match[2])) return { unsatisfiable: true };

  if (!match[1]) {
    const suffixLength = Number(match[2]);
    if (!Number.isSafeInteger(suffixLength) || suffixLength <= 0) return { unsatisfiable: true };
    return { start: Math.max(0, size - suffixLength), end: size - 1 };
  }

  const start = Number(match[1]);
  let end = match[2] ? Number(match[2]) : size - 1;
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || start >= size || end < start) {
    return { unsatisfiable: true };
  }
  end = Math.min(end, size - 1);
  return { start, end };
}

// Task 314: static HTML no longer mints the browser capability cookie. The
// cookie is only issued by POST /api/client-session after the renderer proves
// possession of the client credential, so an arbitrary HTML GET (the SPA
// fallback included) hands out nothing that can be replayed for writes.

const STATIC_SUBDIRECTORIES = new Set(["assets", "fonts"]);

async function handleStatic(res, pathname) {
  // Static files live flat in appDir, plus an explicit allowlist of one-level
  // subdirectories that ship with the UI. Any other nested path is treated as
  // missing, and anything that escapes the app root (../, encoded traversals)
  // is refused.
  const relativePath = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
  const segments = relativePath.split("/");
  const servable = segments.length === 1 || (segments.length === 2 && STATIC_SUBDIRECTORIES.has(segments[0]));
  const filePath = resolve(appDir, relativePath);
  if (filePath !== appDir && !filePath.startsWith(appDir + sep)) {
    sendJson(res, 403, { error: "Forbidden", code: "FORBIDDEN" });
    return;
  }

  try {
    if (!servable) throw new Error("Not a servable static path");
    const content = await readFile(filePath);
    res.statusCode = 200;
    const contentType = staticMime(filePath);
    res.setHeader("content-type", contentType);
    // Explicit cache control for UI static files to prevent stale content issues.
    // index.html, CSS, JS, MJS, SVG etc. should be revalidated on each request
    // since they lack content hash in the URL (versioned URLs are a future optimization).
    res.setHeader("Cache-Control", "no-cache, must-revalidate");
    res.end(content);
  } catch {
    // SPA fallback for extensionless routes only. A missing /styles.css or
    // /module.mjs must 404 as itself — serving index.html under a 200 would
    // hand the browser an HTML document where it expects CSS/JS and turn a
    // broken reference into an unstyled, script-less page.
    if (extname(pathname)) {
      sendJson(res, 404, { error: `Not found: ${pathname}`, code: "NOT_FOUND" });
      return;
    }
    const content = await readFile(join(appDir, "index.html"));
    res.statusCode = 200;
    res.setHeader("content-type", "text/html; charset=utf-8");
    res.setHeader("Cache-Control", "no-cache, must-revalidate");
    res.end(content);
  }
}

function staticMime(filePath) {
  switch (extname(filePath)) {
    case ".html":
      return "text/html; charset=utf-8";
    case ".css":
      return "text/css; charset=utf-8";
    case ".js":
    case ".mjs":
      return "text/javascript; charset=utf-8";
    case ".svg":
      return "image/svg+xml";
    case ".woff2":
      return "font/woff2";
    case ".json":
      return "application/json; charset=utf-8";
    case ".webp":
      return "image/webp";
    case ".png":
      return "image/png";
    case ".ico":
      return "image/x-icon";
    case ".txt":
      return "text/plain; charset=utf-8";
    default:
      return "application/octet-stream";
  }
}
