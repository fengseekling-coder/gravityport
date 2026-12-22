// A picture the app moved the viewer to is nobody's pick. The viewer follows
// changes made elsewhere: the picture it shows is trashed, leaves the view and
// comes back, or its stack is dissolved. However it got there, a picture the
// user never chose carries no ring once the viewer closes and Delete leaves it
// alone. The flow also covers what the inspector keeps while its pane is
// closed with nothing picked: an unsaved prompt draft, and the wait for the
// first card's generation history.
import { PAGE_WAIT_SOURCE } from "./_shared.mjs";

export const name = "app-focus-viewer";
export const description = "two cards picked, the viewed one trashed elsewhere -> the viewer's next picture is not ringed and Delete ignores it -> same for one that left 收藏 and came back, and one handed out of a dissolved stack; a picture the user opened stays picked -> nothing picked: closing the pane keeps a prompt draft whose save failed, and an unanswered history never reads 暂无生成记录";

export async function run(ctx) {
  await ctx.prepare();
  const server = await ctx.startServer();
  try {
    // Oldest first, so the gallery reads a, b, c, d, then the rest.
    const ids = {};
    const colors = [[58, 138, 87], [186, 94, 60], [74, 127, 181], [150, 80, 170]];
    const names = ["stack-3", "stack-2", "stack-1", "fav-3", "fav-2", "fav-1", "d", "c", "b", "a"];
    for (const [index, key] of names.entries()) {
      const created = await ctx.api(server.origin, "POST", "/api/assets/create", {
        projectId: "default", imagePath: await ctx.makePng(`moved-${key}.png`, colors[index % colors.length]), prompt: `moved ${key}`,
      });
      ids[key] = created.asset.id;
    }
    for (const key of ["fav-1", "fav-2", "fav-3"]) await ctx.api(server.origin, "POST", `/api/assets/default/${encodeURIComponent(ids[key])}/favorite`);
    const { stack } = await ctx.api(server.origin, "POST", "/api/asset-stacks", {
      projectId: "default", assetIds: [ids["stack-1"], ids["stack-2"], ids["stack-3"]],
    });
    // A late thumbnail is a library change of its own: start once all are final.
    for (const id of Object.values(ids)) await waitForThumbnail(ctx, server, id);
    const result = await ctx.runInPage(server, pageSource({
      ids, stackId: stack.id, importPath: await ctx.makePng("moved-import.png", [200, 160, 60]),
    }), { windowSize: [1440, 940] });
    if (result?.ok !== true) throw new Error(`app-focus-viewer: ${JSON.stringify(result)}`);
    const trash = await ctx.api(server.origin, "GET", "/api/assets?project=default&trash=1&limit=50");
    const trashed = (trash.assets || []).map((asset) => asset.id).sort();
    const expected = [ids.c, ids["fav-1"], result.trashedMember].sort();
    if (JSON.stringify(trashed) !== JSON.stringify(expected)) throw new Error(`only the pictures trashed elsewhere may be in the trash: ${JSON.stringify({ trashed, expected })}`);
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
  throw new Error(`app-focus-viewer seed: asset ${id} never got a thumbnail`);
}

function pageSource(config) {
  return `(async () => {
    const config = ${JSON.stringify(config)};
    const ids = config.ids;
${PAGE_WAIT_SOURCE}
    // Requests of the page itself: a prompt save can be refused, a history held.
    const gate = { refuseSaves: false, refused: 0, holdHistory: false, held: [] };
    const realFetch = window.fetch.bind(window);
    window.fetch = (input, init) => {
      const url = String(typeof input === 'string' ? input : input.url);
      const method = String(init?.method || 'GET').toUpperCase();
      if (gate.refuseSaves && method === 'PATCH') {
        gate.refused += 1;
        return Promise.resolve(new Response(JSON.stringify({ error: 'simulated outage' }), { status: 503, headers: { 'content-type': 'application/json' } }));
      }
      if (gate.holdHistory && url.includes('/generation-history')) {
        return new Promise((resolve, reject) => gate.held.push(() => realFetch(input, init).then(resolve, reject)));
      }
      return realFetch(input, init);
    };
    // Changes from elsewhere go around the gate.
    const api = async (path, method, body) => {
      const response = await realFetch(path, { method,
        headers: { 'content-type': 'application/json', 'x-mosa-client-token': sessionStorage.getItem('mosa.client-token') || '' },
        body: body && JSON.stringify(body) });
      if (!response.ok) throw new Error(method + ' ' + path + ': ' + response.status);
      return response.json();
    };
    const trash = (id) => api('/api/assets/batch', 'POST', { action: 'trash', projectId: 'default', assetIds: [id] });
    const cards = () => Array.from(document.querySelectorAll('.asset-card[data-asset-id]'));
    const cardFor = (id) => cards().find((card) => card.dataset.assetId === id) || null;
    const ringed = () => cards().filter((card) => card.classList.contains('asset-selected')).map((card) => card.dataset.assetId);
    const selection = () => window.__mosaLibrarySync.selection();
    const viewer = () => document.querySelector('.image-viewer');
    const inspected = () => document.querySelector('.details .asset-name')?.textContent || '';
    const live = () => Boolean(document.querySelector('.asset-grid[data-view-state="live"]'));
    const historyRows = () => document.querySelectorAll('.details .version-list[aria-label="版本树"] .related').length;
    const saysNone = () => Array.from(document.querySelectorAll('.details .version-list .muted'))
      .some((line) => line.textContent.includes('暂无生成记录') && getComputedStyle(line).visibility !== 'hidden');
    const nav = (label) => document.querySelector('.main-nav .nav-row[aria-label="' + label + '"]').click();
    const press = (key, init = {}) => window.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init }));
    const open = (id) => cardFor(id).dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
    const button = (label) => document.querySelector('button[aria-label="' + label + '"]');
    const scene = () => JSON.stringify({ ringed: ringed(), selection: selection(), inspected: inspected(), viewer: Boolean(viewer()),
      rows: historyRows(), none: saysNone(), held: gate.held.length, refused: gate.refused, cards: cards().map((card) => card.dataset.assetId), ids });
    const until = (check, label) => waitFor(check, label).catch((error) => { throw new Error(error.message + ' | ' + scene()); });
    const must = (value, label) => { if (!value) throw new Error(label + ' | ' + scene()); };
    const picked = (id) => ringed().length === 1 && ringed()[0] === id;
    const showing = (id) => viewer() && selection().selected === id;
    // The viewer closes on a picture the user never chose.
    const closesUnpicked = async (label) => {
      press('Escape');
      await until(() => !viewer() && live(), label + ': the viewer closed');
      await sleep(250);
      must(ringed().length === 0 && selection().selectedIds.length === 0, label + ': a picture nobody picked is selected');
      press('Delete');
      await sleep(250);
      must(!document.querySelector('[role="alertdialog"]') && !document.querySelector('.toast'), label + ': Delete acted on it');
    };

    // 1. Two cards picked, the viewed one is trashed elsewhere.
    await until(() => cardFor(ids.a) && live() && selection().selected, 'the gallery');
    cardFor(ids.a).click();
    await until(() => picked(ids.a), 'the first card picked');
    cardFor(ids.c).dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, metaKey: true, ctrlKey: true }));
    await until(() => ringed().length === 2 && selection().selected === ids.c, 'two cards picked');
    button('在查看器中打开').click();
    await until(() => showing(ids.c), 'the viewer on the second pick');
    must(selection().keys.length === 2, 'opening the viewer kept both picks');
    await trash(ids.c);
    await until(() => showing(ids.d), 'the viewer moved to the next picture');
    await closesUnpicked('trashed under a batch');

    // 2. The picture the viewer was moved to leaves the view and comes back.
    nav('收藏');
    await until(() => live() && cards().length === 3 && cardFor(ids['fav-1']), 'three favorites');
    const favorite = async (id, on) => {
      const { asset } = await api('/api/assets/default/' + encodeURIComponent(id) + '/favorite', 'POST');
      must(Boolean(asset.favorite) === on, 'favorite of ' + id);
    };
    const outside = () => !selection().focus && !selection().keys.length;
    open(ids['fav-1']);
    await until(() => showing(ids['fav-1']), 'the viewer on a favorite');
    await trash(ids['fav-1']);
    await until(() => showing(ids['fav-2']), 'the viewer moved to the next favorite');
    await favorite(ids['fav-2'], false);
    await until(() => showing(ids['fav-2']) && outside(), 'it left the favorites, the viewer keeps it');
    await favorite(ids['fav-2'], true);
    await until(() => showing(ids['fav-2']) && selection().focus, 'it is a favorite again');
    await closesUnpicked('back in the view');
    // One the user opened is still theirs after the same round trip.
    open(ids['fav-3']);
    await until(() => showing(ids['fav-3']), 'the viewer on the last favorite');
    await favorite(ids['fav-3'], false);
    await until(() => showing(ids['fav-3']) && outside(), 'the opened one left the favorites');
    await favorite(ids['fav-3'], true);
    await until(() => showing(ids['fav-3']) && selection().focus, 'the opened one is back');
    press('Escape');
    await until(() => !viewer() && picked(ids['fav-3']), 'the picture the user opened is ringed');

    // 3. A stack dissolved elsewhere hands the viewer's picture to the gallery.
    nav('所有素材');
    const members = [ids['stack-1'], ids['stack-2'], ids['stack-3']];
    const cover = () => cards().find((card) => card.querySelector('.stack-mark'));
    await until(() => live() && cover(), 'the stack in the gallery');
    cover().querySelector('.stack-mark').dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
    await until(() => live() && cards().length === 3 && members.every(cardFor), 'inside the stack');
    const trashedMember = cards()[0].dataset.assetId;
    const following = cards()[1].dataset.assetId;
    open(trashedMember);
    await until(() => showing(trashedMember), 'the viewer inside the stack');
    await trash(trashedMember);
    await until(() => showing(following), 'the viewer moved to the next member');
    await api('/api/asset-stacks/' + encodeURIComponent(config.stackId), 'DELETE', { projectId: 'default' });
    // The grid is not mounted under the viewer; its title counts the view's cards.
    const total = () => document.querySelector('.viewer-title span')?.textContent || '';
    await until(() => showing(following) && total().endsWith('/ 7'), 'the gallery behind the viewer, ' + total());
    must(cards().length === 0, 'the viewer still covers the gallery');
    await closesUnpicked('handed out of the stack');
    must(cardFor(following) && cardFor(ids.a), 'back in the whole gallery');

    // 4. Nothing picked, a prompt draft whose save fails: closing the pane keeps it.
    cardFor(ids.b).click();
    await until(() => picked(ids.b), 'a card picked');
    press('Escape');
    await until(() => ringed().length === 0 && !selection().selected && inspected().includes('moved-a'), 'cleared, the first card is shown');
    const editor = () => document.querySelector('.details textarea.detail-editor[aria-label="编辑提示词"]');
    const activate = await waitFor(() => document.querySelector('#asset-prompt'), 'the prompt of the first card');
    activate.click();
    await until(editor, 'the prompt editor');
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(editor(), 'a draft that was not saved');
    editor().dispatchEvent(new Event('input', { bubbles: true }));
    gate.refuseSaves = true;
    editor().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', metaKey: true, ctrlKey: true, bubbles: true, cancelable: true }));
    await until(() => gate.refused > 0 && editor(), 'the save failed, the editor stays');
    button('关闭素材详情').click();
    await until(() => button('显示素材详情') && !editor(), 'the pane closed');
    await sleep(100);
    button('显示素材详情').click();
    await until(() => editor()?.value === 'a draft that was not saved', 'the draft is still there');
    editor().dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    await until(() => !editor(), 'the draft given up');
    gate.refuseSaves = false;

    // 5. The pane closed and reopened before the history answered.
    gate.holdHistory = true;
    const added = (await api('/api/assets/create', 'POST', { projectId: 'default', imagePath: config.importPath, prompt: 'moved import' })).asset.id;
    await api('/api/generations', 'POST', { projectId: 'default', output_asset_id: added,
      provider: 'e2e-provider', model: 'e2e-model', effective_prompt: 'moved import record' });
    await until(() => cardFor(added) && inspected().includes('moved-import') && gate.held.length > 0, 'the history of the new first card is on its way');
    press('Escape');
    await until(() => !selection().selected && inspected().includes('moved-import'), 'nothing picked');
    button('关闭素材详情').click();
    await until(() => button('显示素材详情'), 'the pane closed again');
    await sleep(100);
    button('显示素材详情').click();
    await until(() => inspected().includes('moved-import'), 'the pane is back');
    for (let i = 0; i < 8; i += 1) { must(!saysNone(), 'an unanswered history reads as none'); await sleep(50); }
    gate.holdHistory = false;
    for (const release of gate.held.splice(0)) release();
    await until(() => historyRows() === 1 && !saysNone(), 'the record of the new first card');
    return { ok: true, trashedMember };
  })()`;
}
