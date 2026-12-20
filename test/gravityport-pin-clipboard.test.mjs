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
