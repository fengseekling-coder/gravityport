// The green ring means one thing: the user picked this card. When a view opens
// or its list refreshes, the app focuses a card by itself so the inspector has
// something to show and the arrows have a start; that card carries no ring and
// is no target for Delete, a cut or a drag. With the selection cleared the
// inspector shows the first card, version tree included.
import { PAGE_WAIT_SOURCE } from "./_shared.mjs";

export const name = "app-focus-ring";
export const description = "gallery opens -> first card in the inspector, no ring, Delete and cut do nothing -> the arrow starts from it and rings the next card -> Escape: no ring, the first card's version tree loads (records, or 暂无生成记录) -> a new import and an outside removal refocus without a ring -> pressing that card sweeps, right-click and Enter pick it";

export async function run(ctx) {
  await ctx.prepare();
  const server = await ctx.startServer();
  try {
    // Newest first: the card with a generation record opens the gallery.
    const ids = {};
    for (const [key, color] of [["plain-c", [58, 138, 87]], ["plain-b", [186, 94, 60]], ["record-a", [74, 127, 181]]]) {
      const created = await ctx.api(server.origin, "POST", "/api/assets/create", {
        projectId: "default", imagePath: await ctx.makePng(`ring-${key}.png`, color), prompt: `ring ${key}`,
      });
      ids[key] = created.asset.id;
    }
    await ctx.api(server.origin, "POST", "/api/generations", {
      projectId: "default", output_asset_id: ids["record-a"],
      provider: "e2e-provider", model: "e2e-model", effective_prompt: "ring generation record",
    });
    // A finished thumbnail pushes a library change that would refocus the
    // first card in the middle of a step: start once all are final.
    for (const id of Object.values(ids)) await waitForThumbnail(ctx, server, id);
    const result = await ctx.runInPage(server, pageSource({
      a: ids["record-a"], b: ids["plain-b"], c: ids["plain-c"],
      importPath: await ctx.makePng("ring-import-d.png", [150, 80, 170]),
    }));
    if (result?.ok !== true) throw new Error(`app-focus-ring: ${JSON.stringify(result)}`);
    const trash = await ctx.api(server.origin, "GET", "/api/assets?project=default&trash=1&limit=50");
    if ((trash.assets || []).length !== 1) throw new Error(`only the card removed from outside may be in the trash, found ${(trash.assets || []).length}`);
    return result;
  } finally {
    await server.stop();
  }
}

async function waitForThumbnail(ctx, server, id) {
  const deadline = Date.now() + 30000;
  while (Date.now() < deadline) {
    const detail = await ctx.api(server.origin, "GET", `/api/assets/default/${encodeURIComponent(id)}`);
    if (detail?.asset?.thumbnail_ready === true) return;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error(`app-focus-ring seed: asset ${id} never got a thumbnail`);
}

function pageSource(config) {
  return `(async () => {
    const config = ${JSON.stringify(config)};
${PAGE_WAIT_SOURCE}
    const cards = () => Array.from(document.querySelectorAll('.asset-card[data-asset-id]'));
    const cardFor = (id) => cards().find((card) => card.dataset.assetId === id) || null;
    const ringed = () => cards().filter((card) => card.classList.contains('asset-selected')).map((card) => card.dataset.assetId);
    const selection = () => window.__mosaLibrarySync.selection();
    const inspected = () => document.querySelector('.details .asset-name')?.textContent || '';
    const gridWidth = () => document.querySelector('.asset-grid').clientWidth;
    const historyRows = () => document.querySelectorAll('.details .version-list[aria-label="版本树"] .related').length;
    const saysNone = () => Array.from(document.querySelectorAll('.details .version-list .muted'))
      .some((line) => line.textContent.includes('暂无生成记录') && getComputedStyle(line).visibility !== 'hidden');
    const press = (key, init = {}) => window.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init }));
    const pointer = (target, type, x, y) => target.dispatchEvent(new PointerEvent(type, { bubbles: true, cancelable: true,
      pointerId: 41, pointerType: 'mouse', button: 0, buttons: type === 'pointerdown' || type === 'pointermove' ? 1 : 0, clientX: x, clientY: y }));
    const api = async (path, body) => {
      const response = await fetch(path, { method: 'POST',
        headers: { 'content-type': 'application/json', 'x-mosa-client-token': sessionStorage.getItem('mosa.client-token') || '' },
        body: JSON.stringify(body) });
      if (!response.ok) throw new Error(path + ': ' + response.status);
      return response.json();
    };
    const search = (text) => {
      const input = document.querySelector('.search input');
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, text);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    };
    const scene = () => JSON.stringify({ ringed: ringed(), selection: selection(), inspected: inspected(), rows: historyRows(), none: saysNone(), cards: cards().map((card) => card.dataset.assetId) });
    const until = (check, label) => waitFor(check, label).catch((error) => { throw new Error(error.message + ' | ' + scene()); });
    // Focused by the app: the inspector shows it, nothing is ringed.
    const appFocused = (id, stem) => ringed().length === 0 && selection().selected === id && inspected().includes(stem);
    const picked = (id) => ringed().length === 1 && ringed()[0] === id;
    const cleared = (stem) => ringed().length === 0 && !selection().selected && inspected().includes(stem);
    const must = (value, label) => { if (!value) throw new Error(label + ' | ' + scene()); };

    // 1. The gallery just opened.
    await until(() => cards().length === 3 && appFocused(config.a, 'record-a'), 'the first card in the inspector without a ring');
    await until(() => historyRows() === 1, 'the record of the first card');
    const width = gridWidth();
    press('Delete');
    press('x', { ctrlKey: true });
    await sleep(250);
    must(!document.querySelector('[role="alertdialog"]') && !document.querySelector('.toast'), 'Delete or a cut acted on a card without a ring');
    must(appFocused(config.a, 'record-a'), 'the app focus moved');

    // 2. The arrows start from that card, and what they reach is ringed.
    press('ArrowRight');
    await until(() => picked(config.b), 'the arrow rings the card after the first');
    await until(saysNone, 'the picked card has no records');

    // 3. Escape: the first card is shown again, its version tree loads.
    press('Escape');
    await until(() => cleared('record-a'), 'cleared, the inspector shows the first card');
    await until(() => historyRows() === 1 && !saysNone(), 'the version tree of the shown first card');
    must(gridWidth() === width, 'the gallery width changed: ' + width + ' -> ' + gridWidth());
    press('Delete');
    await sleep(250);
    must(!document.querySelector('[role="alertdialog"]'), 'Delete acted with nothing picked');
    // The same for a first card without records: the line says so.
    search('plain');
    await until(() => cards().length === 2 && appFocused(config.b, 'plain-b'), 'the search focuses its first card without a ring');
    cardFor(config.c).click();
    await until(() => picked(config.c) && saysNone(), 'the second result picked');
    press('Escape');
    await until(() => cleared('plain-b'), 'cleared in the search');
    await until(saysNone, '暂无生成记录 for the shown first card');
    search('');
    await until(() => cards().length === 3 && appFocused(config.a, 'record-a'), 'back in the whole gallery');

    // 4. The list refreshes: a new first card, then its removal from outside.
    press('Escape');
    await until(() => cleared('record-a'), 'cleared before the import');
    const added = (await api('/api/assets/create', { projectId: 'default', imagePath: config.importPath, prompt: 'ring import' })).asset.id;
    await until(() => cardFor(added) && appFocused(added, 'import-d'), 'the refresh focuses the new first card without a ring');
    cardFor(added).dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 500, clientY: 300 }));
    await until(() => document.querySelector('.context-menu') && picked(added), 'a right-click picks the card');
    press('Escape');
    await until(() => !document.querySelector('.context-menu'), 'the menu closed');
    await api('/api/assets/batch', { action: 'trash', projectId: 'default', assetIds: [added] });
    await until(() => !cardFor(added) && appFocused(config.a, 'record-a'), 'the removal moves the focus on without a ring');
    must(gridWidth() === width, 'the gallery width changed after the refresh');

    // 5. A press on it is a sweep, as on any card without a ring.
    const box = cardFor(config.a).getBoundingClientRect();
    const x = box.left + box.width / 2, y = box.top + box.height / 2;
    pointer(cardFor(config.a), 'pointerdown', x, y);
    pointer(window, 'pointermove', x + 24, y + 24);
    await until(() => document.querySelector('.marquee-rect'), 'the press sweeps');
    must(!document.body.classList.contains('gp-card-dragging'), 'the press dragged a card without a ring');
    pointer(window, 'pointercancel', x + 24, y + 24);
    await until(() => !document.querySelector('.marquee-rect'), 'the sweep ended');

    // 6. Opening it in the viewer picks it: the ring is there afterwards.
    search('ring');
    await until(() => document.querySelector('.asset-grid[data-view-state="live"]') && appFocused(config.a, 'record-a'), 'focused by the app once more');
    press('Enter');
    await until(() => document.querySelector('.image-viewer'), 'the viewer');
    press('Escape');
    await until(() => !document.querySelector('.image-viewer') && picked(config.a), 'the viewed card is ringed');
    return { ok: true, width };
  })()`;
}
