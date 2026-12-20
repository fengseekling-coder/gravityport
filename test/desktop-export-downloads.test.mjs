import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test } from "node:test";
import { observeExportDownloads } from "../desktop/export-downloads.mjs";

const origin = "http://localhost:8123";
const asset = origin + "/library/default/images/%E6%B5%8B%E8%AF%95.png";
const blob = "blob:" + origin + "/manifest";

function setup() {
  const results = [];
  const contents = Object.assign(new EventEmitter(), {
    session: new EventEmitter(),
    isDestroyed: () => contents.destroyed,
    send: (...args) => results.push(args),
  });
  observeExportDownloads(contents, () => origin);
  const start = (url, mime = "image/png", source = contents) => {
    const item = Object.assign(new EventEmitter(), { getURL: () => url, getMimeType: () => mime });
    contents.session.emit("will-download", {}, item, source);
    return (state) => item.emit("done", {}, state);
  };
  return { start, results, contents };
}

test("exports report the completed download only, including overlapping saves and cancellation", () => {
  const { start, results } = setup();
  const done = start(asset);
  const manifestDone = start(blob, "application/json");
  start(asset)("cancelled");
  start(blob, "application/json")("cancelled");
  assert.deepEqual(results, []);
  manifestDone("completed");
  done("completed");
  start(asset)("interrupted");
  assert.deepEqual(results, [["export-result", "group"], ["export-result", "asset"], ["export-result", "failed"]]);
});

test("other windows, unrelated downloads and destroyed renderers do not receive export results", () => {
  const { start, results, contents } = setup();
  start(asset, "image/png", {})("completed");
  start(asset.replace(origin, "https://example.org"))("completed");
  start(blob, "application/pdf")("completed");
  start(origin + "/unrelated")("completed");
  const done = start(asset);
  contents.destroyed = true;
  contents.emit("destroyed");
  done("completed");
  assert.equal(contents.session.listenerCount("will-download"), 0);
  assert.deepEqual(results, []);
});
