import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { appFragment } from "./helpers/app-fragment.mjs";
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

// Execute the renderer's actual click handler, subscription and expiry effect
// together with the main-process observer. No window or clipboard is needed.
function exportRenderer(desktop = true) {
  const { start, contents } = setup();
  const saves = [];
  const events = new EventEmitter();
  contents.send = (...args) => events.emit(...args);
  const state = [];
  const effects = [];
  let next, hook, expire;
  const identity = text => text;
  const env = {
    desktopAPI: () => desktop && ({
      onExportResult(callback) {
        events.on("export-result", callback);
        return () => events.off("export-result", callback);
      },
    }),
    document: {
      createElement: () => ({ click() { saves.push(start(this.href, this.href === blob ? "application/json" : "image/png")); }, remove() {} }),
      body: { appendChild() {} },
    },
    tr: identity, translate: identity, language: "zh", importing: false,
    useState(initial) {
      const i = next++;
      if (!(i in state)) state[i] = initial;
      return [state[i], update => { state[i] = typeof update === "function" ? update(state[i]) : update; }];
    },
    useEffect(effect, deps) {
      const i = hook++;
      if (effects[i] && deps.every((v, j) => Object.is(v, effects[i].deps[j]))) return;
      effects[i]?.cleanup?.();
      effects[i] = { deps, cleanup: effect() };
    },
    setTimeout(fn, duration) { expire = { fn, duration }; },
    clearTimeout() {},
  };
  function draw() {
    next = hook = 0;
    const current = appFragment("  const [foregroundToast,", "  const [expandedSections,", env,
      "{ toast, foregroundToast, setToast, setExportToasts }");
    const scope = { ...env, ...current };
    const actions = appFragment("  const notify = (text: string)", "  // A toast whose action", scope, "{ notify, notifyExport }");
    appFragment("  useEffect(() => {\n    // An import in progress", "  // Collapsed tag-row", scope, "null");
    return { ...current, ...actions };
  }
  const save = () => {
    const exportAsset = appFragment("  const exportAsset = ", "  const revealAssetPath = ", { ...env, ...draw() }, "exportAsset");
    exportAsset({ image_url: asset, name: "测试.png" });
    return saves.pop();
  };
  const saveGroup = async () => {
    const done = Promise.withResolvers();
    appFragment('if (id === "group-export")', 'else if (id === "group-merge")', {
      ...env, ...draw(), id: "group-export", project: "default", name: "分组", exportingGroup: "",
      fetchRawGroupAssets: async () => [], groupExportFilename: identity, sanitizeAssetForExport: identity,
      URL: { createObjectURL: () => blob }, window: { setTimeout() {} },
      setExportingGroup: name => { if (!name) done.resolve(); },
    }, "null");
    await done.promise;
    return saves.pop();
  };
  return { draw, save, saveGroup, expire: () => expire };
}

test("the renderer waits for a completed save and never announces cancellation or browser clicks", () => {
  const ui = exportRenderer();
  const done = ui.save();
  assert.equal(ui.draw().toast, null);
  done("cancelled");
  assert.equal(ui.draw().toast, null);
  ui.save()("completed");
  assert.equal(ui.draw().toast.text, "已导出");
  const browser = exportRenderer(false);
  browser.save();
  assert.equal(browser.draw().toast, null);
});

test("group generation and save completion remain distinct in both environments", async () => {
  const ui = exportRenderer();
  const done = await ui.saveGroup();
  assert.equal(ui.draw().toast, null);
  done("completed");
  assert.equal(ui.draw().toast.text, "已导出分组");
  const browser = exportRenderer(false);
  await browser.saveGroup();
  assert.equal(browser.draw().toast.text, "已生成分组清单");
});

test("late export results wait for the full undo toast, then appear in completion order", async () => {
  const ui = exportRenderer();
  const assetDone = ui.save();
  const groupDone = await ui.saveGroup();
  const failed = ui.save();
  const undo = { text: "已移到回收站", duration: 6000, action: { label: "撤销", run() {} } };
  ui.draw().setToast(undo);
  assert.equal(ui.draw().toast, undo);
  const undoTimer = ui.expire();
  groupDone("completed");
  failed("interrupted");
  assetDone("completed");
  assert.equal(ui.draw().toast, undo);
  assert.equal(ui.expire(), undoTimer);
  assert.equal(undoTimer.duration, 6000);
  ui.expire().fn();
  for (const message of ["已导出分组", "无法导出", "已导出"]) {
    assert.equal(ui.draw().toast.text, message);
    assert.equal(ui.expire().duration, 2600);
    ui.expire().fn();
  }
  assert.equal(ui.draw().toast, null);
});
