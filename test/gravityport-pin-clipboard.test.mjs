import assert from "node:assert/strict";
import test from "node:test";
import { appFragment } from "./helpers/app-fragment.mjs";

const pin = id => ({ image: { url: `https://i.pinimg.com/${id}.jpg` } });

function pinActions(writeClipboardRemoteImage) {
  const moves = [];
  const notices = [];
  let turn = 0;
  const scope = {
    project: "test",
    cutIdsRef: { current: ["old"] },
    notify: message => notices.push(message),
    moveAssetsToStack: async (_, ids, stack) => {
      moves.push({ ids, stack });
      return { succeeded: 0 };
    },
    desktopAPI: () => ({ writeClipboardRemoteImage }),
    takeClipboardTurn: () => ++turn,
    isClipboardTurn: current => current === turn,
  };
  const copy = appFragment("const runPinterestPinMenuAction =", "const openLearningLibraryMenu =", scope, "runPinterestPinMenuAction");
  const paste = appFragment("const pasteCut =", "const assignSelectionToGroup =", scope, "pasteCut");
  return { copy, paste, moves, notices };
}

test("copying a Pin image cancels the library cut before paste can move it", async () => {
  const copied = [];
  const actions = pinActions(async url => { copied.push(url); return { ok: true }; });
  actions.copy(pin("B"), "pinterest-copy-image");
  await Promise.resolve();
  actions.paste("other");
  assert.deepEqual(copied, ["https://i.pinimg.com/B.jpg"]);
  assert.deepEqual(actions.moves, []);
});

test("a late Pin copy result cannot replace the latest copy notice", async () => {
  const pending = [];
  const actions = pinActions(() => new Promise(resolve => pending.push(resolve)));
  actions.copy(pin("A"), "pinterest-copy-image");
  actions.copy(pin("B"), "pinterest-copy-image");
  pending[1]({ ok: true });
  pending[0]({ ok: false });
  await Promise.resolve();
  assert.deepEqual(actions.notices, ["已复制图片"]);
});

test("holding the copy key consumes repeat events without starting another Pin download", () => {
  const actions = [];
  const selected = pin("C");
  const copy = appFragment("const copyPinterestSelection =", "const key = (e: KeyboardEvent)", {
    pinterestChromeRef: { current: { pin: selected, viewing: false } },
    window: { getSelection: () => null },
    desktopAPI: () => ({ writeClipboardRemoteImage() {} }),
    canCopyPinterestImage: (_, supported) => supported,
    runPinterestPinMenuAction: (target, action) => actions.push([target, action]),
  }, "copyPinterestSelection");
  let prevented = 0;
  for (const repeat of [false, true, true]) copy({ repeat, preventDefault: () => prevented++ });
  assert.equal(prevented, 3);
  assert.deepEqual(actions, [[selected, "pinterest-copy-image"]]);
});

test("a delayed file result, including a rejection, cannot replace the latest notice", async () => {
  for (const outcome of ["success", "error", "superseded"]) {
    const pending = Promise.withResolvers();
    let turn = 0;
    const notices = [];
    const copyFiles = appFragment("const copyFiles =", "const copyPaths =", {
      desktopAPI: () => ({ writeClipboardFiles: () => pending.promise }),
      takeClipboardTurn: () => ++turn,
      isClipboardTurn: current => current === turn,
      NATIVE_DRAG_MAX_FILES: 5,
      tr: text => text,
      notify: text => notices.push(text),
    }, "copyFiles");
    const copy = copyFiles(async () => ({ paths: ["first"] }));
    await Promise.resolve();
    if (outcome !== "superseded") turn++;
    if (outcome === "error") pending.reject(new Error("old failure"));
    else pending.resolve(outcome === "success" ? { ok: true, count: 1 } : { ok: false, reason: "superseded" });
    await copy;
    assert.deepEqual(notices, [], outcome);
  }
});

test("both native copy and cut notify main in capture before default clipboard behavior", async () => {
  const { readFileSync } = await import("node:fs");
  const { default: ts } = await import("typescript");
  const calls = [];
  const window = { electronAPI: { beginClipboardWrite: () => { calls.push("main"); return true; } } };
  const source = readFileSync(new URL("../web/gravityport/src/desktop.ts", import.meta.url), "utf8");
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  const desktop = new Function("exports", "window", outputText + "\nreturn exports")({}, window);
  const listeners = new Map();
  const document = {
    addEventListener: (kind, callback, capture) => { if (capture) listeners.set(kind, callback); },
  };
  appFragment("useEffect(() => { takeClipboardTurn() }, [project])", "const shownAssetNow =", {
    ...desktop, useEffect: callback => callback(), project: "fixture", document,
    cutIdsRef: { current: [] },
  }, "null");
  for (const type of ["copy", "cut"]) {
    const before = desktop.takeClipboardTurn();
    const event = new Event(type, { cancelable: true });
    listeners.get(type)(event);
    assert.equal(event.defaultPrevented, false, "leave native selection and cut/undo intact");
    assert.equal(desktop.isClipboardTurn(before), false);
    calls.push(type);
  }
  assert.deepEqual(calls, ["main", "copy", "main", "cut"]);
});
