/**
 * Flow's image editor (flow.google.com/project/<uuid>/edit/<uuid>, seen
 * 2026-12-09) paints the picture on a canvas, so Chrome offers no image menu
 * there. The extension adds a page-level item limited to editor pages; the
 * page script then saves the picture the editor shows
 * (web-capture-flow-tiles.test.mjs covers that side).
 */

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";

import { createBackgroundHarness } from "./helpers/background-harness.mjs";

const extensionRoot = new URL("../extensions/chatgpt-web-capture/", import.meta.url);
const providerPolicySource = await readFile(new URL("provider-policy.js", extensionRoot), "utf8");

function policy() {
  const sandbox = { URL };
  vm.runInNewContext(providerPolicySource, sandbox, { filename: "provider-policy.js" });
  return sandbox.MosaProviderPolicy;
}

// Chrome's match patterns as the menu uses them: a literal https scheme and
// host, and a path in which "*" matches any run of characters.
function matchesPattern(pattern, value) {
  const parts = /^https:\/\/([^/]+)(\/.*)$/.exec(pattern);
  assert.ok(parts, `unexpected pattern shape: ${pattern}`);
  const url = new URL(value);
  if (url.protocol !== "https:" || url.host !== parts[1]) return false;
  const escaped = parts[2].split("*").map((piece) => piece.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  return new RegExp(`^${escaped.join(".*")}$`).test(url.pathname + url.search);
}

const EDITOR_PAGES = [
  "https://flow.google.com/project/p1/edit/e1",
  "https://labs.google/fx/tools/flow/project/p1/edit/e1",
  "https://labs.google/fx/en/tools/flow/project/p1/edit/e1",
  "https://labs.google/flow/project/p1/edit/e1",
];
const OTHER_PAGES = [
  "https://flow.google.com/",
  "https://flow.google.com/project/p1",
  "https://labs.google/fx/tools/flow/project/p1",
  "https://labs.google/fx/tools/whisk/project/p1/edit/e1",
  "http://flow.google.com/project/p1/edit/e1",
  "https://chatgpt.com/project/p1/edit/e1",
];

test("Flow editor pages are recognized alike by the page check and the menu's patterns", () => {
  const { isFlowEditorPageUrl, FLOW_EDITOR_DOCUMENT_PATTERNS } = policy();
  for (const url of EDITOR_PAGES) {
    assert.equal(isFlowEditorPageUrl(url), true, url);
    assert.ok(FLOW_EDITOR_DOCUMENT_PATTERNS.some((pattern) => matchesPattern(pattern, url)), url);
  }
  for (const url of OTHER_PAGES) {
    assert.equal(isFlowEditorPageUrl(url), false, url);
    assert.equal(FLOW_EDITOR_DOCUMENT_PATTERNS.some((pattern) => matchesPattern(pattern, url)), false, url);
  }
});

test("background: the editor item is a page item on Flow editor pages only, and asks the tab to save the shown picture", async () => {
  const harness = await createBackgroundHarness({ appOnline: true });
  await harness.triggerInstalled({ reason: "install" });
  const item = harness.createdContextMenus.find((menu) => menu.id === "mosa-save-flow-editor-image");
  assert.ok(item, "the editor item is created");
  assert.deepEqual([...item.contexts], ["page"]);
  assert.deepEqual([...item.documentUrlPatterns], [...policy().FLOW_EDITOR_DOCUMENT_PATTERNS]);
  const imageItem = harness.createdContextMenus.find((menu) => menu.id === "mosa-save-image");
  assert.equal(item.title, imageItem.title, "the same words as the image item it stands in for");

  const sent = [];
  harness.chrome.tabs.sendMessage = async (tabId, message) => {
    sent.push(JSON.parse(JSON.stringify({ tabId, message })));
    return { ok: true };
  };
  for (const listener of harness.listeners.contextMenu) {
    await listener({ menuItemId: "mosa-save-flow-editor-image", pageUrl: EDITOR_PAGES[0] }, { id: 7 });
  }
  assert.deepEqual(sent, [{ tabId: 7, message: { type: "mosa.capture.saveFlowEditorImage" } }]);
});
