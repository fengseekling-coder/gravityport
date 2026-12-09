// Note drafts (note-drafts.ts): an unsaved asset note stays until exactly that
// text has reached the library. The module is pure logic; the real file is
// compiled with tsc into a temp directory and imported from there.
import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";

const repositoryRoot = resolve(import.meta.dirname, "..");
const srcRoot = join(repositoryRoot, "web", "gravityport", "src");

let createNoteDrafts;
let NoteNotStoredError;
let tempRoot;
before(async () => {
  tempRoot = await mkdtemp(join(tmpdir(), "mosa-gp-note-drafts-"));
  execFileSync(join(repositoryRoot, "node_modules", ".bin", "tsc"), [
    join(srcRoot, "note-drafts.ts"), "--outDir", tempRoot, "--module", "esnext", "--target", "es2022",
    "--moduleResolution", "bundler", "--skipLibCheck", "--strict",
  ], { stdio: "pipe" });
  ({ createNoteDrafts, NoteNotStoredError } = await import(join(tempRoot, "note-drafts.js")));
});
after(async () => {
  await rm(tempRoot, { recursive: true, force: true });
});

/** A library stand-in whose writes answer only when the test lets them.
 * `answer(text)` is what the library says it stored (default: what it was sent). */
function fakeLibrary(options = {}) {
  const library = { answer: options.answer || ((text) => text) };
  const notes = new Map();
  const pending = [];
  const calls = [];
  const write = (project, assetId, text) => new Promise((resolveWrite, rejectWrite) => {
    calls.push({ project, assetId, text });
    pending.push({
      project, assetId, text,
      succeed() { const kept = library.answer(text); notes.set(`${project}/${assetId}`, kept); resolveWrite({ id: assetId, note: kept }); },
      // The library stored the text but the answer never arrived.
      failAfterStore() { notes.set(`${project}/${assetId}`, library.answer(text)); rejectWrite(Object.assign(new Error("connection reset"), { status: 0 })); },
      fail() { rejectWrite(Object.assign(new Error("Service Unavailable"), { status: 503 })); },
    });
  });
  return Object.assign(library, { notes, pending, calls, write, note: (project, assetId) => notes.get(`${project}/${assetId}`) ?? "" });
}
const settle = () => new Promise((resolveTick) => setImmediate(resolveTick));

describe("note drafts", () => {
  it("keeps the draft when the save fails, also after other assets were edited, and clears it once a retry writes it", async () => {
    const library = fakeLibrary();
    const drafts = createNoteDrafts(library.write, (saved) => saved.note);
    // Three images in a row: write a note, select the next one, the save fails.
    for (const id of ["a", "b", "c"]) {
      drafts.keep("default", id, `备注 ${id}`);
      const saving = drafts.save("default", id, "");
      library.pending.shift().fail();
      const outcome = await saving;
      assert.equal(outcome.status, "failed");
      assert.equal(outcome.text, `备注 ${id}`);
      assert.equal(outcome.error.status, 503);
    }
    for (const id of ["a", "b", "c"]) assert.equal(drafts.get("default", id), `备注 ${id}`, `draft of ${id} survived`);
    assert.equal(library.notes.size, 0);
    // Retry from the failure message while another image is selected.
    const retry = drafts.save("default", "b", "");
    library.pending.shift().succeed();
    const outcome = await retry;
    assert.equal(outcome.status, "saved");
    assert.equal(outcome.draftCleared, true);
    assert.equal(outcome.saved.note, "备注 b");
    assert.equal(drafts.get("default", "b"), null);
    assert.equal(library.note("default", "b"), "备注 b");
    assert.equal(drafts.get("default", "a"), "备注 a", "the other drafts are untouched");
    assert.equal(drafts.get("default", "c"), "备注 c");
  });

  it("separates the same asset id in two projects", async () => {
    const library = fakeLibrary();
    const drafts = createNoteDrafts(library.write, (saved) => saved.note);
    drafts.keep("default", "same", "默认库的备注");
    drafts.keep("client", "same", "客户库的备注");
    const saving = drafts.save("client", "same", "");
    library.pending.shift().succeed();
    assert.equal((await saving).status, "saved");
    assert.equal(drafts.get("client", "same"), null);
    assert.equal(drafts.get("default", "same"), "默认库的备注");
    assert.deepEqual(library.calls, [{ project: "client", assetId: "same", text: "客户库的备注" }]);
  });

  it("keeps what was typed while a save was on its way and writes it next", async () => {
    const library = fakeLibrary();
    const drafts = createNoteDrafts(library.write, (saved) => saved.note);
    drafts.keep("default", "a", "第一句");
    const first = drafts.save("default", "a", "");
    assert.equal(drafts.saving("default", "a"), true);
    // The user keeps typing before the answer arrives, then leaves the field.
    drafts.keep("default", "a", "第一句，第二句");
    const second = drafts.save("default", "a", "");
    await settle();
    assert.equal(library.calls.length, 1, "the second write waits for the first");
    library.pending.shift().succeed();
    const firstOutcome = await first;
    assert.equal(firstOutcome.status, "saved");
    assert.equal(firstOutcome.text, "第一句");
    assert.equal(firstOutcome.draftCleared, false, "the newer text is not thrown away by the older answer");
    assert.equal(drafts.get("default", "a"), "第一句，第二句");
    await settle();
    assert.deepEqual(library.calls.map((call) => call.text), ["第一句", "第一句，第二句"]);
    library.pending.shift().succeed();
    const secondOutcome = await second;
    assert.equal(secondOutcome.status, "saved");
    assert.equal(secondOutcome.draftCleared, true);
    assert.equal(drafts.get("default", "a"), null);
    assert.equal(library.note("default", "a"), "第一句，第二句");
    assert.equal(drafts.saving("default", "a"), false);
  });

  it("does not write twice when the field is left again with the text already on its way", async () => {
    const library = fakeLibrary();
    const drafts = createNoteDrafts(library.write, (saved) => saved.note);
    drafts.keep("default", "a", "只写一次");
    const first = drafts.save("default", "a", "");
    const again = drafts.save("default", "a", "");
    library.pending.shift().succeed();
    assert.equal((await first).status, "saved");
    assert.equal((await again).status, "unchanged", "the text of the second submission is what the first one just wrote");
    assert.equal(library.calls.length, 1);
  });

  it("writes the newest draft after the earlier write failed", async () => {
    const library = fakeLibrary();
    const drafts = createNoteDrafts(library.write, (saved) => saved.note);
    drafts.keep("default", "a", "初稿");
    const first = drafts.save("default", "a", "");
    drafts.keep("default", "a", "初稿，补充");
    const second = drafts.save("default", "a", "");
    library.pending.shift().fail();
    assert.equal((await first).status, "failed");
    await settle();
    assert.equal(library.calls.at(-1).text, "初稿，补充");
    library.pending.shift().succeed();
    assert.equal((await second).status, "saved");
    assert.equal(library.note("default", "a"), "初稿，补充");
    assert.equal(drafts.get("default", "a"), null);
  });

  it("two assets save independently while both writes are on their way", async () => {
    const library = fakeLibrary();
    const drafts = createNoteDrafts(library.write, (saved) => saved.note);
    drafts.keep("default", "a", "甲");
    const savingA = drafts.save("default", "a", "");
    drafts.keep("default", "b", "乙");
    const savingB = drafts.save("default", "b", "");
    await settle();
    assert.equal(library.calls.length, 2, "one asset's write does not hold the other back");
    // The second answer arrives first; the first one fails.
    library.pending.find((item) => item.assetId === "b").succeed();
    library.pending.find((item) => item.assetId === "a").fail();
    assert.equal((await savingB).status, "saved");
    assert.equal((await savingA).status, "failed");
    assert.equal(drafts.get("default", "a"), "甲");
    assert.equal(drafts.get("default", "b"), null);
    assert.equal(library.note("default", "b"), "乙");
  });

  it("drops a draft that says what is already stored without writing, and trims like the library does", async () => {
    const library = fakeLibrary();
    const drafts = createNoteDrafts(library.write, (saved) => saved.note);
    drafts.keep("default", "a", "  原来的备注 \n");
    assert.deepEqual(await drafts.save("default", "a", "原来的备注"), { status: "unchanged" });
    assert.equal(drafts.get("default", "a"), null);
    assert.equal(library.calls.length, 0);
    assert.deepEqual(await drafts.save("default", "a", "原来的备注"), { status: "none" });
    // Clearing a note is a change like any other.
    drafts.keep("default", "a", "   ");
    const clearing = drafts.save("default", "a", "原来的备注");
    library.pending.shift().succeed();
    const outcome = await clearing;
    assert.equal(outcome.status, "saved");
    assert.equal(outcome.text, "");
  });

  it("compares against the note the caller sees when no write of its own came in between", async () => {
    const library = fakeLibrary();
    const drafts = createNoteDrafts(library.write, (saved) => saved.note);
    drafts.keep("default", "a", "我写的");
    const first = drafts.save("default", "a", "");
    library.pending.shift().succeed();
    await first;
    // Someone else (an assistant) rewrote the note; the user types the old text again.
    drafts.keep("default", "a", "我写的");
    const second = drafts.save("default", "a", "助手改过的");
    await settle();
    assert.equal(library.calls.length, 2, "the text differs from what is stored now, so it is written");
    library.pending.shift().succeed();
    assert.equal((await second).status, "saved");
  });

  it("always writes when the caller cannot see the asset any more", async () => {
    const library = fakeLibrary();
    const drafts = createNoteDrafts(library.write, (saved) => saved.note);
    // A retry after the list moved on: the stored note is unknown, and an
    // empty draft must not be mistaken for "nothing to save".
    drafts.keep("default", "a", "");
    const saving = drafts.save("default", "a", null);
    await settle();
    assert.equal(library.calls.length, 1);
    library.pending.shift().succeed();
    assert.equal((await saving).status, "saved");
  });

  it("a discarded draft is gone and is not written", async () => {
    const library = fakeLibrary();
    const drafts = createNoteDrafts(library.write, (saved) => saved.note);
    drafts.keep("default", "a", "不要了");
    drafts.discard("default", "a");
    assert.equal(drafts.get("default", "a"), null);
    assert.deepEqual(await drafts.save("default", "a", ""), { status: "none" });
    assert.equal(library.calls.length, 0);
  });

  it("does not call a write done when the library answers with a different note: the draft stays and the save fails", async () => {
    const library = fakeLibrary({ answer: (text) => text.slice(0, 5) });
    const drafts = createNoteDrafts(library.write, (saved) => saved.note);
    drafts.keep("default", "a", "一二三四五六七八");
    const saving = drafts.save("default", "a", "");
    library.pending.shift().succeed();
    const outcome = await saving;
    assert.equal(outcome.status, "failed");
    assert.ok(outcome.error instanceof NoteNotStoredError);
    assert.equal(outcome.error.sent, "一二三四五六七八");
    assert.equal(outcome.error.stored, "一二三四五");
    assert.equal(outcome.saved.note, "一二三四五", "the answer is handed back so the card can show what the library holds");
    assert.equal(outcome.retryable, true);
    assert.equal(drafts.get("default", "a"), "一二三四五六七八", "the full text is still a draft");
    // The library no longer cuts: retrying that very submission goes through.
    library.answer = (text) => text;
    const retry = drafts.retry("default", "a", outcome.submission, "一二三四五");
    await settle();
    assert.equal(library.calls.length, 2, "the retry writes again, the stored note is not taken for the draft");
    library.pending.shift().succeed();
    const retried = await retry;
    assert.equal(retried.status, "saved");
    assert.equal(retried.text, "一二三四五六七八");
    assert.equal(library.note("default", "a"), "一二三四五六七八", "the library ends with the full text");
    assert.equal(drafts.get("default", "a"), null, "and the draft is settled");
  });

  it("a note that came back different counts as stored for a save that waited behind it", async () => {
    const library = fakeLibrary({ answer: (text) => text.slice(0, 3) });
    const drafts = createNoteDrafts(library.write, (saved) => saved.note);
    drafts.keep("default", "a", "abcdef");
    const first = drafts.save("default", "a", "");
    drafts.keep("default", "a", "abc");
    const second = drafts.save("default", "a", "");
    library.pending.shift().succeed();
    assert.equal((await first).status, "failed");
    // The library holds "abc" now, which is exactly the newer draft: nothing more to write.
    assert.equal((await second).status, "unchanged");
    assert.equal(library.calls.length, 1);
    assert.equal(drafts.get("default", "a"), null);
  });

  it("a draft given up while its write is on its way is not brought back when the write fails", async () => {
    const library = fakeLibrary();
    const drafts = createNoteDrafts(library.write, (saved) => saved.note);
    drafts.keep("default", "a", "A 稿");
    const saving = drafts.save("default", "a", "");
    assert.equal(drafts.saving("default", "a"), true);
    // The editor reopens on the kept draft and the user presses Esc.
    assert.equal(drafts.get("default", "a"), "A 稿");
    drafts.discard("default", "a");
    library.pending.shift().fail();
    const outcome = await saving;
    assert.equal(outcome.status, "failed");
    assert.equal(outcome.retryable, false, "the caller must not tell the user the draft was kept");
    assert.equal(drafts.get("default", "a"), null, "and the failure did not put it back");
  });

  it("two saves in a row reach the library in order, and the second only starts after the first answered", async () => {
    const library = fakeLibrary();
    const drafts = createNoteDrafts(library.write, (saved) => saved.note);
    drafts.keep("default", "a", "A");
    const first = drafts.save("default", "a", "");
    drafts.keep("default", "a", "B");
    const second = drafts.save("default", "a", "");
    await settle();
    assert.deepEqual(library.calls.map((call) => call.text), ["A"], "B is not sent next to A");
    library.pending.shift().succeed();
    assert.equal((await first).status, "saved");
    await settle();
    assert.deepEqual(library.calls.map((call) => call.text), ["A", "B"]);
    library.pending.shift().succeed();
    assert.equal((await second).status, "saved");
    assert.equal(library.note("default", "a"), "B", "the library ends with the newer text");
  });

  it("forgetting an asset drops its draft and voids a retry offered earlier, even for a new asset with the same id", async () => {
    const library = fakeLibrary();
    const drafts = createNoteDrafts(library.write, (saved) => saved.note);
    drafts.keep("default", "gone", "没写进去的备注");
    const failing = drafts.save("default", "gone", "");
    library.pending.shift().fail();
    const failed = await failing;
    assert.equal(failed.retryable, true);
    const generation = drafts.generation("default", "gone");
    drafts.forget("default", "gone");
    assert.equal(drafts.get("default", "gone"), null);
    assert.notEqual(drafts.generation("default", "gone"), generation);
    assert.deepEqual(await drafts.retry("default", "gone", failed.submission, ""), { status: "none" }, "the retry of the trashed asset writes nothing");
    // The id is used again; its own draft is not touched by the old retry,
    // and an old-generation save does not write it either.
    drafts.keep("default", "gone", "新素材的草稿");
    assert.deepEqual(await drafts.retry("default", "gone", failed.submission, ""), { status: "none" });
    assert.deepEqual(await drafts.save("default", "gone", "", generation), { status: "none" });
    assert.equal(drafts.get("default", "gone"), "新素材的草稿");
    assert.equal(library.calls.length, 1, "only the first, failed write was ever sent");
    // The new asset saves normally under its own generation.
    const fresh = drafts.save("default", "gone", "");
    library.pending.shift().succeed();
    assert.equal((await fresh).status, "saved");
    assert.equal(library.note("default", "gone"), "新素材的草稿");
  });

  it("forgetting while a save is waiting makes the waiting save write nothing", async () => {
    const library = fakeLibrary();
    const drafts = createNoteDrafts(library.write, (saved) => saved.note);
    drafts.keep("default", "a", "一");
    const first = drafts.save("default", "a", "");
    drafts.keep("default", "a", "一二");
    const second = drafts.save("default", "a", "");
    drafts.forget("default", "a");
    library.pending.shift().succeed();
    await first;
    assert.deepEqual(await second, { status: "none" });
    assert.equal(library.calls.length, 1);
  });

  it("keeps no text of finished saves: nothing is retained once no save is under way", async () => {
    const library = fakeLibrary();
    const drafts = createNoteDrafts(library.write, (saved) => saved.note);
    for (let index = 0; index < 20; index += 1) {
      drafts.keep("default", `asset-${index}`, `很长的备注 ${index}`);
      const saving = drafts.save("default", `asset-${index}`, "");
      library.pending.shift().succeed();
      await saving;
    }
    assert.deepEqual(drafts.retained(), { drafts: 0, written: 0, failed: 0 }, "every draft and every written text is gone");
    // While a save waits behind another, the text it must compare with is kept, then released.
    drafts.keep("default", "a", "甲");
    const first = drafts.save("default", "a", "");
    drafts.keep("default", "a", "乙");
    const second = drafts.save("default", "a", "");
    library.pending.shift().succeed();
    await first;
    assert.equal(drafts.retained().written, 1, "kept for the waiting save");
    await settle();
    library.pending.shift().succeed();
    await second;
    assert.deepEqual(drafts.retained(), { drafts: 0, written: 0, failed: 0 });
    // A failed save releases it too.
    drafts.keep("default", "b", "丙");
    const failing = drafts.save("default", "b", "");
    library.pending.shift().fail();
    await failing;
    assert.equal(drafts.retained().written, 0);
    assert.equal(drafts.retained().drafts, 1, "the failed draft is the one thing kept, as it should be");
    assert.equal(drafts.retained().failed, 1, "and the one submission that can be retried");
  });

  it("tells subscribers about every accepted note, whichever surface saved it", async () => {
    const library = fakeLibrary({ answer: (text) => text.slice(0, 2) });
    const drafts = createNoteDrafts(library.write, (saved) => saved.note);
    const heard = [];
    const stop = drafts.subscribe((project, assetId, saved) => heard.push(`${project}/${assetId}:${saved.note}`));
    drafts.keep("default", "a", "ab");
    const first = drafts.save("default", "a", "");
    library.pending.shift().succeed();
    await first;
    drafts.keep("default", "b", "cdefg");
    const second = drafts.save("default", "b", "");
    library.pending.shift().succeed();
    await second;
    drafts.keep("default", "c", "x");
    const third = drafts.save("default", "c", "");
    library.pending.shift().fail();
    await third;
    assert.deepEqual(heard, ["default/a:ab", "default/b:cd"], "a refused write is not announced; a cut one is, with what the library holds");
    stop();
    drafts.keep("default", "d", "zz");
    const fourth = drafts.save("default", "d", "");
    library.pending.shift().succeed();
    await fourth;
    assert.equal(heard.length, 2);
  });

  it("a submission sends the text it froze: a later edit or Esc cannot change a queued save", async () => {
    const library = fakeLibrary();
    const drafts = createNoteDrafts(library.write, (saved) => saved.note);
    drafts.keep("default", "a", "A");
    const first = drafts.save("default", "a", "");
    drafts.keep("default", "a", "B");
    const second = drafts.save("default", "a", "");
    // Typing on (not submitted) while A is on its way.
    drafts.keep("default", "a", "B 再改成 C");
    library.pending.shift().succeed();
    assert.equal((await first).status, "saved");
    await settle();
    assert.deepEqual(library.calls.map((call) => call.text), ["A", "B"], "the queued save sends B, not the unsubmitted C");
    library.pending.shift().succeed();
    const outcome = await second;
    assert.equal(outcome.status, "saved");
    assert.equal(outcome.text, "B");
    assert.equal(outcome.draftCleared, false, "the receipt of B does not settle the draft that is C");
    assert.equal(library.note("default", "a"), "B");
    assert.equal(drafts.get("default", "a"), "B 再改成 C", "C is still the draft, to be saved on its own");
  });

  it("Esc after a submission is queued drops only the draft being edited, the queued save is still sent", async () => {
    const library = fakeLibrary();
    const drafts = createNoteDrafts(library.write, (saved) => saved.note);
    drafts.keep("default", "a", "A");
    const first = drafts.save("default", "a", "");
    drafts.keep("default", "a", "B");
    const second = drafts.save("default", "a", "");
    // The editor reopens on B and Esc is pressed.
    drafts.discard("default", "a");
    library.pending.shift().succeed();
    await first;
    await settle();
    assert.deepEqual(library.calls.map((call) => call.text), ["A", "B"], "B is not lost to the empty draft");
    library.pending.shift().succeed();
    assert.equal((await second).status, "saved");
    assert.equal(library.note("default", "a"), "B");
    assert.equal(drafts.get("default", "a"), null);
    // And if that queued save fails instead, the given-up draft is not brought back for a retry.
    drafts.keep("default", "b", "A");
    const third = drafts.save("default", "b", "");
    drafts.keep("default", "b", "B");
    const fourth = drafts.save("default", "b", "");
    drafts.discard("default", "b");
    library.pending.shift().succeed();
    await third;
    await settle();
    library.pending.shift().fail();
    const failedOutcome = await fourth;
    assert.equal(failedOutcome.status, "failed");
    assert.equal(failedOutcome.retryable, false);
    assert.equal(drafts.retained().failed, 0);
  });

  it("a retry is bound to its own submission: an older failure is not retryable once a newer save exists", async () => {
    const library = fakeLibrary();
    const drafts = createNoteDrafts(library.write, (saved) => saved.note);
    // A (details panel) is on its way, B (canvas) is submitted behind it, then A fails.
    drafts.keep("default", "a", "A");
    const first = drafts.save("default", "a", "");
    drafts.keep("default", "a", "B");
    const second = drafts.save("default", "a", "");
    library.pending.shift().fail();
    const aOutcome = await first;
    assert.equal(aOutcome.status, "failed");
    assert.equal(aOutcome.retryable, false, "B exists, so no retry for A");
    assert.deepEqual(await drafts.retry("default", "a", aOutcome.submission, ""), { status: "none" });
    await settle();
    // B fails too: now B is the newest and can be retried, with its own text even after more typing.
    library.pending.shift().fail();
    const bOutcome = await second;
    assert.equal(bOutcome.retryable, true);
    drafts.keep("default", "a", "B 之后又打的 C");
    const retry = drafts.retry("default", "a", bOutcome.submission, "");
    await settle();
    assert.equal(library.calls.at(-1).text, "B", "the retry writes the failed submission, not the text typed since");
    library.pending.shift().succeed();
    assert.equal((await retry).status, "saved");
    assert.equal(drafts.get("default", "a"), "B 之后又打的 C");
    // A failure that a newer save already replaced cannot be retried afterwards either.
    drafts.keep("default", "b", "X");
    const failing = drafts.save("default", "b", "");
    library.pending.shift().fail();
    const xOutcome = await failing;
    assert.equal(xOutcome.retryable, true);
    drafts.keep("default", "b", "Y");
    const newer = drafts.save("default", "b", "");
    library.pending.shift().succeed();
    await newer;
    assert.deepEqual(await drafts.retry("default", "b", xOutcome.submission, "Y"), { status: "none" }, "Y was written after X failed");
    assert.equal(library.calls.filter((call) => call.assetId === "b").length, 2);
  });

  it("a save submitted before the asset was forgotten does not write a draft created afterwards", async () => {
    const library = fakeLibrary();
    const drafts = createNoteDrafts(library.write, (saved) => saved.note);
    drafts.keep("default", "a", "A");
    const first = drafts.save("default", "a", "");
    drafts.keep("default", "a", "B");
    const second = drafts.save("default", "a", "");
    // Trashed and restored while A is on its way, and a new draft is started.
    drafts.forget("default", "a");
    drafts.keep("default", "a", "新草稿");
    library.pending.shift().succeed();
    await first;
    assert.deepEqual(await second, { status: "none" });
    assert.equal(library.calls.length, 1);
    assert.equal(drafts.get("default", "a"), "新草稿");
  });

  it("closes the draft a surface reopened on when the other surface's save settles it", async () => {
    const library = fakeLibrary();
    const drafts = createNoteDrafts(library.write, (saved) => saved.note);
    const seenDraft = [];
    drafts.subscribe((project, assetId) => seenDraft.push(drafts.get(project, assetId)));
    drafts.keep("default", "a", "画布保存");
    const saving = drafts.save("default", "a", "");
    library.pending.shift().succeed();
    await saving;
    assert.deepEqual(seenDraft, [null], "when subscribers hear about the note, its draft is already gone");
  });

  it("a receipt settles only the draft its own submission froze, not a later draft with the same words", async () => {
    const library = fakeLibrary();
    const drafts = createNoteDrafts(library.write, (saved) => saved.note);
    const changes = [];
    drafts.subscribeChanges((project, assetId) => changes.push(drafts.get(project, assetId)));
    drafts.keep("default", "a", "A");
    const first = drafts.save("default", "a", "");
    drafts.keep("default", "a", "B");
    const second = drafts.save("default", "a", "");
    drafts.keep("default", "a", "A"); // typed back to A, not submitted
    library.pending.shift().succeed();
    const one = await first;
    assert.equal(one.status, "saved");
    assert.equal(one.draftCleared, false, "the answer for A does not settle a draft that is not A's");
    assert.equal(drafts.get("default", "a"), "A");
    library.pending.shift().succeed();
    const two = await second;
    assert.equal(two.draftCleared, false);
    assert.equal(drafts.get("default", "a"), "A", "the unsubmitted draft is still there after both answers");
    assert.equal(library.note("default", "a"), "B");
    assert.deepEqual(changes, [], "and nobody was told it was settled");
  });

  it("an old receipt does not settle a same-worded draft started after forget", async () => {
    const library = fakeLibrary();
    const drafts = createNoteDrafts(library.write, (saved) => saved.note);
    drafts.keep("default", "a", "同文");
    const saving = drafts.save("default", "a", "");
    drafts.forget("default", "a"); // Trash
    drafts.keep("default", "a", "同文"); // restored, same words typed again
    library.pending.shift().succeed();
    const outcome = await saving;
    assert.equal(outcome.draftCleared, false);
    assert.equal(drafts.get("default", "a"), "同文");
  });

  it("a save behind a failed one is sent even when it looks unchanged: the failed one may have been stored", async () => {
    const library = fakeLibrary();
    const drafts = createNoteDrafts(library.write, (saved) => saved.note);
    drafts.keep("default", "a", "A");
    const first = drafts.save("default", "a", "");
    drafts.keep("default", "a", "");
    const second = drafts.save("default", "a", ""); // the card still says "" so this looks like no change
    library.pending.shift().failAfterStore(); // stored "A", the answer was lost
    assert.equal((await first).status, "failed");
    await settle();
    assert.equal(library.calls.length, 2, "the empty note is written, not skipped");
    library.pending.shift().succeed();
    assert.equal((await second).status, "saved");
    assert.equal(library.note("default", "a"), "", "the library ends with the later submission");
    assert.equal(drafts.get("default", "a"), null);
  });

  it("a save behind a failed and then a good one may still be judged unchanged", async () => {
    const library = fakeLibrary();
    const drafts = createNoteDrafts(library.write, (saved) => saved.note);
    drafts.keep("default", "a", "A");
    const first = drafts.save("default", "a", "");
    drafts.keep("default", "a", "B");
    const second = drafts.save("default", "a", "");
    drafts.keep("default", "a", "B");
    const third = drafts.save("default", "a", "");
    library.pending.shift().fail();
    await first;
    await settle();
    library.pending.shift().succeed();
    assert.equal((await second).status, "saved");
    assert.equal((await third).status, "unchanged", "B was written; the baseline is certain again");
  });

  it("an unchanged save settles the draft and tells the surfaces that follow it", async () => {
    const library = fakeLibrary();
    const drafts = createNoteDrafts(library.write, (saved) => saved.note);
    const changes = [];
    drafts.subscribeChanges((project, assetId) => changes.push(drafts.get(project, assetId)));
    drafts.keep("default", "a", "A");
    const first = drafts.save("default", "a", "");
    const second = drafts.save("default", "a", ""); // same words again
    library.pending.shift().succeed();
    assert.equal((await first).status, "saved");
    assert.equal((await second).status, "unchanged");
    assert.equal(drafts.get("default", "a"), null);
    assert.deepEqual(changes, [null], "heard once, after the draft was gone");
  });

  it("tells subscribers when Escape or forget voids a draft, and when a retry is withdrawn", async () => {
    const library = fakeLibrary();
    const drafts = createNoteDrafts(library.write, (saved) => saved.note);
    const changes = [];
    drafts.subscribeChanges((project, assetId) => changes.push(`${assetId}:${drafts.get(project, assetId)}`));
    drafts.keep("default", "a", "X");
    const saving = drafts.save("default", "a", "");
    library.pending.shift().fail();
    const failed = await saving;
    assert.equal(drafts.retryable("default", "a", failed.submission), true);
    drafts.discard("default", "a");
    assert.equal(drafts.retryable("default", "a", failed.submission), false);
    drafts.keep("default", "b", "Y");
    drafts.forget("default", "b");
    assert.deepEqual(changes, ["a:null", "b:null"]);
    // A newer submission withdraws the older retry too.
    drafts.keep("default", "c", "1");
    const c1 = drafts.save("default", "c", "");
    library.pending.shift().fail();
    const failedC = await c1;
    assert.equal(drafts.retryable("default", "c", failedC.submission), true);
    drafts.keep("default", "c", "2");
    void drafts.save("default", "c", "");
    assert.equal(drafts.retryable("default", "c", failedC.submission), false);
  });

  it("remembers the note each asset last saved from this window, a bounded number of them", async () => {
    const library = fakeLibrary();
    const drafts = createNoteDrafts(library.write, (saved) => saved.note, (saved) => `rev-${saved.note}`);
    assert.equal(drafts.latestSaved("default", "a"), null);
    drafts.keep("default", "a", "新");
    const saving = drafts.save("default", "a", "");
    library.pending.shift().succeed();
    await saving;
    assert.deepEqual(drafts.latestSaved("default", "a"), { note: "新", revision: "rev-新" });
    for (let index = 0; index < 250; index += 1) {
      drafts.keep("default", `n${index}`, `x${index}`);
      const one = drafts.save("default", `n${index}`, "");
      library.pending.shift().succeed();
      await one;
    }
    assert.equal(drafts.latestSaved("default", "a"), null, "the oldest are dropped");
    assert.equal(drafts.latestSaved("default", "n249")?.note, "x249");
    assert.equal(drafts.latestSaved("default", "n49"), null);
    assert.notEqual(drafts.latestSaved("default", "n50"), null, "200 are kept");
    drafts.forget("default", "n249");
    assert.equal(drafts.latestSaved("default", "n249"), null, "a forgotten asset is not remembered");
  });
});
