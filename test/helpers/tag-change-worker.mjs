// Child process for test/asset-tag-changes.test.mjs: opens the same library as
// its siblings through its own SQLite connection and applies tag changes one
// request at a time, the way a separate App or MCP process would.
import { join } from "node:path";
import { createSqliteAssetStore } from "../../lib/sqlite-asset-store.mjs";

const [root, libraryDir, assetId, prefix, countText, startAtText] = process.argv.slice(2);
const count = Number(countText);
const store = createSqliteAssetStore({ projectRoot: root, managerDir: join(root, "mosa"), libraryDir });
try {
  // Every sibling starts writing at the same instant, so the writes overlap
  // instead of running one process after another.
  const wait = Number(startAtText) - Date.now();
  if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
  for (let index = 0; index < count; index += 1) {
    await store.updateAssetTags("default", assetId, { add: [`${prefix}-${index}`] });
    // Every third tag takes back the tag added two steps earlier, so removals
    // contend with the other processes' additions as well.
    if (index % 3 === 2) await store.updateAssetTags("default", assetId, { remove: [`${prefix}-${index - 2}`] });
  }
} finally {
  store.close();
}
