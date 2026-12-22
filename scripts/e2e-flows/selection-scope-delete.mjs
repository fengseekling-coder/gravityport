// Writes through ctx.api stand in for a second window on the same QA library.
// Only the gallery's reads can fail here. Every deletion goes to the real server.
import assert from "node:assert/strict";
import { runDesktopShell } from "./_animated-desktop.mjs";

export const name = "selection-scope-delete";
export const description = "Delete after a stack cover change or an off-page member leaving, with incremental sync and full recovery; no hidden single target after shrinking a selection";

const projectId = "default";

export async function run(ctx) {
  await ctx.prepare();
  const server = await ctx.startServer();
  const seeds = [];
  const all = [];
  try {
    const fixture = await ctx.makePng("scope-delete.png", [48, 110, 164]);
    const seed = async () => {
      const { asset } = await ctx.api(server.origin, "POST", "/api/assets/create", {
        projectId, imagePath: fixture, prompt: "scope delete",
      });
      all.push(asset.id);
      return asset.id;
    };
    for (const recover of [false, true]) {
      const stack = async (size) => {
        const members = [];
        while (members.length < size) {
          members.push(...await Promise.all(Array.from({ length: Math.min(6, size - members.length) }, seed)));
        }
        const { stack } = await ctx.api(server.origin, "POST", "/api/asset-stacks", {
          projectId, assetIds: members, coverAssetId: members[0],
        });
        assert.equal(stack.cover_asset_id, members[0]);
        return { id: stack.id, members };
      };
      seeds.push({ recover, root: await stack(3), loose: await seed(), paged: await stack(recover ? 102 : 101) });
    }
  } finally {
    await server.stop();
  }

  return runDesktopShell(ctx, async ({ origin, evaluate, waitForValue }) => {
    const api = (method, path, body) => ctx.api(origin, method, path, body);
    const trashed = new Set();
    const checkLibrary = async () => {
      const ids = async (extra) => (await api("GET", "/api/assets?project=default&limit=250" + extra)).assets.map(asset => asset.id);
      assert.deepEqual((await ids("&trash=1")).sort(), [...trashed].sort(), "exact Trash membership");
      assert.deepEqual((await ids("")).sort(), all.filter(id => !trashed.has(id)).sort(), "exact live membership");
    };
    await waitForValue("window.__mosaLibrarySync?.baseline() != null && Boolean(document.querySelector('.asset-grid[data-view-state=live]'))", "initial gallery");
    await evaluate(`(${installProbe.toString()})()`);
    const probe = (source) => evaluate(`window.scopeProbe.${source}`);
    const until = (source, label) => waitForValue(`Boolean(window.scopeProbe.${source})`, label);
    const card = id => `card(${JSON.stringify(id)})`;
    const openDialog = async count => {
      await probe("press('Delete')");
      await until(`subject() === '${count} 个素材'`, `confirmation names ${count} assets`);
    };
    const confirm = async (ids, stack, detached, duringRecovery) => {
      const before = await probe("batches.length");
      const moved = ids.filter(id => id !== detached);
      const text = `已将 ${moved.length} 个素材移到回收站` + (detached ? "，1 个已不在当前视图" : "");
      await probe("confirm()");
      if (duringRecovery) {
        await until("trashHeld", "the server has answered while recovery is still pending");
        await probe("release()");
        await duringRecovery();
        await probe("releaseTrash()");
      }
      await until(`batches.length === ${before + 1} && scopeProbe.notice() === ${JSON.stringify(text)}`, text);
      const { body, status, results } = await probe("batches.at(-1)");
      assert.equal(status, detached ? 207 : 200);
      assert.deepEqual(body.assetIds.sort(), [...ids].sort());
      assert.equal(body.scope.request.view, "gallery");
      assert.equal(body.scope.request.stackId || "", detached ? stack.id : "");
      assert.deepEqual(body.scope.stackOf || {}, detached ? {} : Object.fromEntries(stack.members.map(id => [id, stack.id])));
      assert.equal(results.length, ids.length);
      assert.deepEqual(results.filter(row => row.trashed === true).map(row => row.id).sort(), [...moved].sort());
      assert.deepEqual(results.filter(row => row.ok === false).map(row => [row.id, row.code]), detached ? [[detached, "TARGET_OUT_OF_SCOPE"]] : []);
      for (const id of moved) trashed.add(id);
      await checkLibrary();
    };

    for (const { recover, root, loose, paged } of seeds) {
      // Let the old cover remain a valid asset. A mistaken a: target would
      // silently shrink this deletion to the old cover plus the loose asset.
      const [cover, , replacement] = root.members;
      await until(`${card(cover)}?.querySelector('.stack-mark') && scopeProbe.${card(loose)}`, "root stack and loose card");
      await probe(`pick('${loose}')`);
      await until(`selection().selected === '${loose}'`, "loose card selected");
      await probe(`pick('${cover}', true)`);
      await until(`mixed('${root.id}', '${loose}', '${cover}')`, "mixed selection by key");
      if (recover) await probe(`failRows('/api/assets', '${replacement}', '${root.id}')`);
      await api("POST", `/api/asset-stacks/${root.id}/move`, { projectId, assetIds: [replacement], anchorId: cover, placement: "before" });
      if (recover) {
        // Start deletion while the replacement window is still in flight.
        await until("held", "rows failure triggered a full root reload");
        await openDialog(4);
        await probe("release()");
      }
      await until(`mixed('${root.id}', '${loose}', '${replacement}') && !scopeProbe.${card(cover)}`, "the ring followed the new cover");
      if (!recover) await openDialog(4);
      await confirm([...root.members, loose], root);

      const stackPath = `/api/asset-stacks/${paged.id}/assets`;
      await until(`${card(paged.members[0])}?.querySelector('.stack-mark') && !scopeProbe.${card(loose)}`, "paged stack in root");
      await probe(`${card(paged.members[0])}.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))`);
      await until("loaded() === 100 && scopeProbe.live()", "first 100 members only");
      const selectAll = async () => {
        await probe("press('a', true)");
        await until(`selection().keys.length === ${paged.members.length} && scopeProbe.selection().selectedIds.length === 100`, "all pages selected");
        assert.deepEqual((await probe("selection().keys")).sort(), paged.members.map(id => "a:" + id).sort());
      };
      await selectAll();
      const loaded = await probe("selection().selectedIds");
      const detached = paged.members.find(id => !loaded.includes(id));
      assert.ok(detached, "the other writer must move a never-loaded member");
      if (!recover) {
        // Exactly one member is off page. Toggle away the 100 loaded ones.
        await probe(`shrink('${detached}')`);
        await until("selection().keys.length === 0 && !scopeProbe.selection().focus && !scopeProbe.selection().selected", "unloaded single cleared");
        const before = await probe("batches.length");
        await probe("press('Delete')");
        await selectAll();
        assert.equal(await probe("subject()"), "");
        assert.equal(await probe("batches.length"), before);
        await checkLibrary();
      }
      if (recover) await probe(`failRows('${stackPath}', '${detached}')`);
      await api("DELETE", stackPath, { projectId, assetIds: [detached] });
      const checkRecovery = async () => {
        await until(`live() && scopeProbe.stackTotal() === ${paged.members.length - 1}`, "stack reflects other writer");
        assert.equal(await probe("loaded()"), 100);
        assert.equal(await probe(`selection().keys.includes('a:${detached}')`), true, "off-page target still requires server verification");
      };
      if (recover) await until("held", "rows failure triggered a full stack reload");
      else await checkRecovery();
      await openDialog(paged.members.length);
      await confirm(paged.members, paged, detached, recover ? checkRecovery : null);
      await until(`${card(detached)} && !document.querySelector('.viewer-title')`, "the detached card survives in the root gallery");
      if (recover) {
        // Checking the live list alone would miss a redundant restore of the
        // detached asset, since it was never trashed.
        const moved = paged.members.filter(id => id !== detached);
        await probe("undo()");
        await until(`restores.length === 1 && scopeProbe.notice() === '已恢复 ${moved.length} 个素材'`, "partial deletion undone");
        const restore = await probe("restores[0]");
        assert.equal("scope" in restore, false);
        assert.deepEqual(restore.assetIds.sort(), moved.sort());
        for (const id of moved) trashed.delete(id);
        await checkLibrary();
      }
    }
    const recoveries = await probe("recoveries");
    assert.equal(recoveries, 2);
    return { finalTrash: trashed.size, finalLive: all.length - trashed.size, recoveries };
  });
}

function installProbe() {
  const sync = window.__mosaLibrarySync;
  const card = id => document.querySelector('.asset-card[data-asset-id="' + id + '"]');
  const selection = () => window.__mosaLibrarySync.selection();
  const pick = (id, metaKey = false) => card(id).dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, metaKey }));
  const probe = window.scopeProbe = {
    card, selection, pick, batches: [], restores: [], recoveries: 0,
    press: (key, metaKey = false) => window.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, metaKey })),
    subject: () => document.querySelector("#delete-dialog-subject")?.textContent || "",
    confirm: () => document.querySelector(".delete-layer .primary-button").click(),
    undo: () => document.querySelector(".toast-action").click(),
    notice: () => Array.from(document.querySelector(".toast")?.childNodes || []).filter(node => node.nodeType === Node.TEXT_NODE).map(node => node.textContent).join("").trim(),
    loaded: () => Number(document.querySelector(".asset-grid")?.dataset.loadedAssets),
    live: () => sync.baseline() != null && document.querySelector(".asset-grid[data-view-state=live]"),
    stackTotal: () => parseInt(document.querySelector(".viewer-title span")?.textContent, 10),
    mixed: (id, loose, cover) => selection().keys.length === 2 && selection().keys.includes("s:" + id)
      && selection().keys.includes("a:" + loose) && card(loose)?.classList.contains("asset-selected")
      && card(cover)?.classList.contains("asset-selected") && card(cover).querySelector(".stack-mark"),
    async shrink(hidden) {
      for (const id of selection().selectedIds) {
        const before = selection().keys.length;
        if (before === 2 && (!selection().keys.includes("a:" + hidden) || selection().selected !== id)) {
          throw new Error("The last pair must contain the focused card and the off-page member");
        }
        pick(id, true);
        const deadline = performance.now() + 3000;
        while (card(id)?.classList.contains("asset-selected")) {
          if (performance.now() > deadline) throw new Error("The toggled card stayed highlighted: " + id);
          await new Promise(resolve => requestAnimationFrame(resolve));
        }
        if (selection().keys.length !== (before === 2 ? 0 : before - 1)) throw new Error("Unexpected selection after toggling " + id);
      }
    },
    matchesChange(body) {
      return body.assetIds.includes(probe.affectedId) || (probe.affectedStack && body.request.affectedStackIds?.includes(probe.affectedStack));
    },
    failRows(path, affectedId, affectedStack) {
      probe.affectedStack = affectedStack;
      probe.reloadPath = path;
      probe.affectedId = affectedId;
      probe.failures = 0;
      probe.failedBefore = sync.stats()["rows-failed"] || 0;
    },
  };
  const realFetch = window.fetch.bind(window);
  window.fetch = async (input, init) => {
    const url = new URL(input.url || input, location.href);
    if (probe.reloadPath && url.pathname === "/api/gallery-rows" && probe.failures < 2 && probe.matchesChange(JSON.parse(init.body))) {
      probe.failures++;
      throw new Error("selection-scope-delete: force full-window recovery");
    }
    const response = await realFetch(input, init);
    if (url.pathname === probe.reloadPath && probe.failures === 2 && sync.stats()["rows-failed"] > probe.failedBefore
      && !url.searchParams.has("cursor") && url.searchParams.get("fields") !== "selection") {
      probe.reloadPath = null;
      probe.recoveries++;
      await new Promise(resolve => {
        probe.held = true;
        probe.release = () => { probe.held = false; resolve(); };
      });
    }
    if (url.pathname === "/api/assets/batch") {
      const body = JSON.parse(init.body);
      if (body.action === "trash") {
        probe.batches.push({ body, status: response.status, results: (await response.clone().json()).results });
        // Let the pre-write window land before React handles the real 207.
        if (probe.held) await new Promise(resolve => {
          probe.trashHeld = true;
          probe.releaseTrash = () => { probe.trashHeld = false; resolve(); };
        });
      }
      if (body.action === "restore") probe.restores.push(body);
    }
    return response;
  };
}
