// Entry of the resident read worker. The service thread owns the queue and
// sends one task at a time (lib/sqlite-read-worker.mjs); this thread runs it
// against a read-only store built from the same code as the writer, inside a
// single read transaction, and hands back the JSON body already encoded.
//
// Protocol (service thread → worker):
//   { type: "call", id, method, args, wrap, snapshot }
//   { type: "navigation", id, projectId }
//   { type: "close" }
// Worker → service thread:
//   { type: "ready" } | { type: "startup-error", error }
//   { type: "result", id, bytes, revisionCounter, elapsedMs }  (bytes transferred)
//   { type: "navigation-result", id, result, elapsedMs }
//   { type: "error", id, error }
//   { type: "closed" }
import { parentPort, workerData } from "node:worker_threads";
import { createSqliteAssetStore } from "./sqlite-asset-store.mjs";
import { READ_WORKER_METHODS } from "./sqlite-read-worker-methods.mjs";

const encoder = new TextEncoder();
// Test-only hook (task roworker): holds every task this long before it runs,
// so a test can keep the worker busy and watch the service thread stay free.
const testDelayMs = Number(workerData?.testDelayMs) > 0 ? Number(workerData.testDelayMs) : 0;

let store = null;
let closing = false;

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
}

async function runCall({ id, method, args, wrap, snapshot }) {
  const started = performance.now();
  if (!READ_WORKER_METHODS.has(method) || typeof store[method] !== "function") {
    const error = new Error(`Method ${method} is not served by the read worker.`);
    error.code = "READ_WORKER_METHOD_UNSUPPORTED";
    throw error;
  }
  holdForTest();
  const { value, revisionCounter } = await store.runInReadSnapshot(
    () => store[method](...(Array.isArray(args) ? args : [])),
  );
  const bytes = encodeJson(wrap ? { [wrap]: value } : value);
  parentPort.postMessage({
    type: "result",
    id,
    bytes,
    revisionCounter: snapshot ? revisionCounter : null,
    elapsedMs: performance.now() - started,
  }, [bytes.buffer]);
}

function runNavigation({ id, projectId }) {
  const started = performance.now();
  holdForTest();
  const result = store.readNavigationSnapshot(projectId);
  parentPort.postMessage({ type: "navigation-result", id, result, elapsedMs: performance.now() - started });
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

parentPort.on("message", async (message) => {
  if (message?.type === "close") {
    close();
    return;
  }
  if (closing || !store) return;
  try {
    if (message?.type === "call") await runCall(message);
    else if (message?.type === "navigation") runNavigation(message);
  } catch (error) {
    if (!closing) parentPort.postMessage({ type: "error", id: message?.id, error: serializeError(error) });
  }
});

try {
  store = createSqliteAssetStore({ ...workerData.storeOptions, readOnly: true });
  parentPort.postMessage({ type: "ready" });
} catch (error) {
  parentPort.postMessage({ type: "startup-error", error: serializeError(error) });
  parentPort.close();
}
