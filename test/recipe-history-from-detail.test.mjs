// The inspector takes the reference snapshots from the asset's own detail row
// instead of asking /recipes for them. That is only right while the row holds
// exactly what /recipes answers: this pins the two to one another on a real
// SQLite library, including after the prompt changed (a second snapshot), and
// pins the client-side reader of the row (recipeHistoryOfRow).
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test, { after, before } from "node:test";
import { createSqliteAssetStore } from "../lib/sqlite-asset-store.mjs";
import { deferTestPathRemoval } from "./test-cleanup.mjs";
import { uniquePngBytes } from "./helpers/unique-image.mjs";

const repositoryRoot = resolve(import.meta.dirname, "..");
let root;
let store;
let reader;
before(async () => {
  root = await mkdtemp(join(tmpdir(), "mosa-recipe-detail-"));
  deferTestPathRemoval(root, { recursive: true, force: true });
  store = createSqliteAssetStore({ projectRoot: root, libraryDir: join(root, "library") });
  // recipeHistoryOfRow lives in the renderer's API module: compile just it.
  const out = join(root, "api-js");
  execFileSync(join(repositoryRoot, "node_modules", ".bin", "tsc"), [
    join(repositoryRoot, "web", "gravityport", "src", "mosa-api.ts"), "--outDir", out, "--module", "esnext", "--target", "es2022",
    "--moduleResolution", "bundler", "--skipLibCheck", "--noEmitOnError", "false",
  ], { stdio: "pipe" }).toString();
  await writeFile(join(out, "package.json"), '{"type":"module"}');
  reader = await import(join(out, "mosa-api.js")).catch(() => null);
});
after(() => store?.close?.());

test("the detail row carries the history /recipes answers, before and after a prompt change", async () => {
  const image = join(root, "a.png");
  await writeFile(image, await uniquePngBytes("recipe-detail"));
  const created = await store.createAsset({
    imagePath: image, prompt: "first prompt",
    references: [{ reference_id: "r1", role: "style", scope: ["prompt"] }],
  });
  const id = created.id;
  for (const step of ["first", "second"]) {
    if (step === "second") await store.updateMetadata("default", id, { prompt: "second prompt" });
    const detail = await store.getAsset("default", id);
    const history = await store.getRecipeSnapshotHistory("default", id);
    assert.deepEqual(detail.recipe_snapshots, history.snapshots, `${step}: snapshots`);
    assert.equal(detail.active_recipe_snapshot_id, history.active_snapshot_id, `${step}: active snapshot`);
    if (step === "second") assert.equal(history.snapshots.length, 2, "the prompt change appended a snapshot");
    assert.equal(detail.project_id, history.project_id);
    assert.equal(detail.id, history.asset_id);
    if (reader?.recipeHistoryOfRow) {
      // Through JSON, as the API sends it.
      const row = JSON.parse(JSON.stringify(detail));
      assert.deepEqual(reader.recipeHistoryOfRow(row, "default"), JSON.parse(JSON.stringify(history)), `${step}: client reader`);
    }
  }
  assert.ok(reader?.recipeHistoryOfRow, "recipeHistoryOfRow compiled");
  assert.equal(reader.recipeHistoryOfRow({ id: "x", project_id: "default" }), undefined, "a row without snapshots falls back to /recipes");
});
