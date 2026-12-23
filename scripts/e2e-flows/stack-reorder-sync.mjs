// A2: reordering inside a stack that is larger than one gallery page. The
// manual order lives on the server; one drag sends one relative move (never
// the whole member list, never a window reload), the answer re-sorts the
// loaded cards in place, and the live sync merges the same change like any
// other. Covered here: a drag while the next page is still unloaded, two drags
// in a row without waiting for the sync, the Shift range anchor following its
// card (not its old index) after a move, the full rendered order equal to the
// database after the next page loads, and the reading position holding while
// another window reorders the stack, and the viewer stepping from a member
// moved past the loaded window by another writer to its real successor.
import { PAGE_WAIT_SOURCE } from "./_shared.mjs";

export const name = "stack-reorder-sync";
export const description = "130-member stack, first page loaded: drag before -> one POST /move, no PATCH, no reload -> second drag right after -> server order = block moves -> Shift range follows the moved anchor card -> next page loads, rendered order = server order -> another window's move keeps scrollTop";

const STACK_SIZE = 130;

export async function run(ctx) {
  await ctx.prepare();
  const server = await ctx.startServer();
  try {
    const memberIds = [];
    for (let index = 0; index < STACK_SIZE; index += 1) {
      const created = await ctx.api(server.origin, "POST", "/api/assets/create", {
        projectId: "default",
        imagePath: await ctx.makePng(`stack-reorder-sync-${index}.png`, [30 + (index * 7) % 200, 80 + (index * 13) % 150, 160]),
        prompt: `stack reorder sync ${index}`,
      });
      memberIds.push(created.asset.id);
    }
    const created = await ctx.api(server.origin, "POST", "/api/asset-stacks", { projectId: "default", assetIds: memberIds });
    const stackId = created?.stack?.id;
    if (!stackId) throw new Error(`seed stack failed: ${JSON.stringify(created)}`);
    const result = await ctx.runInPage(server, pageSource({ stackId, stackSize: STACK_SIZE }), { windowSize: [1440, 940] });
    if (result?.ok !== true) throw new Error(`stack-reorder-sync: ${JSON.stringify(result)}`);

    // Node-side truth: the final order is the page's expectation, and every
    // member is still there exactly once.
    const final = [];
    let cursor = "";
    for (let guard = 0; guard < 10; guard += 1) {
      const page = await ctx.api(server.origin, "GET", `/api/asset-stacks/${stackId}/assets?project=default&sort=manual&limit=100${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`);
      for (const asset of page.assets || []) final.push(asset.id);
      cursor = page.page?.nextCursor || "";
      if (!cursor) break;
    }
    if (JSON.stringify(final) !== JSON.stringify(result.expectedFinal)) {
      throw new Error(`final server order ${JSON.stringify(final)} != page expectation ${JSON.stringify(result.expectedFinal)}`);
    }
    if (new Set(final).size !== STACK_SIZE) throw new Error(`stack lost or duplicated members: ${final.length}`);
    return { stackId, moves: result.moves, scroll: result.scroll };
  } finally {
    await server.stop();
  }
}

function pageSource(config) {
  return `(async () => {
    const config = ${JSON.stringify(config)};
    // 130 thumbnails alone pass the default 250-entry buffer; the request
    // counts below must not lose entries to it.
    performance.setResourceTimingBufferSize(5000);
    ${PAGE_WAIT_SOURCE}
    // The app's own requests can be held at their answer (gates), to stage
    // races deterministically; the flow's reads go around the gates.
    const realFetch = window.fetch.bind(window);
    const gates = new Map();
    const arrivals = new Map();
    const gate = (part) => { let open; const promise = new Promise((resolve) => { open = resolve; }); gates.set(part, promise); return () => { gates.delete(part); open(); }; };
    const starts = new Map();
    const moveAnswers = [];
    window.fetch = async (input, init) => {
      const asked = String(input?.url || input);
      for (const [part] of gates) if (typeof part === 'function' ? part(asked) : asked.includes(part)) { starts.set(part, (starts.get(part) || 0) + 1); break; }
      const response = await realFetch(input, init);
      if (asked.includes('/api/asset-stacks/' + config.stackId + '/move')) {
        moveAnswers.push({ request: JSON.parse(init.body), status: response.status, result: await response.clone().json() });
      }
      const url = String(input?.url || input);
      for (const [part, held] of gates) if (typeof part === 'function' ? part(url) : url.includes(part)) { arrivals.set(part, (arrivals.get(part) || 0) + 1); await held; break; }
      return response;
    };
    async function api(path, method, body) {
      const token = sessionStorage.getItem('mosa-client-token') || '';
      const response = await realFetch(path, {
        method: method || 'GET',
        headers: { 'x-mosa-client-token': token, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      const text = await response.text();
      if (!response.ok) throw new Error((method || 'GET') + ' ' + path + ' -> ' + response.status + ': ' + text.slice(0, 200));
      return text ? JSON.parse(text) : null;
    }
    const serverOrder = async () => {
      const ids = [];
      let cursor = '';
      for (let guard = 0; guard < 10; guard += 1) {
        // e2eProbe marks the flow's own truth reads, so the request counts
        // below see only the app's requests.
        const page = await api('/api/asset-stacks/' + config.stackId + '/assets?project=default&sort=manual&limit=100&e2eProbe=1' + (cursor ? '&cursor=' + encodeURIComponent(cursor) : ''));
        for (const asset of page.assets || []) ids.push(asset.id);
        cursor = page.page?.nextCursor || '';
        if (!cursor) break;
      }
      return ids;
    };
    const grid = () => document.querySelector('.asset-grid');
    const loadedCount = () => Number(grid()?.getAttribute('data-loaded-assets') || 0);
    const cardFor = (id) => document.querySelector('.asset-card[data-asset-id="' + id + '"]');
    const renderedIds = () => Array.from(document.querySelectorAll('.asset-grid .asset-card:not(.asset-card-virtual-placeholder)'))
      .map((card) => card.getAttribute('data-asset-id')).filter(Boolean);
    const selectedIds = () => Array.from(document.querySelectorAll('.asset-card.asset-selected')).map((card) => card.getAttribute('data-asset-id'));
    const centerOf = (el) => { const box = el.getBoundingClientRect(); return { x: box.left + box.width / 2, y: box.top + box.height / 2 }; };
    const requests = (part) => performance.getEntriesByType('resource').filter((entry) => entry.name.includes(part)).length;
    const syncs = () => Number(window.__mosaLibrarySync?.stats()?.syncs || 0);
    const selection = () => window.__mosaLibrarySync?.selection?.() || { selectedIds: [], selected: '' };
    const viewerName = () => document.querySelector('.viewer-title[data-loaded-assets] strong')?.textContent || '';
    const key = (name) => window.dispatchEvent(new KeyboardEvent('keydown', { key: name, bubbles: true }));
    const DRAG_ID = 47;
    const pointer = (target, type, x, y, extra = {}) => target.dispatchEvent(new PointerEvent(type, {
      bubbles: true, cancelable: true, pointerId: DRAG_ID, pointerType: 'mouse', button: 0,
      buttons: type === 'pointerup' ? 0 : 1, clientX: x, clientY: y, ...extra,
    }));
    const click = (card, modifiers = {}) => card.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1, ...modifiers }));
    async function waitForGalleryStable(timeoutMs = 8000) {
      const snapshot = () => Array.from(document.querySelectorAll('.asset-grid .asset-card')).map((card) => {
        const r = card.getBoundingClientRect();
        return card.getAttribute('data-asset-id') + ':' + Math.round(r.left) + ',' + Math.round(r.top);
      }).join('|');
      let previous = snapshot();
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        await sleep(120);
        const next = snapshot();
        if (next === previous) return true;
        previous = next;
      }
      throw new Error('gallery layout never stabilized');
    }
    // The app swallows the first synthetic click after a drag (its flag only
    // resets on a real pointerdown): re-click until the check holds.
    async function clickUntil(check, label, card, modifiers) {
      for (let attempt = 1; ; attempt += 1) {
        click(card, modifiers);
        try { return await waitFor(check, label, 3000); }
        catch (error) { if (attempt >= 4) throw error; }
      }
    }
    // The rendered cards must sit in the server's relative order (the grid
    // renders a window of the loaded list, in list order).
    const renderedMatches = (order) => {
      const rendered = renderedIds();
      const position = new Map(order.map((id, index) => [id, index]));
      const ranks = rendered.map((id) => position.get(id));
      if (ranks.some((rank) => rank == null)) return false;
      return ranks.every((rank, index) => index === 0 || rank > ranks[index - 1]);
    };
    const moveBlockRelative = (items, movingIds, targetId, placement) => {
      const moving = new Set(movingIds);
      const block = items.filter((id) => moving.has(id));
      const rest = items.filter((id) => !moving.has(id));
      let at = rest.indexOf(targetId);
      if (at < 0) at = rest.length;
      else if (placement === 'after') at += 1;
      rest.splice(at, 0, ...block);
      return rest;
    };
    // Select the card (only a selected card drags), press it, walk to the
    // target's left (before) or right (after) half, wait for the reorder line
    // and let go. Does not wait for the server.
    async function dragOnto(dragId, targetId, placement) {
      await waitForGalleryStable();
      if (!(selectedIds().length === 1 && selectedIds()[0] === dragId)) {
        await clickUntil(() => selectedIds().length === 1 && selectedIds()[0] === dragId, 'drag source selected', cardFor(dragId));
        await waitForGalleryStable();
      }
      const press = cardFor(dragId);
      const from = centerOf(press);
      pointer(press, 'pointerdown', from.x, from.y);
      await sleep(40);
      const box = cardFor(targetId).getBoundingClientRect();
      const to = { x: box.left + box.width * (placement === 'before' ? 0.25 : 0.75), y: box.top + box.height / 2 };
      for (let i = 1; i <= 6; i += 1) {
        pointer(window, 'pointermove', from.x + (to.x - from.x) * i / 6, from.y + (to.y - from.y) * i / 6);
        await sleep(40);
      }
      const lineClass = placement === 'before' ? 'stack-reorder-before' : 'stack-reorder-after';
      await waitFor(() => cardFor(targetId)?.classList.contains(lineClass), 'reorder line ' + lineClass + ' on ' + targetId, 3000);
      pointer(window, 'pointerup', to.x, to.y);
      await sleep(80);
      click(press);
    }

    try {
      // ── Enter the stack; only the first page (100 of 130) is loaded ──
      await waitFor(() => renderedIds().length === 1 && cardFor(renderedIds()[0])?.querySelector('.stack-mark'), 'root gallery shows the stack card');
      await waitForGalleryStable();
      cardFor(renderedIds()[0]).dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true }));
      await waitFor(() => renderedIds().length > 3 && renderedIds().every((id) => !cardFor(id)?.querySelector('.stack-mark')), 'stack view shows member cards');
      await waitFor(() => loadedCount() === 100, 'first page loaded (100 of ' + config.stackSize + ')');
      await waitForGalleryStable();
      let expected = await serverOrder();
      if (expected.length !== config.stackSize) throw new Error('server order length ' + expected.length);
      if (!renderedMatches(expected)) throw new Error('stack view does not show the manual order: ' + JSON.stringify(renderedIds().slice(0, 10)) + ' vs ' + JSON.stringify(expected.slice(0, 10)));

      const movesBefore = requests('/move');
      const patchesBefore = requests('/order');
      // The app's first-page reads of this stack (a window reload re-reads it).
      const appFirstPageReads = () => performance.getEntriesByType('resource').filter((entry) => entry.name.includes('/api/asset-stacks/' + config.stackId + '/assets?')
        && !entry.name.includes('cursor=') && !entry.name.includes('e2eProbe=1')).length;
      const reloadsBefore = appFirstPageReads();

      // ── Drag 1 and drag 2, back to back (no wait for the sync between) ──
      const view1 = renderedIds();
      const drag1 = { id: view1[3], target: view1[0], placement: 'before' };
      await dragOnto(drag1.id, drag1.target, drag1.placement);
      expected = moveBlockRelative(expected, [drag1.id], drag1.target, drag1.placement);
      await waitFor(() => renderedIds()[0] === drag1.id, 'the dragged card moves to the front at once');
      const view2 = renderedIds();
      const drag2 = { id: view2[6], target: view2[1], placement: 'after' };
      await dragOnto(drag2.id, drag2.target, drag2.placement);
      expected = moveBlockRelative(expected, [drag2.id], drag2.target, drag2.placement);
      await waitFor(async () => JSON.stringify(await serverOrder()) === JSON.stringify(expected), 'server order = both moves');
      await waitFor(() => renderedMatches(expected), 'rendered order = server order after both moves');
      const moveRequests = requests('/move') - movesBefore;
      if (moveRequests !== 2) throw new Error('two drags must send exactly two move requests, sent ' + moveRequests);
      if (requests('/order') !== patchesBefore) throw new Error('a drag sent the whole member list (PATCH /order)');
      const reloads = appFirstPageReads() - reloadsBefore;
      if (reloads !== 0) throw new Error('a drag reloaded the stack window (' + reloads + ' first-page reads)');
      if (loadedCount() !== 100) throw new Error('loaded count changed under the drags: ' + loadedCount());

      // ── Shift range anchor follows its card after a move ──
      await waitForGalleryStable();
      const view3 = renderedIds();
      const anchorId = view3[8];
      await clickUntil(() => selectedIds().length === 1 && selectedIds()[0] === anchorId, 'anchor card selected', cardFor(anchorId));
      await dragOnto(anchorId, view3[0], 'before');
      expected = moveBlockRelative(expected, [anchorId], view3[0], 'before');
      await waitFor(() => renderedIds()[0] === anchorId, 'anchor card moved to the front');
      await waitFor(async () => JSON.stringify(await serverOrder()) === JSON.stringify(expected), 'server order = anchor move');
      await waitForGalleryStable();
      const view4 = renderedIds();
      const rangeEnd = view4[3];
      const wantedRange = view4.slice(0, 4);
      await clickUntil(() => JSON.stringify(selectedIds().slice().sort()) === JSON.stringify(wantedRange.slice().sort()),
        'Shift-click selects from the moved anchor (now first) to the fourth card | selected=' + JSON.stringify(selectedIds()), cardFor(rangeEnd), { shiftKey: true });
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));

      // ── Review-2 H3: the selected card moves past the loaded window ──
      // Another window moves the one selected card beyond page one. The
      // selection must not keep it as a hidden target: the inspector and a
      // Delete would act on different cards.
      await waitForGalleryStable();
      const solo = renderedIds()[5];
      await clickUntil(() => selectedIds().length === 1 && selectedIds()[0] === solo, 'solo card selected', cardFor(solo));
      let syncsMark = syncs();
      await api('/api/asset-stacks/' + config.stackId + '/move', 'POST', { projectId: 'default', assetIds: [solo], anchorId: expected[expected.length - 1], placement: 'after' });
      expected = moveBlockRelative(expected, [solo], expected[expected.length - 1], 'after');
      await waitFor(() => syncs() > syncsMark && !cardFor(solo), 'the moved card leaves page one');
      const afterSolo = selection();
      if (afterSolo.selected === solo || afterSolo.selectedIds.includes(solo) || afterSolo.keys.includes('a:' + solo)) {
        throw new Error('a card past the loaded window stayed selected: ' + JSON.stringify(afterSolo));
      }

      // ── A cross-page selection cannot reorder, and says so ──
      // ⌘A selects all members (30 of them not loaded); ⌘-click frees one
      // loaded card as a target. Dragging onto it shows no insertion line,
      // sends no move, and tells the user why.
      // The app's next-page read is held from here until the viewer segment
      // steps across the page boundary: nothing may load the rest meanwhile.
      const nextPageRead = (url) => url.includes('/api/asset-stacks/' + config.stackId + '/assets?') && url.includes('cursor=')
        && !url.includes('fields=selection') && !url.includes('e2eProbe=1');
      const holdNextPage = gate(nextPageRead);
      await waitForGalleryStable();
      if (!(loadedCount() < config.stackSize)) throw new Error('the cross-page check needs unloaded members, loaded ' + loadedCount());
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'a', metaKey: true, bubbles: true }));
      await waitFor(() => selection().keys.length === config.stackSize && expected.every(id => selection().keys.includes('a:' + id))
        && selection().selectedIds.length === loadedCount(), 'select-all takes every member across pages and highlights only loaded cards');
      const view6 = renderedIds();
      const freed = view6[1];
      await clickUntil(() => selection().keys.length === config.stackSize - 1 && !selection().keys.includes('a:' + freed)
        && !selection().selectedIds.includes(freed), 'the target card leaves the selection', cardFor(freed), { metaKey: true });
      await waitForGalleryStable();
      const movesBeforeBlocked = requests('/move');
      {
        const press = cardFor(view6[0]);
        const from = centerOf(press);
        pointer(press, 'pointerdown', from.x, from.y);
        await sleep(40);
        const box = cardFor(freed).getBoundingClientRect();
        const to = { x: box.left + box.width * 0.75, y: box.top + box.height / 2 };
        for (let i = 1; i <= 6; i += 1) {
          pointer(window, 'pointermove', from.x + (to.x - from.x) * i / 6, from.y + (to.y - from.y) * i / 6);
          await sleep(40);
        }
        await waitFor(() => /尚未加载|aren’t loaded/.test(document.querySelector('.toast')?.textContent || ''), 'the drag explains why it cannot reorder');
        if (cardFor(freed).classList.contains('stack-reorder-after') || cardFor(freed).classList.contains('stack-reorder-before')) {
          throw new Error('an insertion line showed for a cross-page selection');
        }
        pointer(window, 'pointerup', to.x, to.y);
        await sleep(200);
      }
      if (requests('/move') !== movesBeforeBlocked) throw new Error('a cross-page selection sent a move');
      key('Escape');
      await waitForGalleryStable();

      // ── Review-2 M3 / review-4 M3: the move answer lands while the viewer shows the card ──
      // Another window moves B past page one (after the 120th member) while
      // this window's sync is held, so this window still shows B on page one;
      // an attempted drop there must now be refused. A real move after a
      // loaded C still echoes into the viewer. The other window then moves A
      // past page one, so → must still find its real successor after B.
      await waitForGalleryStable();
      const view5 = renderedIds();
      const cardB = view5[2];
      const cardA = view5[0];
      const cardC = view5[3];
      const holdSync = gate('/api/library-changes');
      const holdRows = gate('/api/gallery-rows');
      const farAnchor = expected[119];
      await api('/api/asset-stacks/' + config.stackId + '/move', 'POST', { projectId: 'default', assetIds: [cardB], anchorId: farAnchor, placement: 'after' });
      expected = moveBlockRelative(expected, [cardB], farAnchor, 'after');
      const beforeRejected = moveAnswers.length;
      await dragOnto(cardA, cardB, 'after');
      await waitFor(() => moveAnswers.length === beforeRejected + 1, 'the stale drop received an answer');
      const rejected = moveAnswers.at(-1);
      if (rejected.status !== 409 || rejected.result.code !== 'TARGET_OUT_OF_SCOPE'
        || rejected.request.scope?.request?.stackId !== config.stackId || !rejected.request.scope.loadedThrough
        || rejected.request.scope.loadedThrough !== rejected.request.cursor) {
        throw new Error('expected rejection at the loaded boundary: ' + JSON.stringify(rejected));
      }
      await waitFor(() => /已不在当前视图|no longer in (the|this) view/.test(document.querySelector('.toast')?.textContent || ''), 'the stale drop explains the scope change');
      if (JSON.stringify(await serverOrder()) !== JSON.stringify(expected)) throw new Error('the rejected drag changed server order');
      // Place C just inside the cursor while the grid still shows it near
      // the top. A's echo will land between C and the old boundary member.
      const boundary = expected[loadedCount() - 2];
      await api('/api/asset-stacks/' + config.stackId + '/move', 'POST', { projectId: 'default', assetIds: [cardC], anchorId: boundary, placement: 'before' });
      expected = moveBlockRelative(expected, [cardC], boundary, 'before');
      const holdMove = gate('/move');
      const movesMark = requests('/move');
      await dragOnto(cardA, cardC, 'after');
      expected = moveBlockRelative(expected, [cardA], cardC, 'after');
      await waitFor(() => requests('/move') > movesMark && arrivals.get('/move') === 1, 'the valid move answer is held');
      if (JSON.stringify(await serverOrder()) !== JSON.stringify(expected)) throw new Error('the in-window move did not reach the server');
      await waitFor(() => selection().selected === cardA, 'A is the focused card');
      key('Enter');
      await waitFor(() => viewerName() !== '', 'the viewer opens on A');
      const shownName = viewerName();
      // The grid is unmounted while the viewer is open: its list size shows
      // on the viewer title instead.
      const viewerCount = () => Number(document.querySelector('.viewer-title[data-loaded-assets]')?.getAttribute('data-loaded-assets') || 0);
      const countBefore = viewerCount();
      const viewerIndex = () => Number((document.querySelector('.viewer-title[data-loaded-assets] span')?.textContent || '').split('/')[0].trim() || 0);
      if (viewerIndex() !== 1) throw new Error('A should be the first card before the answer, viewer at ' + viewerIndex());
      holdMove();
      // B is still in the local order until the held sync lands.
      await waitFor(() => viewerIndex() === countBefore - 1, 'the move echo re-sorts A just before the boundary member');
      if (viewerName() !== shownName) throw new Error('the move answer pulled the viewer off its picture: ' + shownName + ' -> ' + viewerName());
      if (viewerCount() !== countBefore) throw new Error('the move answer changed the viewer list under it: ' + countBefore + ' -> ' + viewerCount());
      // A past-window pin retains its local slot. Move the only remaining
      // row behind it to the front so the pin sits exactly at the page edge.
      await api('/api/asset-stacks/' + config.stackId + '/move', 'POST', { projectId: 'default', assetIds: [boundary], anchorId: cardC, placement: 'before' });
      expected = moveBlockRelative(expected, [boundary], cardC, 'before');
      await api('/api/asset-stacks/' + config.stackId + '/move', 'POST', { projectId: 'default', assetIds: [cardA], anchorId: cardB, placement: 'after' });
      expected = moveBlockRelative(expected, [cardA], cardB, 'after');
      const syncMark = syncs();
      holdSync();
      holdRows();
      await waitFor(() => syncs() > syncMark, 'the held sync merges');
      await waitFor(() => selection().selected === cardA && viewerName() === shownName
        && viewerCount() === countBefore - 1 && viewerIndex() === viewerCount(),
        'B leaves the loaded list and A stays its last card (viewer at ' + viewerIndex() + ' of ' + viewerCount() + ')');
      await waitFor(async () => JSON.stringify(await serverOrder()) === JSON.stringify(expected), 'server order = A after B, past page one');
      const successor = expected[expected.indexOf(cardA) + 1];
      // The page → asks for must be read now, after the moves and the sync:
      // nothing may have asked for it earlier.
      if (starts.get(nextPageRead)) throw new Error('the next page was requested before the viewer crossed: ' + starts.get(nextPageRead));
      key('ArrowRight');
      await waitFor(() => (starts.get(nextPageRead) || 0) === 1 && (arrivals.get(nextPageRead) || 0) === 1, 'the crossing asks for the next page and its answer is held');
      holdNextPage();
      await waitFor(() => selection().selected !== cardA, 'the viewer steps across the page boundary');
      if (selection().selected !== successor) {
        throw new Error('→ from A went to ' + selection().selected + ' (index ' + expected.indexOf(selection().selected) + '), not the member after A ' + successor + ' (index ' + expected.indexOf(successor) + ')');
      }
      key('Escape');
      await waitFor(() => viewerName() === '', 'the viewer closes');
      await waitFor(() => loadedCount() === config.stackSize, 'the crossing loaded the rest of the stack');
      await waitForGalleryStable();
      if (!renderedMatches(expected)) throw new Error('rendered order != server order after the held move');

      // ── Load the next page: the whole rendered list equals the server ──
      const scroller = grid();
      scroller.scrollTop = scroller.scrollHeight;
      await waitFor(() => loadedCount() === config.stackSize, 'next page loaded (' + config.stackSize + ')');
      const seen = [];
      scroller.scrollTop = 0;
      await waitForGalleryStable();
      for (let guard = 0; guard < 80; guard += 1) {
        for (const id of renderedIds()) if (!seen.includes(id)) seen.push(id);
        if (scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 2) break;
        scroller.scrollTop += Math.max(100, scroller.clientHeight - 120);
        await waitForGalleryStable();
      }
      if (JSON.stringify(seen) !== JSON.stringify(expected)) {
        throw new Error('rendered list != server order | rendered=' + JSON.stringify(seen) + ' | server=' + JSON.stringify(expected));
      }

      // ── Another window reorders: the reading position holds ──
      scroller.scrollTop = Math.round(scroller.scrollHeight / 3);
      await waitForGalleryStable();
      const held = scroller.scrollTop;
      const syncsBefore = syncs();
      const tail = expected.slice(-2);
      await api('/api/asset-stacks/' + config.stackId + '/move', 'POST', { projectId: 'default', assetIds: [tail[1]], anchorId: tail[0], placement: 'before' });
      expected = moveBlockRelative(expected, [tail[1]], tail[0], 'before');
      await waitFor(() => syncs() > syncsBefore, 'the live sync merges the other window\\'s move');
      await waitForGalleryStable();
      const scrollAfter = scroller.scrollTop;
      if (Math.abs(scrollAfter - held) > 2) throw new Error('reading position jumped: ' + held + ' -> ' + scrollAfter);
      if (!renderedMatches(expected)) throw new Error('rendered order != server order after the other window\\'s move');

      return { ok: true, moves: moveRequests, expectedFinal: expected, scroll: { held, after: scrollAfter } };
    } catch (error) {
      return { ok: false, error: String(error?.message || error), rendered: renderedIds().slice(0, 20), loaded: loadedCount(), toast: document.querySelector('.toast')?.textContent || '' };
    }
  })()`;
}
