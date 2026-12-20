// Entry of the resident read worker. The service thread owns the queue and
// sends one task at a time (lib/sqlite-read-worker.mjs); this thread runs it
// against a read-only store built from the same code as the writer, inside a
// single read transaction, and hands back the JSON body already encoded.
//
// Protocol (service thread → worker):
//   { type: "call", id, method, args, wrap, snapshot }
//   { type: "close" }
// Worker → service thread:
//   { type: "ready" } | { type: "startup-error", error }
//   { type: "result", id, bytes, revisionCounter, elapsedMs }  (bytes transferred)
//   { type: "error", id, error }
//   { type: "closed" }
import { parentPort, workerData } from "node:worker_threads";
import { createSqliteAssetStore } from "./sqlite-asset-store.mjs";
import { READ_WORKER_METHODS } from "./sqlite-read-worker-methods.mjs";

const encoder = new TextEncoder();
// Test-only hooks (task roworker), both inside a task's read transaction,
// after the snapshot's revision counter was read and before the method runs:
// testDelayMs holds every task that long (the service thread must stay free
// meanwhile); testGate, a SharedArrayBuffer, holds the first task until the
// test has committed writes (the page must not see them): the worker sets
// slot 0 and waits for slot 1.
const testDelayMs = Number(workerData?.testDelayMs) > 0 ? Number(workerData.testDelayMs) : 0;
const testGate = workerData?.testGate instanceof SharedArrayBuffer ? new Int32Array(workerData.testGate) : null;

let store = null;
let closing = false;
// Calls are served only once the service thread's binding check passed.
let bound = false;

function serializeError(error) {
  const serialized = {
    name: typeof error?.name === "string" ? error.name : "Error",
    message: error instanceof Error ? error.message : String(error),
  };
  // AssetStoreError and friends carry their HTTP mapping (statusCode, code,
  // expose) and sometimes detail fields as own properties; keep every
  // primitive one so the service thread can rebuild an equivalent error.
  if (error && typeof error === "object") {
    for (const [key, value] of Object.entries(error)) {
      if (key === "stack" || key === "message" || key === "name") continue;
      if (value === null || ["string", "number", "boolean"].includes(typeof value)) serialized[key] = value;
    }
  }
  if (typeof error?.code === "string") serialized.code = error.code;
  return serialized;
}

function encodeJson(value) {
  const text = value === undefined ? "" : JSON.stringify(value);
  return encoder.encode(text === undefined ? "" : text);
}

function holdForTest() {
  if (testDelayMs) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, testDelayMs);
  if (testGate && Atomics.load(testGate, 1) === 0) {
    Atomics.store(testGate, 0, 1);
    Atomics.notify(testGate, 0);
    Atomics.wait(testGate, 1, 0, 10_000);
  }
}

async function runCall({ id, method, args, wrap, snapshot }) {
  const started = performance.now();
  if (!READ_WORKER_METHODS.has(method) || typeof store[method] !== "function") {
    const error = new Error(`Method ${method} is not served by the read worker.`);
    error.code = "READ_WORKER_METHOD_UNSUPPORTED";
    throw error;
  }
  const { value, revisionCounter } = await store.runInReadSnapshot(() => {
    holdForTest();
    return store[method](...(Array.isArray(args) ? args : []));
  });
  const bytes = encodeJson(wrap ? { [wrap]: value } : value);
  parentPort.postMessage({
    type: "result",
    id,
    bytes,
    revisionCounter: snapshot ? revisionCounter : null,
    elapsedMs: performance.now() - started,
  }, [bytes.buffer]);
}

function close() {
  if (closing) return;
  closing = true;
  try {
    store?.close();
  } catch {
    // Already closed; the process is leaving anyway.
  }
  store = null;
  parentPort.postMessage({ type: "closed" });
  parentPort.close();
}

// The writer commits a fresh token after this connection was opened; only a
// connection to the writer's own database file can read it now. This holds
// even if the path led elsewhere for a moment during the open (and the
// identity stats around it did not notice), or the other file is a copy that
// carries an earlier token.
function bind(token) {
  try {
    if (!store.verifyReadBinding(token)) {
      const error = new Error("Read-only library connection refused: it does not see the writer's read binding.");
      error.code = "READ_ONLY_LIBRARY_MISMATCH";
      throw error;
    }
    bound = true;
    parentPort.postMessage({ type: "ready" });
  } catch (error) {
    parentPort.postMessage({ type: "startup-error", error: serializeError(error) });
    close();
  }
}

parentPort.on("message", async (message) => {
  if (message?.type === "close") {
    close();
    return;
  }
  if (closing || !store) return;
  if (message?.type === "bind") {
    if (!bound) bind(message.token);
    return;
  }
  if (!bound) return;
  try {
    if (message?.type === "call") await runCall(message);
  } catch (error) {
    if (!closing) parentPort.postMessage({ type: "error", id: message?.id, error: serializeError(error) });
  }
});

try {
  const { storeOptions } = workerData;
  // The writer's file identity is not optional for the worker.
  if (!storeOptions?.expectedDatabaseIdentity) {
    const error = new Error("Read worker started without the writer's database identity.");
    error.code = "READ_ONLY_LIBRARY_MISMATCH";
    throw error;
  }
  store = createSqliteAssetStore({ ...storeOptions, readOnly: true });
  // Ready only after the binding check (see bind above).
  parentPort.postMessage({ type: "opened" });
} catch (error) {
  parentPort.postMessage({ type: "startup-error", error: serializeError(error) });
  parentPort.close();
}
