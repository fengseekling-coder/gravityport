// GravityPort React UI flow: the inspector sends tag changes, not tag lists.
// Adding or removing a tag in the details panel must not wipe a tag another
// writer (a second window, an AI assistant over MCP) added after this window
// last read the asset.
//
// Runs in the real desktop shell and drives the panel with trusted mouse
// clicks and typing. A page-side wrapper around fetch records the requests the
// panel sends and, while "hold" is on, parks the panel's own refreshes, so the
// tag list the panel is holding really is the stale one when the other writer
// has already changed the asset.
//
//   1. The asset carries system tags (hidden in the panel) and one visible tag.
//   2. Another writer adds 助手加的 through the HTTP API; the panel does not
//      know yet. The panel adds 界面加的 through 添加标签. The library holds both
//      new tags plus the old ones, the panel row shows both after the answer,
//      and the request body is {"addTags":[...]} with no "tags" list.
//   3. Another writer adds 第三方; the panel removes the original tag with its
//      ×. The library keeps everything but that tag, and the body is
//      {"removeTags":[...]}.
import { clickCenter, waitFor as waitForCdp } from "./_cdp.mjs";
import { runDesktopShell } from "./_animated-desktop.mjs";

export const name = "inspector-tag-merge";
export const description = "real desktop mouse+typing: a tag another writer added behind the open panel survives the panel's add and its x remove -> only addTags/removeTags go over the wire, system tags stay, the row shows the merged list";

const SYSTEM_TAGS = ["auto-archived", "web-capture"];
const ORIGINAL_TAG = "原有标签";
const ASSISTANT_TAG = "助手加的";
const WINDOW_TAG = "界面加的";
const THIRD_TAG = "第三方";
const ASSET_FILE = "标签合并图.png";

// Installed once into the page. `hold` parks every read the page makes under
// /api/ (GETs, and the read-only POST /api/gallery-rows that live sync uses to
// refetch changed cards) until released; PATCHes to the asset detail route are
// recorded with their raw body. No backticks or dollar-brace
// sequences in here: the text is a template literal.
const GATE_SOURCE = `(() => {
  if (window.__tagGate) return true;
  const gate = { hold: false, parked: [], pending: [], patches: [] };
  window.__tagGate = gate;
  const realFetch = window.fetch.bind(window);
  window.fetch = (input, init) => {
    const url = typeof input === 'string' ? input : (input && input.url) || String(input);
    const method = String((init && init.method) || (input && input.method) || 'GET').toUpperCase();
    const path = url.split('?')[0];
    if (method === 'PATCH' && path.split('/').length === 5 && path.startsWith('/api/assets/')) {
      gate.patches.push({ url: path, body: String((init && init.body) || '') });
    }
    const refresh = (method === 'GET' && path !== '/api/health') || (method === 'POST' && path === '/api/gallery-rows');
    if (gate.hold && refresh && path.startsWith('/api/')) {
      gate.parked.push(method + ' ' + path);
      return new Promise((resolve, reject) => {
        gate.pending.push(() => realFetch(input, init).then(resolve, reject));
      });
    }
    return realFetch(input, init);
  };
  gate.release = () => {
    gate.hold = false;
    gate.pending.splice(0).forEach((send) => send());
  };
  return true;
})()`;

export async function run(ctx) {
  if (process.platform !== "darwin" && process.platform !== "win32") {
    throw new Error(`inspector-tag-merge drives the real desktop shell (darwin/win32), not ${process.platform}`);
  }
  await ctx.prepare();
  const server = await ctx.startServer();
  let assetId = "";
  try {
    const created = await ctx.api(server.origin, "POST", "/api/assets/create", {
      projectId: "default",
      imagePath: await ctx.makePng(ASSET_FILE, [98, 141, 88]),
      prompt: "inspector tag merge flow",
      tags: [...SYSTEM_TAGS, ORIGINAL_TAG],
    });
    assetId = created.asset.id;
  } finally {
    // The desktop shell opens the same library directory: one writer at a time.
    await server.stop();
  }

  const modifierMask = process.platform === "darwin" ? 4 : 2;
  return runDesktopShell(ctx, async ({ origin, evaluate, waitForValue, cdp }) => {
    const storedTags = async () => {
      const payload = await ctx.api(origin, "GET", `/api/assets/default/${encodeURIComponent(assetId)}`);
      return Array.isArray(payload?.asset?.tags) ? payload.asset.tags : null;
    };
    const sorted = (tags) => JSON.stringify([...(tags || [])].sort());
    const expectTags = async (expected, label) => {
      const tags = await storedTags();
      if (sorted(tags) !== sorted(expected)) {
        throw new Error(`${label}: the library holds ${JSON.stringify(tags)}, expected ${JSON.stringify(expected)}`);
      }
    };
    // The visible chips of the panel's tag row, in order (vendor chip included).
    const rowTags = () => evaluate(`Array.from(document.querySelectorAll('.details .tags > .tag-chip'))
      .map((chip) => (chip.querySelector(':scope > span') || chip).textContent.trim())`);
    const waitForRow = (predicateSource, label) => waitForCdp(cdp, `(() => {
      const row = Array.from(document.querySelectorAll('.details .tags > .tag-chip'))
        .map((chip) => (chip.querySelector(':scope > span') || chip).textContent.trim());
      return (${predicateSource})(row);
    })()`, label);
    const patches = () => evaluate(`window.__tagGate.patches.map((item) => ({ url: item.url, body: item.body }))`);

    await waitForValue(`Boolean(document.querySelector('.asset-card[data-asset-id="${assetId}"]'))`, "the seeded card");
    await expectTags([...SYSTEM_TAGS, ORIGINAL_TAG], "seed");
    await evaluate(GATE_SOURCE);

    // Select the asset with a real click and let the panel read it.
    await clickCenter(cdp, `document.querySelector('.asset-card[data-asset-id="${assetId}"]')`, { label: "the seeded card" });
    await waitForRow(`(row) => row.includes(${JSON.stringify(ORIGINAL_TAG)})`, "the panel showing the original tag");
    const initialRow = await rowTags();
    for (const hidden of SYSTEM_TAGS) {
      if (initialRow.includes(hidden)) throw new Error(`system tag ${hidden} is visible in the panel: ${JSON.stringify(initialRow)}`);
    }

    // ── 1) another writer adds a tag the panel has not seen ──
    // From here the panel cannot refresh itself: its GETs are parked.
    await evaluate(`window.__tagGate.hold = true`);
    await ctx.api(origin, "PATCH", `/api/assets/default/${encodeURIComponent(assetId)}`, { addTags: [ASSISTANT_TAG] });
    await expectTags([...SYSTEM_TAGS, ORIGINAL_TAG, ASSISTANT_TAG], "after the assistant's tag");
    await waitForValue(`window.__tagGate.parked.length > 0`, "the panel trying to refresh (it is parked, so its tag list stays stale)");
    const staleRow = await rowTags();
    if (staleRow.includes(ASSISTANT_TAG)) {
      throw new Error(`the panel already shows ${ASSISTANT_TAG}; the test cannot prove a stale list: ${JSON.stringify(staleRow)}`);
    }

    // ── 2) the panel adds its own tag through 添加标签 ──
    await clickCenter(cdp, `document.querySelector('.details .tags > button.add-tag')`, { label: "添加标签" });
    await waitForCdp(cdp, `document.activeElement === document.querySelector('.details .tags input[aria-label="标签名称"]')`, "the tag name field holding focus");
    await cdp.send("Input.insertText", { text: WINDOW_TAG });
    await waitForCdp(cdp, `document.querySelector('.details .tags input[aria-label="标签名称"]').value === ${JSON.stringify(WINDOW_TAG)}`, "the typed tag name");
    await clickCenter(cdp, `document.querySelector('.details .tags button[aria-label="保存标签"]')`, { label: "保存标签" });
    // The save answered (the row shows the new tag) -> the library first, then what the answer put on screen.
    await waitForRow(`(row) => row.includes(${JSON.stringify(WINDOW_TAG)})`, "the panel row showing the tag it just added");
    await expectTags([...SYSTEM_TAGS, ORIGINAL_TAG, ASSISTANT_TAG, WINDOW_TAG], "after the panel added its tag");
    await waitForRow(`(row) => row.includes(${JSON.stringify(ASSISTANT_TAG)}) && row.includes(${JSON.stringify(ORIGINAL_TAG)})`,
      "the panel row showing the merged list from the save answer (its own refreshes are still parked)");
    const mergedRow = await rowTags();
    for (const hidden of SYSTEM_TAGS) {
      if (mergedRow.includes(hidden)) throw new Error(`system tag ${hidden} became visible after the add: ${JSON.stringify(mergedRow)}`);
    }

    // ── 3) another writer adds again, the panel removes the original tag with × ──
    await ctx.api(origin, "PATCH", `/api/assets/default/${encodeURIComponent(assetId)}`, { addTags: [THIRD_TAG] });
    await expectTags([...SYSTEM_TAGS, ORIGINAL_TAG, ASSISTANT_TAG, WINDOW_TAG, THIRD_TAG], "after the third writer's tag");
    const removeSelector = `document.querySelector('.details .tags > .tag-chip button[aria-label="移除标签 ${ORIGINAL_TAG}"]')`;
    await clickCenter(cdp, removeSelector, { label: `× on ${ORIGINAL_TAG}` });
    await waitForRow(`(row) => !row.includes(${JSON.stringify(ORIGINAL_TAG)})`, "the panel row dropping the removed tag");
    await expectTags([...SYSTEM_TAGS, ASSISTANT_TAG, WINDOW_TAG, THIRD_TAG], "after the panel removed the original tag");
    await waitForRow(`(row) => row.includes(${JSON.stringify(THIRD_TAG)})`, "the panel row showing the third writer's tag from the remove answer");

    // ── 4) what the panel put on the wire ──
    const sent = await patches();
    const assetPath = `/api/assets/default/${encodeURIComponent(assetId)}`;
    const bodies = sent.filter((item) => item.url === assetPath).map((item) => item.body);
    if (bodies.length !== 2) throw new Error(`the panel sent ${bodies.length} asset PATCH request(s), expected 2: ${JSON.stringify(sent)}`);
    const expectedBodies = [
      JSON.stringify({ addTags: [WINDOW_TAG] }),
      JSON.stringify({ removeTags: [ORIGINAL_TAG] }),
    ];
    for (const [index, body] of bodies.entries()) {
      const parsed = JSON.parse(body);
      for (const forbidden of ["tags", "baseTags"]) {
        if (Object.hasOwn(parsed, forbidden)) throw new Error(`request ${index + 1} carries a "${forbidden}" list: ${body}`);
      }
      if (body !== expectedBodies[index]) throw new Error(`request ${index + 1} body is ${body}, expected ${expectedBodies[index]}`);
    }

    // Let the parked refreshes go: the panel must settle on the same list.
    await evaluate(`window.__tagGate.release()`);
    await waitForRow(`(row) => row.includes(${JSON.stringify(THIRD_TAG)}) && row.includes(${JSON.stringify(WINDOW_TAG)}) && row.includes(${JSON.stringify(ASSISTANT_TAG)}) && !row.includes(${JSON.stringify(ORIGINAL_TAG)})`,
      "the panel row after its own refreshes were released");
    return { requests: bodies, finalRow: await rowTags(), finalTags: await storedTags() };
  });
}
