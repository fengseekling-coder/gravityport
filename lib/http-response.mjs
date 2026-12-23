export class HttpError extends Error {
  constructor(statusCode, code, message) {
    super(message);
    this.statusCode = statusCode;
    this.code = code;
  }
}

export function readJson(req, maxBytes = 5 * 1024 * 1024) {
  return new Promise((resolveBody, rejectBody) => {
    const chunks = [];
    let totalBytes = 0;
    let rejected = false;
    const maxSize = Number.isFinite(maxBytes) ? Math.max(1024, maxBytes) : 5 * 1024 * 1024;
    req.on("data", (chunk) => {
      if (rejected) return;
      totalBytes += Buffer.byteLength(chunk);
      if (totalBytes > maxSize) {
        rejected = true;
        rejectBody(new HttpError(413, "REQUEST_BODY_TOO_LARGE", "Request body too large."));
        req.resume();
        return;
      }
      chunks.push(Buffer.from(chunk));
    });
    req.on("end", () => {
      if (rejected) return;
      const body = Buffer.concat(chunks).toString("utf8");
      let parsed;
      try {
        parsed = body ? JSON.parse(body) : {};
      } catch {
        rejectBody(new HttpError(400, "INVALID_JSON_BODY", "Invalid JSON in request body."));
        return;
      }
      // Every readJson route reads object properties off the body, so null /
      // arrays / scalars would otherwise surface as TypeError 500s downstream.
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        const received = parsed === null ? "null" : Array.isArray(parsed) ? "array" : typeof parsed;
        rejectBody(new HttpError(400, "INVALID_JSON_BODY_TYPE", `Request body must be a JSON object (received ${received}).`));
        return;
      }
      resolveBody(parsed);
    });
    req.on("error", (error) => {
      if (!rejected) rejectBody(error);
    });
  });
}

export function readBytes(req, maxBytes = 5 * 1024 * 1024) {
  return new Promise((resolveBody, rejectBody) => {
    const chunks = [];
    let totalBytes = 0;
    let rejected = false;
    const maxSize = Number.isFinite(maxBytes) ? Math.max(1024, maxBytes) : 5 * 1024 * 1024;
    req.on("data", (chunk) => {
      if (rejected) return;
      totalBytes += Buffer.byteLength(chunk);
      if (totalBytes > maxSize) {
        rejected = true;
        rejectBody(new HttpError(413, "REQUEST_BODY_TOO_LARGE", "Request body too large."));
        req.resume();
        return;
      }
      chunks.push(Buffer.from(chunk));
    });
    req.on("end", () => {
      if (!rejected) resolveBody(Buffer.concat(chunks));
    });
    req.on("error", (error) => {
      if (!rejected) rejectBody(error);
    });
  });
}

/**
 * A JSON body already encoded to UTF-8 bytes, typically by the resident read
 * worker (lib/sqlite-read-worker.mjs), so the service thread neither parses
 * nor re-stringifies it. `sendJson` writes the bytes as they are.
 */
export class EncodedJson {
  constructor(bytes) {
    this.bytes = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }

  /**
   * `{...encoded, [key]: value}` without decoding: the field is appended as
   * the object's last member, so a key already present is overridden exactly
   * as an object spread would (JSON.parse keeps the last duplicate).
   */
  withField(key, value) {
    const bytes = this.bytes;
    const end = bytes.lastIndexOf(0x7d); // "}"
    if (end < 0 || bytes[0] !== 0x7b) throw new Error("EncodedJson.withField needs a JSON object body.");
    let index = end - 1;
    while (index > 0 && (bytes[index] === 0x20 || bytes[index] === 0x0a || bytes[index] === 0x0d || bytes[index] === 0x09)) index -= 1;
    const empty = index === 0;
    const member = `${empty ? "" : ","}${JSON.stringify(key)}:${JSON.stringify(value === undefined ? null : value)}}`;
    return new EncodedJson(Buffer.concat([bytes.subarray(0, end), Buffer.from(member, "utf8")]));
  }
}

export function sendJson(res, statusCode, payload) {
  res.statusCode = statusCode;
  res.setHeader("content-type", "application/json; charset=utf-8");
  res.end(payload instanceof EncodedJson ? payload.bytes : JSON.stringify(payload));
}

export function pipeStreamToResponse(stream, res, { errorStatusCode = 500, errorPayload = { error: "Stream unavailable" } } = {}) {
  const releaseStream = () => {
    stream.unpipe?.(res);
    if (!stream.destroyed) stream.destroy?.();
  };
  // On Windows an abandoned HTTP/media response otherwise keeps the backing
  // file handle alive until the read stream naturally drains. Releasing it as
  // soon as Chromium closes the response makes subsequent trash/purge cleanup
  // deterministic, especially for long-running video range requests.
  res.once("close", releaseStream);
  res.once("finish", () => res.removeListener("close", releaseStream));
  stream.once("error", (error) => {
    releaseStream();
    if (res.writableEnded || res.destroyed) return;
    if (!res.headersSent) {
      sendJson(res, errorStatusCode, errorPayload);
      return;
    }
    res.destroy(error);
  });
  stream.pipe(res);
}
