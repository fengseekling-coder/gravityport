// Late answers of tag and note writes (asset-responses.ts): applied field by
// field, newest first, to the card of the project they were sent for. Pure
// logic; the real file is compiled with tsc into a temp directory.
import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";

const repositoryRoot = resolve(import.meta.dirname, "..");
const srcRoot = join(repositoryRoot, "web", "gravityport", "src");

let createAssetResponseGate;
let mergeAssetField;
let isCardOf;
let tempRoot;
before(async () => {
  tempRoot = await mkdtemp(join(tmpdir(), "mosa-gp-asset-responses-"));
  execFileSync(join(repositoryRoot, "node_modules", ".bin", "tsc"), [
    join(srcRoot, "asset-responses.ts"), "--outDir", tempRoot, "--module", "esnext", "--target", "es2022",
    "--moduleResolution", "bundler", "--skipLibCheck", "--strict",
  ], { stdio: "pipe" });
  ({ createAssetResponseGate, mergeAssetField, isCardOf } = await import(join(tempRoot, "asset-responses.js")));
});
after(async () => {
  await rm(tempRoot, { recursive: true, force: true });
});

const card = (overrides = {}) => ({ id: "a", project_id: "default", updated_at: "2026-12-04T10:00:00.000Z", tags: ["x"], note: "旧备注", palette: ["#fff"], ...overrides });

describe("asset responses", () => {
  it("applies the newer of two tag answers that arrive in reverse order", () => {
    const gate = createAssetResponseGate();
    const newer = card({ tags: ["x", "y", "z"], updated_at: "2026-12-04T10:00:02.000Z" });
    const older = card({ tags: ["x", "y"], updated_at: "2026-12-04T10:00:01.000Z" });
    assert.equal(gate.accept("default", newer, "tags"), true, "the later answer arrives first and is applied");
    assert.equal(gate.accept("default", older, "tags"), false, "the earlier answer arriving late is dropped");
    assert.equal(gate.accept("default", newer, "tags"), true, "the same answer twice is harmless");
  });

  it("judges each field and each asset on its own", () => {
    const gate = createAssetResponseGate();
    assert.equal(gate.accept("default", card({ updated_at: "2026-12-04T10:00:05.000Z" }), "note"), true);
    assert.equal(gate.accept("default", card({ updated_at: "2026-12-04T10:00:01.000Z" }), "tags"), true, "a newer note answer does not make an older tag answer stale");
    assert.equal(gate.accept("default", card({ id: "b", updated_at: "2026-12-04T10:00:01.000Z" }), "note"), true, "another asset");
    assert.equal(gate.accept("client", card({ updated_at: "2026-12-04T10:00:01.000Z" }), "note"), true, "the same id in another project");
    assert.equal(gate.accept("default", card({ updated_at: "" }), "note"), true, "an answer without a revision is applied");
  });

  it("takes only the field the answer is about", () => {
    const current = card({ tags: ["x", "y"], note: "新备注" });
    const lateNote = card({ tags: ["x"], note: "旧备注二", updated_at: "2026-12-04T10:00:03.000Z", palette: ["#000"] });
    const merged = mergeAssetField(current, lateNote, "note");
    assert.equal(merged.note, "旧备注二");
    assert.deepEqual(merged.tags, ["x", "y"], "the tags the note answer carried from before are not put back");
    assert.deepEqual(merged.palette, ["#fff"], "no other field is touched");
    assert.equal(merged.updated_at, "2026-12-04T10:00:03.000Z", "the later update time is kept");
    const tagsOnly = mergeAssetField(current, card({ tags: ["x", "y", "w"], note: "较旧", updated_at: "2026-12-04T09:00:00.000Z" }), "tags");
    assert.deepEqual(tagsOnly.tags, ["x", "y", "w"]);
    assert.equal(tagsOnly.note, "新备注");
    assert.equal(tagsOnly.updated_at, "2026-12-04T10:00:00.000Z");
  });

  it("marks loaded complete texts stale when the answer moves the update time on", () => {
    // MosaAsset.complete: the newer update time vouches for the one field
    // only; the prompt the card holds was read at its own, older time.
    const complete = card({ complete: true });
    const later = mergeAssetField(complete, card({ tags: ["x", "y"], updated_at: "2026-12-04T10:00:03.000Z" }), "tags");
    assert.equal(later.complete, false);
    assert.equal(later.updated_at, "2026-12-04T10:00:03.000Z");
    const same = mergeAssetField(complete, card({ note: "新", updated_at: "2026-12-04T10:00:00.000Z" }), "note");
    assert.equal(same.complete, true, "an answer at the card's own time keeps it complete");
    const plain = mergeAssetField(card(), card({ tags: ["y"], updated_at: "2026-12-04T10:00:03.000Z" }), "tags");
    assert.equal("complete" in plain, false, "a card without the flag gets none");
  });

  it("matches a card by project and id", () => {
    assert.equal(isCardOf(card(), "default", "a"), true);
    assert.equal(isCardOf(card({ project_id: "client" }), "default", "a"), false, "an asset of another project with the same id");
    assert.equal(isCardOf(card({ id: "b" }), "default", "a"), false);
  });

  it("remembers a bounded number of revisions: recent ones are still judged", () => {
    const gate = createAssetResponseGate();
    for (let index = 0; index < 2000; index += 1) {
      gate.accept("default", card({ id: `asset-${index}`, updated_at: "2026-12-04T10:00:00.000Z" }), "tags");
    }
    assert.equal(gate.accept("default", card({ id: "asset-1999", updated_at: "2026-12-04T09:00:00.000Z" }), "tags"), false);
  });

  // KNOWN LIMITATIONS (left for later, see the review of 4d7cc385). The gate
  // only compares update times of answers it applied. These two tests describe
  // today's behavior so a change to it is noticed; they are not wanted
  // behavior. The library's value is right in both cases, the window just shows
  // the older one until the next refresh.
  it("known limitation: an old answer for a record that was evicted from the bounded memory is applied", () => {
    const gate = createAssetResponseGate();
    for (let index = 0; index < 2000; index += 1) {
      gate.accept("default", card({ id: `asset-${index}`, updated_at: "2026-12-04T10:00:00.000Z" }), "tags");
    }
    assert.equal(gate.accept("default", card({ id: "asset-0", updated_at: "2026-12-04T09:00:00.000Z" }), "tags"), true);
  });

  it("known limitation: two writes in the same millisecond cannot be told apart, so a reversed pair is applied in arrival order", () => {
    const gate = createAssetResponseGate();
    const newer = card({ tags: ["x", "y"], updated_at: "2026-12-04T10:00:01.000Z" });
    const sameInstantOlder = card({ tags: ["x"], updated_at: "2026-12-04T10:00:01.000Z" });
    assert.equal(gate.accept("default", newer, "tags"), true);
    assert.equal(gate.accept("default", sameInstantOlder, "tags"), true);
  });
});
