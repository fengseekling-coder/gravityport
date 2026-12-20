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
 * `store[method](...args)` (wrapped as `{ [wrap]: result }` when `wrap` is
 * set) as a body for sendJson: an EncodedJson from the worker, or the object
 * the fallback produced on the service thread.
 */
export async function readThroughWorker({ context, res, method, args, wrap = null, fallback }) {
  const reader = readerOf(context);
  if (reader) {
    try {
      const { bytes } = await reader.call(method, args, { wrap, signal: responseAbortSignal(res) });
      markReadPath(res, "worker");
      return new EncodedJson(bytes);
    } catch (error) {
      if (!isReadWorkerFallback(error)) throw error;
    }
  }
  markReadPath(res, "main");
  const value = await fallback();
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
 */
export async function readStableSnapshot({ store, context, res, projectId, method, args, fallback }) {
  if (typeof store.libraryRevision !== "function") return fallback();
  let reader = readerOf(context);
  const signal = reader ? responseAbortSignal(res) : null;
  const loadFromWorker = async () => {
    try {
      return await reader.call(method, args, { snapshot: true, signal });
    } catch (error) {
      if (!isReadWorkerFallback(error)) throw error;
      reader = null;
      return null;
    }
  };
  for (let attempt = 0; attempt < SNAPSHOT_ATTEMPTS; attempt += 1) {
    const before = String(await store.libraryRevision(projectId));
    const fromWorker = reader ? await loadFromWorker() : null;
    const page = fromWorker ? null : await fallback();
    const after = String(await store.libraryRevision(projectId));
    if (fromWorker) {
      const b = revisionParts(before);
      const a = revisionParts(after);
      if (b.dataVersion === a.dataVersion && fromWorker.revisionCounter === a.counter) {
        markReadPath(res, "worker");
        return new EncodedJson(fromWorker.bytes).withField("revision", after);
      }
    } else if (before === after) {
      markReadPath(res, "main");
      return { ...page, revision: after };
    }
  }
  const last = reader ? await loadFromWorker() : null;
  if (last) {
    markReadPath(res, "worker");
    return new EncodedJson(last.bytes).withField("revision", null);
  }
  markReadPath(res, "main");
  return { ...(await fallback()), revision: null };
}
