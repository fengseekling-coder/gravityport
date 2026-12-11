// A press on a selected stack card is also the first half of a double-click
// into the stack, and the read of the stack's member paths (for a drag out of
// the window) holds the local service for as long as it runs. The read starts
// only once the press has become a drag: a press that never moves, or moves
// less than the drag threshold, asks for nothing; a drag past the threshold
// asks for the slim member rows (ids and file paths, one page) and hands every
// member path to the system drag when the pointer leaves the window.
import { PAGE_WAIT_SOURCE } from "./_shared.mjs";

export const name = "stack-drag-prefetch";
export const description = "selected stack card: press and release, double press, press + 3px move send no member read -> a plain card drag sends none -> press + 24px move reads the members once (fields=selection, no count) -> leaving the window hands the system drag every member path in stack order";

export async function run(ctx) {
  await ctx.prepare();
  const server = await ctx.startServer();
  try {
    const create = async (key, color) => (await ctx.api(server.origin, "POST", "/api/assets/create", {
      projectId: "default", imagePath: await ctx.makePng(`stack-prefetch-${key}.png`, color), prompt: `stack prefetch ${key}`,
    })).asset.id;
    const members = [];
    for (const [key, color] of [["m1", [33, 77, 121]], ["m2", [121, 77, 33]], ["m3", [77, 121, 33]], ["m4", [120, 120, 40]]]) members.push(await create(key, color));
    const stack = await ctx.api(server.origin, "POST", "/api/asset-stacks", { projectId: "default", assetIds: members });
    const stackId = stack?.stack?.id;
    if (!stackId) throw new Error(`seed stack failed: ${JSON.stringify(stack)}`);
    const plainId = await create("plain", [200, 60, 90]);
    const truth = await ctx.api(server.origin, "GET", `/api/asset-stacks/${stackId}/assets?project=default&limit=250`);
    const memberPaths = (truth.assets || []).map((asset) => asset.image_path);
    if (memberPaths.length !== members.length || memberPaths.some((path) => !path)) throw new Error(`seed stack members: ${JSON.stringify(truth)}`);
    const result = await ctx.runInPage(server, pageSource({ stackId, plainId }), { windowSize: [1440, 940] });
    if (result?.ok !== true) throw new Error(`stack-drag-prefetch: ${JSON.stringify(result)}`);
    if (JSON.stringify(result.draggedPaths) !== JSON.stringify(memberPaths)) {
      throw new Error(`drag-out paths ${JSON.stringify(result.draggedPaths)} != ${JSON.stringify(memberPaths)}`);
    }
    return { ...result, draggedPaths: result.draggedPaths.length };
  } finally {
    await server.stop();
  }
}

function pageSource(config) {
  return `(async () => {
    const config = ${JSON.stringify(config)};
${PAGE_WAIT_SOURCE}
    const cards = () => Array.from(document.querySelectorAll('.asset-card[data-asset-id]:not(.asset-card-virtual-placeholder)'));
    const stackCard = () => cards().find((card) => card.querySelector('.stack-mark'));
    const plainCard = () => document.querySelector('.asset-card[data-asset-id="' + config.plainId + '"]');
    const selected = () => cards().filter((card) => card.classList.contains('asset-selected'));
    const click = (card) => card.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 }));
    const centerOf = (el) => { const box = el.getBoundingClientRect(); return { x: box.left + box.width / 2, y: box.top + box.height / 2 }; };
    const POINTER = 41;
    const pointer = (target, type, x, y, extra = {}) => target.dispatchEvent(new PointerEvent(type, {
      bubbles: true, cancelable: true, pointerId: POINTER, pointerType: 'mouse', button: 0, buttons: type === 'pointerup' ? 0 : 1, clientX: x, clientY: y, ...extra,
    }));
    // The reads of a stack's member list, as the page sends them.
    const memberReads = [];
    const rawFetch = window.fetch.bind(window);
    window.fetch = (input, init) => {
      const url = new URL(typeof input === 'string' ? input : input.url, location.href);
      if ((!init?.method || init.method === 'GET') && /^\\/api\\/asset-stacks\\/[^/]+\\/assets$/.test(url.pathname)) memberReads.push(url);
      return rawFetch(input, init);
    };
    window.__draggedPaths = null;
    window.electronAPI = { startNativeDrag: async (paths) => { window.__draggedPaths = paths; return { ok: true }; } };
    const checks = {};

    await waitFor(() => stackCard() && plainCard(), 'the stack card and the plain card');
    await sleep(400); /* e2e-sleep: let the first screen's own requests finish */
    memberReads.length = 0;

    // 1) Select the stack card, then press it without moving (a double-click
    // is two of these): no member read.
    click(stackCard());
    await waitFor(() => selected().length === 1 && selected()[0] === stackCard(), 'the stack card is selected');
    const here = centerOf(stackCard());
    for (let round = 0; round < 2; round += 1) {
      pointer(stackCard(), 'pointerdown', here.x, here.y);
      await sleep(40);
      pointer(window, 'pointerup', here.x, here.y);
      await sleep(40);
    }
    // 2) A press that moves less than the drag threshold (8 px) is no drag.
    pointer(stackCard(), 'pointerdown', here.x, here.y);
    await sleep(40);
    pointer(window, 'pointermove', here.x + 3, here.y + 3);
    await sleep(40);
    pointer(window, 'pointerup', here.x + 3, here.y + 3);
    await sleep(500); /* e2e-sleep: a read that was going to start has started by now */
    checks.pressesSentNoMemberRead = memberReads.length === 0;

    // 3) A plain card drags without any member read.
    click(plainCard());
    await waitFor(() => selected().length === 1 && selected()[0] === plainCard(), 'the plain card is selected');
    const plain = centerOf(plainCard());
    pointer(plainCard(), 'pointerdown', plain.x, plain.y);
    await sleep(40);
    pointer(window, 'pointermove', plain.x + 24, plain.y + 24);
    await sleep(40);
    pointer(window, 'pointerup', plain.x + 24, plain.y + 24);
    // The browser follows a drag's pointerup with a click, which the app
    // swallows; send it so the next real click is not the one swallowed.
    click(plainCard());
    await sleep(500); /* e2e-sleep: a plain card's file is already known, nothing may be read */
    checks.plainDragSentNoMemberRead = memberReads.length === 0;

    // 4) A drag of the stack card past the threshold reads the members, once,
    // as slim rows; leaving the window hands every path to the system drag.
    click(stackCard());
    await waitFor(() => selected().length === 1 && selected()[0] === stackCard(), 'the stack card is selected again');
    const from = centerOf(stackCard());
    // Whatever the plain card's drag handed over is not this drag's answer.
    window.__draggedPaths = null;
    pointer(stackCard(), 'pointerdown', from.x, from.y);
    await sleep(40);
    checks.nothingBeforeTheMove = memberReads.length === 0;
    pointer(window, 'pointermove', from.x + 24, from.y + 24, { screenX: window.screenX + from.x + 24, screenY: window.screenY + from.y + 24 });
    await waitFor(() => memberReads.length >= 1, 'the member read starts with the drag');
    pointer(window, 'pointermove', window.innerWidth + 200, from.y, { screenX: window.screenX + window.outerWidth + 200, screenY: window.screenY + from.y });
    const draggedPaths = await waitFor(() => window.__draggedPaths, 'the system drag gets the member paths');
    pointer(window, 'pointerup', window.innerWidth + 200, from.y);
    delete window.electronAPI;
    checks.dragReadMembersOnce = memberReads.length === 1;
    checks.dragReadSlimRows = memberReads.every((url) => url.searchParams.get('fields') === 'selection' && url.searchParams.get('includeTotal') === '0');

    const failed = Object.entries(checks).filter(([, ok]) => ok !== true).map(([key]) => key);
    return { ok: failed.length === 0, failed, checks, draggedPaths };
  })()`;
}
