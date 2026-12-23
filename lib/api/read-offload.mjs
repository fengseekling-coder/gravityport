// Route-side helpers for the resident read worker (lib/sqlite-read-worker.mjs).
//
// A route hands over the store method it would have called. When the runtime
// has a read worker, the method runs there and the response body comes back
// already encoded; otherwise, or when the worker answers "run it on the
// writer", the route's own fallback runs exactly the code it ran before.
// Every response these helpers produce carries `X-GravityPort-Read-Path:
// worker | main`, so tests and the packaged smoke can see which one served it.
import { EncodedJson } from "../http-response.mjs";
import { isReadWorkerFallback } from "../sqlite-read-worker.mjs";

export const READ_PATH_HEADER = "x-gravityport-read-path";
const SNAPSHOT_ATTEMPTS = 3;

/** Aborts when the HTTP client goes away before its response is complete. */
export function responseAbortSignal(res) {
  if (!res || typeof res.once !== "function") return null;
  if (res.__gravityportAbortSignal) return res.__gravityportAbortSignal;
  const controller = new AbortController();
  res.once("close", () => {
    if (!res.writableEnded) controller.abort();
  });
  Object.defineProperty(res, "__gravityportAbortSignal", { value: controller.signal });
  return controller.signal;
}

function markReadPath(res, path) {
  if (res && typeof res.setHeader === "function" && !res.headersSent) res.setHeader(READ_PATH_HEADER, path);
}

function readerOf(context) {
  const reader = context?.readWorker;
  return reader && reader.available ? reader : null;
}

/**
 * The writer's answer for callers whose worker task failed over. Callers that
 * shared one worker task get one error instance with one `fallbackShare`
 * slot (lib/sqlite-read-worker.mjs), so the writer runs the read once for
 * all of them rather than once per caller: when the worker closes or fails
 * with many requests queued, the service thread must not repeat the same
 * query for each. `run` starts after the failure, so its result is current
 * for every caller that is still waiting.
 */
function sharedFallback(error, run) {
  const share = error?.fallbackShare;
  if (!share) return run();
  share.promise ??= (async () => run())();
  return share.promise;
}

/**
 * `store[method](...args)` (wrapped as `{ [wrap]: result }` when `wrap` is
 * set) as a body for sendJson: an EncodedJson from the worker, or the object
 * the fallback produced on the service thread.
 */
export async function readThroughWorker({ context, res, method, args, wrap = null, fallback }) {
  const reader = readerOf(context);
  let failedOver = null;
  if (reader) {
    try {
      const { bytes } = await reader.call(method, args, { wrap, signal: responseAbortSignal(res) });
      markReadPath(res, "worker");
      return new EncodedJson(bytes);
    } catch (error) {
      if (!isReadWorkerFallback(error)) throw error;
      failedOver = error;
    }
  }
  markReadPath(res, "main");
  const value = await sharedFallback(failedOver, fallback);
  return wrap ? { [wrap]: value } : value;
}

function revisionParts(revision) {
  const text = String(revision ?? "");
  const separator = text.indexOf(":");
  if (separator < 0) return { counter: Number(text), dataVersion: "" };
  return { counter: Number(text.slice(0, separator)), dataVersion: text.slice(separator + 1) };
}

/**
 * A page and the library revision it reflects (`{ ...page, revision }`).
 *
 * The revision string is `${journal counter}:${writer data_version}`; only the
 * writer can produce it, so both reads around the page stay here (they also
 * flush the derivative journal, a write). A page read on the service thread
 * is accepted when the two reads match, as before. A page read by the worker
 * comes with the counter read in its own snapshot and is accepted only when
 * that counter equals the counter after and the writer's data_version did
 * not move (no other connection committed meanwhile): the snapshot then holds
 * every journaled write up to the revision it is labelled with. A journaled
 * write the writer made while the worker read is fine as long as the
 * snapshot already contains it. Otherwise retry; after the last attempt the
 * page goes out with `revision: null`, as it always has.
 *
 * When the worker fails over, the whole snapshot (both revision reads and
 * the page) runs on the writer, once for every caller of that worker task.
 */
export async function readStableSnapshot({ store, context, res, projectId, method, args, fallback }) {
  if (typeof store.libraryRevision !== "function") return fallback();
  const reader = readerOf(context);
  if (reader) {
    try {
      const body = await workerSnapshot({ store, reader, res, projectId, method, args });
      markReadPath(res, "worker");
      return body;
    } catch (error) {
      if (!isReadWorkerFallback(error)) throw error;
      markReadPath(res, "main");
      return { ...(await sharedFallback(error, () => mainSnapshot({ store, projectId, fallback }))) };
    }
  }
  markReadPath(res, "main");
  return mainSnapshot({ store, projectId, fallback });
}

async function workerSnapshot({ store, reader, res, projectId, method, args }) {
  const signal = responseAbortSignal(res);
  for (let attempt = 0; attempt < SNAPSHOT_ATTEMPTS; attempt += 1) {
    const before = revisionParts(await store.libraryRevision(projectId));
    const fromWorker = await reader.call(method, args, { snapshot: true, signal });
    const afterText = String(await store.libraryRevision(projectId));
    const after = revisionParts(afterText);
    if (before.dataVersion === after.dataVersion && fromWorker.revisionCounter === after.counter) {
      return new EncodedJson(fromWorker.bytes).withField("revision", afterText);
    }
  }
  const last = await reader.call(method, args, { snapshot: true, signal });
  return new EncodedJson(last.bytes).withField("revision", null);
}

async function mainSnapshot({ store, projectId, fallback }) {
  for (let attempt = 0; attempt < SNAPSHOT_ATTEMPTS; attempt += 1) {
    const before = String(await store.libraryRevision(projectId));
    const page = await fallback();
    const after = String(await store.libraryRevision(projectId));
    if (before === after) return { ...page, revision: after };
  }
  return { ...(await fallback()), revision: null };
}
