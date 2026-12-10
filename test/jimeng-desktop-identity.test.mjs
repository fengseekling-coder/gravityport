import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { mapJimengReceiptKey, parseJimengReceiptKey } from "../lib/jimeng-desktop-identity.js";

const sha32 = (text) => createHash("sha256").update(text).digest("hex").slice(0, 32);
const receiptKey = (provider, resource, rendition = "main") => JSON.stringify([provider, JSON.stringify(resource), rendition]);

test("creation, motion and marketing keys map the item to the extension's identity and the session to its stack key", () => {
  for (const provider of ["creation", "motion", "marketing"]) {
    const identity = mapJimengReceiptKey(receiptKey(provider, ["20297433960204", "record-1", "item-9"]));
    assert.equal(identity.providerAssetId, "item-9");
    assert.equal(identity.conversationId, "record-1");
    assert.equal(identity.generationContextId, "record-1");
    assert.equal(identity.generationSessionId, "20297433960204");
    assert.equal(identity.kind, "creation");
  }
});

test("an empty or zero session id falls back to the generation record id, and numeric session ids are accepted", () => {
  assert.equal(mapJimengReceiptKey(receiptKey("creation", ["", "record-1", "item-1"])).generationSessionId, "record-1");
  assert.equal(mapJimengReceiptKey(receiptKey("creation", ["0", "record-1", "item-1"])).generationSessionId, "record-1");
  assert.equal(mapJimengReceiptKey(receiptKey("creation", [0, "record-1", "item-1"])).generationSessionId, "record-1");
  assert.equal(mapJimengReceiptKey(receiptKey("creation", [20297433960, "record-1", "item-1"])).generationSessionId, "20297433960");
});

test("a non-main rendition of a creation item keeps its own identity", () => {
  assert.equal(mapJimengReceiptKey(receiptKey("creation", ["1", "r", "item"], "main")).providerAssetId, "item");
  assert.equal(mapJimengReceiptKey(receiptKey("creation", ["1", "r", "item"], "hd")).providerAssetId, "item:hd");
});

test("canvas resources map to a canvas-scoped id and a project stack", () => {
  const main = mapJimengReceiptKey(receiptKey("canvas", ["resource", "proj-1", "res-1"]));
  assert.equal(main.providerAssetId, "canvas:res-1");
  assert.equal(main.generationSessionId, "canvas:proj-1");
  assert.equal(main.conversationId, null);
  assert.equal(main.groupKey, "proj-1");
  assert.equal(mapJimengReceiptKey(receiptKey("canvas", ["resource", "proj-1", "res-1"], "output:2")).providerAssetId, "canvas:res-1:output:2");
});

test("novel and unknown providers hash the receipt key; the stack key hashes the folder", () => {
  const key = receiptKey("novel", [JSON.stringify(["", ["project", "p"]]), JSON.stringify(["t", "r"]), "artifact-1"]);
  const identity = mapJimengReceiptKey(key, { directoryPath: "/Users/x/Downloads/即梦/短剧工作室" });
  assert.equal(identity.providerAssetId, `novel:${sha32(key)}`);
  assert.equal(identity.generationSessionId, `novel:${sha32("/Users/x/Downloads/即梦/短剧工作室")}`);
  assert.equal(identity.sharedSceneDirectory, true);
  const future = receiptKey("sketch", ["a", "b"]);
  assert.equal(mapJimengReceiptKey(future).providerAssetId, `sketch:${sha32(future)}`);
});

test("a canvas key that is not a resource (a node preview) takes the generic rule", () => {
  const key = receiptKey("canvas", ["node", "proj-1", "node-1"], "preview:1");
  const identity = mapJimengReceiptKey(key, { directoryPath: "/x" });
  assert.equal(identity.kind, "generic");
  assert.equal(identity.providerAssetId, `canvas:${sha32(key)}`);
});

test("keys with a wrong shape carry no identity at all", () => {
  const bad = [
    "not json",
    JSON.stringify(["creation", "x"]),
    JSON.stringify(["creation", "x", "main", "extra"]),
    JSON.stringify(["Creation", "[]", "main"]),
    JSON.stringify(["creation", "", "main"]),
    JSON.stringify(["creation", 5, "main"]),
    receiptKey("creation", ["s", "r"]),
    receiptKey("creation", ["s", "r", "i", "j"]),
    receiptKey("creation", ["s", "", "i"]),
    JSON.stringify(["creation", "not json", "main"]),
    receiptKey("canvas", ["resource", "p"]),
    receiptKey("canvas", ["resource", "", "r"]),
  ];
  for (const key of bad) {
    const identity = mapJimengReceiptKey(key);
    assert.equal(identity.providerAssetId, null, key);
    assert.equal(identity.generationSessionId, null, key);
  }
  assert.equal(mapJimengReceiptKey(undefined).kind, "unrecognized");
  assert.equal(parseJimengReceiptKey(JSON.stringify(["creation", "[]", "main"]))?.[0], "creation");
});
