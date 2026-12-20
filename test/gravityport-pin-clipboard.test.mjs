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
