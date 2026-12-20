// Resident read worker: the service thread's side.
//
// One worker thread per runtime holds a read-only connection to the library
// and runs the hot read paths (gallery and stack pages, reconciliation rows,
// version and generation history, group counts, canvas states) plus their
// JSON encoding, so a slow query no longer stalls image serving, IPC and
// every other request on the service thread. (The sidebar navigation scan
// keeps its own one-shot worker: it already ran off this thread, and in this
// queue it would hold up page reads behind it.)
//
// Contract (details in the worker entry and docs):
// - The queue lives here and the worker runs one task at a time, each in its
//   own read transaction; no read transaction outlives its task, so a write
//   committed on the writer before a task is dispatched is visible to it.
// - A task that has not started yet is dropped when every caller aborted
//   (the HTTP client went away), and identical queued tasks are shared. A
//   started task is never joined: its snapshot may predate a newer write.
// - Errors marked `readWorkerFallback` mean "not answered here, run it on the
//   writer": the worker is unavailable (failed to start, crashed, disabled
//   after too many crashes, queue full, closed) or the method tried to write.
//   The writer then answers as it always did, including "the library was
//   closed" when it was. Store errors (asset not found, …) are rebuilt with
//   their HTTP mapping and are final.
// - After a crash the next task respawns the worker; more than `restartLimit`
//   crashes within `restartWindowMs` disable it for the rest of the runtime.
import { serialize } from "node:v8";
import { Worker } from "node:worker_threads";
import { READ_WORKER_METHODS } from "./sqlite-read-worker-methods.mjs";

export const READ_WORKER_ENTRY = new URL("./sqlite-read-worker-entry.mjs", import.meta.url);
const DEFAULT_MAX_QUEUE = 64;
const DEFAULT_RESTART_LIMIT = 3;
const DEFAULT_RESTART_WINDOW_MS = 60_000;
const DEFAULT_CLOSE_TIMEOUT_MS = 2_000;
const SLOW_TASK_LOG_MS = 5_000;

export function defaultSpawnReadWorker({ workerData }) {
  // execArgv: [] keeps test-runner flags (--import clean-test-env, --test)
  // out of the thread, as the navigation and verify workers already do.
  return new Worker(READ_WORKER_ENTRY, { workerData, execArgv: [] });
}

function fallbackError(code, message) {
  const error = new Error(message);
  error.code = code;
  error.readWorkerFallback = true;
  return error;
}

function abortError() {
  const error = new Error("The request was abandoned before the read worker ran it.");
  error.name = "AbortError";
  error.code = "CLIENT_CLOSED_REQUEST";
  // The client is gone, so nothing is sent; a 4xx keeps the runtime's error
  // boundary from logging an ordinary cancel as an internal failure.
  error.statusCode = 499;
  error.expose = true;
  return error;
}

function rebuildError(serialized) {
  const error = new Error(serialized?.message || "Read worker task failed.");
  for (const [key, value] of Object.entries(serialized || {})) {
    if (key === "message") continue;
    error[key] = value;
  }
  // A write attempt on the read-only connection: the method has an implicit
  // write this list did not know about. The writer answers instead.
  if (String(serialized?.code || "").startsWith("SQLITE_READONLY")) {
    error.readWorkerFallback = true;
    error.readWorkerNeedsWriter = true;
  }
  if (serialized?.code === "READ_WORKER_METHOD_UNSUPPORTED") error.readWorkerFallback = true;
  return error;
}

export function isReadWorkerFallback(error) {
  return error?.readWorkerFallback === true;
}

// Every caller of one task gets the same error instance; a fallback error
// carries one slot for the writer's answer, so callers that shared a worker
// task also share one fallback run (lib/api/read-offload.mjs) instead of
// each repeating the query on the service thread.
function shareFallback(error) {
  if (isReadWorkerFallback(error) && !error.fallbackShare) {
    Object.defineProperty(error, "fallbackShare", { value: { promise: null }, enumerable: false });
  }
  return error;
}

/**
 * @param {object} options
 * @param {object} options.storeOptions Plain options for the worker's
 *   `createSqliteAssetStore({ ...storeOptions, readOnly: true })`.
 * @param {() => string} options.issueBinding Commits a fresh read binding on
 *   the writer and returns it; called once per worker start, after the
 *   worker opened the library (the worker serves only if it reads it).
 */
export function createSqliteReadWorker({
  storeOptions,
  spawnWorker = defaultSpawnReadWorker,
  maxQueue = DEFAULT_MAX_QUEUE,
  restartLimit = DEFAULT_RESTART_LIMIT,
  restartWindowMs = DEFAULT_RESTART_WINDOW_MS,
  closeTimeoutMs = DEFAULT_CLOSE_TIMEOUT_MS,
  testDelayMs = 0,
  testGate = null,
  issueBinding = null,
  now = () => Date.now(),
  log = (message) => console.warn(`[MOSA] ${message}`),
} = {}) {
  if (!storeOptions?.libraryDir) throw new Error("createSqliteReadWorker needs storeOptions.libraryDir.");
  const workerData = { storeOptions, testDelayMs, testGate };
  /** @type {"starting" | "ready" | "down" | "disabled" | "closed"} */
  let state = "down";
  let worker = null;
  let generation = 0;
  let nextId = 1;
  let active = null;
  const queue = [];
  const queuedByKey = new Map();
  const crashTimes = [];
  let disabledReason = "";
  let closePromise = null;
  // The generation a binding was last issued for: one per worker start.
  let boundGeneration = 0;
  const stats = { spawned: 0, crashes: 0, served: 0, fallbacks: 0 };

  function settleWaiters(task, settle) {
    for (const waiter of task.waiters) {
      waiter.detach?.();
      settle(waiter);
    }
    task.waiters.length = 0;
  }

  function rejectTask(task, error) {
    if (task.key && queuedByKey.get(task.key) === task) queuedByKey.delete(task.key);
    shareFallback(error);
    settleWaiters(task, (waiter) => waiter.reject(error));
  }

  function failAll(errorFor) {
    const pending = active ? [active, ...queue] : [...queue];
    active = null;
    queue.length = 0;
    queuedByKey.clear();
    for (const task of pending) rejectTask(task, errorFor(task));
  }

  function spawn() {
    if (state === "closed" || state === "disabled") return;
    generation += 1;
    const myGeneration = generation;
    state = "starting";
    stats.spawned += 1;
    // One failure per instance: a thread that throws emits "error" and then
    // "exit", and a startup error is followed by the thread leaving.
    let failed = false;
    const fail = (reason, options) => {
      if (failed) return;
      failed = true;
      onCrash(myGeneration, reason, options);
    };
    let instance;
    try {
      instance = spawnWorker({ workerData });
    } catch (error) {
      fail(`spawn failed: ${error?.message || error}`);
      return;
    }
    worker = instance;
    syncRef();
    worker.on("message", (message) => onMessage(myGeneration, message, fail));
    worker.on("error", (error) => fail(`error: ${error?.message || error}`));
    worker.on("exit", (code) => fail(`exited with code ${code}`));
  }

  function onCrash(myGeneration, reason, { permanent = false } = {}) {
    if (myGeneration !== generation || state === "closed") return;
    const dying = worker;
    worker = null;
    state = "down";
    stats.crashes += 1;
    try { void dying?.terminate?.(); } catch { /* already gone */ }
    const at = now();
    crashTimes.push(at);
    while (crashTimes.length && at - crashTimes[0] > restartWindowMs) crashTimes.shift();
    if (permanent || crashTimes.length > restartLimit) {
      state = "disabled";
      disabledReason = reason;
      log(`read worker disabled after ${crashTimes.length} failures in ${Math.round(restartWindowMs / 1000)} s; reads stay on the service thread (${reason}).`);
    } else {
      log(`read worker stopped (${reason}); the next read restarts it.`);
    }
    failAll(() => fallbackError("READ_WORKER_UNAVAILABLE", `Read worker unavailable: ${reason}`));
  }

  function onMessage(myGeneration, message, fail) {
    if (myGeneration !== generation) return;
    switch (message?.type) {
      case "opened": {
        // The worker opened the library. The writer now commits a fresh token
        // (once per start, so a copy made since the last one lacks it), and
        // the worker must read it through that connection before it serves.
        if (state !== "starting" || !worker || boundGeneration === myGeneration) return;
        boundGeneration = myGeneration;
        if (typeof issueBinding !== "function") {
          fail("no read binding issuer", { permanent: true });
          return;
        }
        let token = null;
        try {
          token = issueBinding();
        } catch (error) {
          fail(`read binding not issued: ${error?.message || error}`);
          return;
        }
        try {
          worker.postMessage({ type: "bind", token });
        } catch (error) {
          fail(`bind failed: ${error?.message || error}`);
        }
        return;
      }
      case "ready":
        if (state === "starting") state = "ready";
        pump();
        return;
      case "startup-error":
        // A library this build cannot read without upgrading stays that way
        // for the runtime; anything else (a transient open failure) retries.
        fail(`startup failed: ${message.error?.code || ""} ${message.error?.message || ""}`.trim(), {
          permanent: message.error?.code === "READ_ONLY_LIBRARY_MISMATCH",
        });
        return;
      case "result":
      case "error": {
        const task = active;
        if (!task || task.id !== message.id) return;
        active = null;
        if (message.elapsedMs > SLOW_TASK_LOG_MS) {
          log(`read worker task ${task.method} took ${Math.round(message.elapsedMs)} ms.`);
        }
        if (message.type === "error") {
          const error = shareFallback(rebuildError(message.error));
          if (isReadWorkerFallback(error)) stats.fallbacks += 1;
          if (error.readWorkerNeedsWriter) log(`read worker: ${task.method} tried to write; served by the service thread instead.`);
          settleWaiters(task, (waiter) => waiter.reject(error));
        } else {
          stats.served += 1;
          const value = {
            bytes: Buffer.from(message.bytes.buffer, message.bytes.byteOffset, message.bytes.byteLength),
            revisionCounter: message.revisionCounter,
          };
          settleWaiters(task, (waiter) => waiter.resolve(value));
        }
        pump();
        return;
      }
      default:
    }
  }

  // Idle, the worker must not keep a process alive (a test, a CLI that
  // forgot to stop the runtime); while a task runs or waits it must, or a
  // caller awaiting it could see the process exit under it.
  function syncRef() {
    if (!worker) return;
    if (active || queue.length) worker.ref?.();
    else worker.unref?.();
  }

  function pump() {
    if (state !== "ready" || active || !worker) {
      syncRef();
      return;
    }
    while (queue.length) {
      const task = queue.shift();
      if (task.key && queuedByKey.get(task.key) === task) queuedByKey.delete(task.key);
      if (!task.waiters.length) continue; // every caller abandoned it
      active = task;
      syncRef();
      try {
        worker.postMessage(task.message);
      } catch (error) {
        active = null;
        rejectTask(task, fallbackError("READ_WORKER_UNAVAILABLE", `Read worker unavailable: ${error?.message || error}`));
        continue;
      }
      return;
    }
    syncRef();
  }

  function unavailable() {
    if (state === "closed") return fallbackError("READ_WORKER_CLOSED", "Read worker closed.");
    if (state === "disabled") return fallbackError("READ_WORKER_UNAVAILABLE", `Read worker disabled: ${disabledReason}`);
    // Down with no worker: spawn() failed synchronously. A task queued now
    // would wait for a worker nobody is starting.
    if (state === "down" || !worker) return fallbackError("READ_WORKER_UNAVAILABLE", "Read worker could not be started.");
    return null;
  }

  function dropIfAbandoned(task) {
    if (task.waiters.length || task === active) return;
    const index = queue.indexOf(task);
    if (index >= 0) queue.splice(index, 1);
    if (task.key && queuedByKey.get(task.key) === task) queuedByKey.delete(task.key);
    syncRef();
  }

  function enqueue({ method, message, key, signal }) {
    if (state === "closed" || state === "disabled") return Promise.reject(unavailable());
    if (signal?.aborted) return Promise.reject(abortError());
    if (state === "down") spawn();
    const blocked = unavailable();
    if (blocked) return Promise.reject(blocked);
    return new Promise((resolve, reject) => {
      let task = key ? queuedByKey.get(key) : null;
      if (!task) {
        if (queue.length >= maxQueue) {
          stats.fallbacks += 1;
          reject(fallbackError("READ_WORKER_UNAVAILABLE", "Read worker queue is full."));
          return;
        }
        const id = nextId++;
        task = { id, method, key, message: { ...message, id }, waiters: [] };
        queue.push(task);
        if (key) queuedByKey.set(key, task);
      }
      const waiter = { resolve, reject, detach: null };
      if (signal) {
        const onAbort = () => {
          const index = task.waiters.indexOf(waiter);
          if (index < 0) return;
          task.waiters.splice(index, 1);
          // Its queue slot is free at once, not when the worker reaches it.
          dropIfAbandoned(task);
          reject(abortError());
        };
        signal.addEventListener("abort", onAbort, { once: true });
        waiter.detach = () => signal.removeEventListener("abort", onAbort);
      }
      task.waiters.push(waiter);
      pump();
    });
  }

  const reader = {
    /** True while tasks can be sent (starting, running, or restartable). */
    get available() {
      return state !== "closed" && state !== "disabled";
    },
    get state() {
      return state;
    },
    get stats() {
      return { ...stats, queued: queue.length, active: active ? active.method : null };
    },
    /**
     * Runs `store[method](...args)` in the worker and resolves
     * `{ bytes, revisionCounter }`: `bytes` is the UTF-8 JSON of the result
     * (or of `{ [wrap]: result }`), `revisionCounter` the journaled library
     * revision read in the same snapshot when `snapshot` is set.
     */
    call(method, args = [], { wrap = null, snapshot = false, signal = null } = {}) {
      if (!READ_WORKER_METHODS.has(method)) {
        return Promise.reject(fallbackError("READ_WORKER_METHOD_UNSUPPORTED", `Method ${method} is not served by the read worker.`));
      }
      const normalizedArgs = Array.isArray(args) ? args : [args];
      // Calls merge only when their arguments are the same values the worker
      // would receive (structured clone), not merely the same JSON:
      // JSON.stringify maps undefined, NaN and Infinity alike to null.
      let key = null;
      try {
        key = serialize(["call", method, normalizedArgs, wrap || null, Boolean(snapshot)]).toString("base64");
      } catch {
        key = null;
      }
      return enqueue({
        method,
        key,
        signal,
        message: { type: "call", method, args: normalizedArgs, wrap: wrap || null, snapshot: Boolean(snapshot) },
      });
    },
    /** Starts the worker now instead of on the first task. */
    start() {
      if (state === "down") spawn();
      return reader;
    },
    /**
     * Stops the worker. Queued and running tasks are rejected as fallbacks,
     * so their routes finish on the writer (which reports the library closed
     * if it already is). The runtime calls this as soon as it starts shutting
     * down, before the HTTP server waits for open requests, and awaits it
     * before closing the writer. Resolves once the worker exited or, if a
     * native query keeps it busy, `closeTimeoutMs` later: terminate() takes
     * effect when that query returns, and the writer may close first (its
     * final checkpoint then leaves the WAL for the next open to recover).
     */
    close() {
      if (closePromise) return closePromise;
      const closing = worker;
      state = "closed";
      generation += 1;
      worker = null;
      failAll(() => fallbackError("READ_WORKER_CLOSED", "Read worker closed."));
      closePromise = (async () => {
        if (!closing) return;
        const exited = new Promise((resolveExit) => {
          closing.once?.("exit", resolveExit);
        });
        try {
          closing.ref?.();
          closing.postMessage({ type: "close" });
        } catch {
          // Already gone.
        }
        let timer = null;
        const timedOut = new Promise((resolveTimeout) => {
          timer = setTimeout(() => resolveTimeout("timeout"), closeTimeoutMs);
          timer.unref?.();
        });
        const outcome = await Promise.race([exited, timedOut]);
        clearTimeout(timer);
        if (outcome === "timeout") {
          // A native query cannot be interrupted; terminate takes effect when
          // it returns. Do not wait for that: the writer closes regardless.
          try { void closing.terminate?.(); } catch { /* already gone */ }
        }
      })();
      return closePromise;
    },
  };
  return reader;
}
