// Gallery card rows carry only a prompt prefix (`fields=card`, MosaAsset.complete
// false). Every place that hands the text to the user must still get the whole
// one: the card menu's 复制提示词 before the card was ever inspected, the
// inspector's text and copy buttons, the prompt editor's draft (a save must not
// write the prefix back), and search, which matches words past the prefix. A
// recording desktop bridge stands in for the preload so the copies are read
// back without touching the system clipboard (same stand-in as context-menus).
import { PAGE_WAIT_SOURCE } from "./_shared.mjs";

export const name = "card-rows-full-text";
export const description = "long prompt + instruction seeded via API -> gallery asks for fields=card and gets a 300-char prefix -> card-menu copy, inspector text, inspector copies and the prompt editor all use the full text -> saving keeps the full prompt -> a search word past the prefix still finds the card, the list swap keeps the inspector's full text without a read, and the menu copies the full prompt -> with the detail request held, an edit or copy started on a card row waits and then uses the full text -> a read answering a newer version (another prompt) than the card still lets a waiting edit go on, with that version's prompt -> failed reads are retried twice, and a read that keeps failing is said in the inspector -> a copy still loading its text gives way to a later copy -> a server repair that keeps the update time (library-repaired) reloads without the texts read before it and reads the inspected asset again";

const CARD_TEXT_LIMIT = 300;
const TAIL_WORD = "zebratailword";

export async function run(ctx) {
  await ctx.prepare();
  const server = await ctx.startServer();
  try {
    const filler = Array.from({ length: 60 }, (_, index) => `filler segment ${index} keeps the prompt long`).join(". ");
    const fullPrompt = `Card rows flow long prompt. ${filler}. Final sentence with ${TAIL_WORD}.`;
    const fullInstruction = `Card rows instruction start. ${filler}. Instruction end marker.`;
    if (fullPrompt.length < CARD_TEXT_LIMIT * 3 || fullPrompt.indexOf(TAIL_WORD) < CARD_TEXT_LIMIT) {
      throw new Error("card-rows-full-text seed: the prompt must be long and end past the card prefix");
    }

    const longAsset = await ctx.api(server.origin, "POST", "/api/assets/create", {
      projectId: "default",
      imagePath: await ctx.makePng("card-rows-long.png", [92, 140, 188]),
      prompt: fullPrompt,
      sourceType: "web-chatgpt",
      source: { user_message: fullInstruction },
    });
    const shortAsset = await ctx.api(server.origin, "POST", "/api/assets/create", {
      projectId: "default",
      imagePath: await ctx.makePng("card-rows-short.png", [188, 140, 92]),
      prompt: "card rows short prompt bravo",
    });
    // Created from the page in step 6, so it lands as a card row the window
    // never inspected (a seeded newest card is focused, and loaded whole, at
    // launch).
    const heldPrompt = `Held detail prompt. ${filler}. Held prompt end.`;
    const heldImagePath = await ctx.makePng("card-rows-held.png", [140, 188, 92]);
    // Created from the page in step 8, whose reads of them fail.
    const flakyPrompt = `Flaky read prompt. ${filler}. Flaky prompt end.`;
    const flakyImagePath = await ctx.makePng("card-rows-flaky.png", [188, 92, 140]);
    const brokenPrompt = `Broken read prompt. ${filler}. Broken prompt end.`;
    const brokenImagePath = await ctx.makePng("card-rows-broken.png", [92, 188, 140]);
    // Step 7 rewrites the held asset's prompt; step 9 copies from a card
    // created then, whose read is held.
    const heldPromptV2 = `Second version of the held prompt. ${filler}. Second version end.`;
    const latePrompt = `Late copy prompt. ${filler}. Late prompt end.`;
    const lateImagePath = await ctx.makePng("card-rows-late.png", [140, 92, 188]);
    const stored = (await ctx.api(server.origin, "GET", `/api/assets/default/${encodeURIComponent(longAsset.asset.id)}`))?.asset;
    if (stored?.prompt !== fullPrompt) throw new Error(`card-rows-full-text seed: stored prompt differs (${String(stored?.prompt || "").length} chars)`);
    if (stored?.source?.user_message !== fullInstruction) throw new Error(`card-rows-full-text seed: stored instruction ${JSON.stringify(String(stored?.source?.user_message || "").slice(0, 80))}`);
    // A finished derivative job moves the asset's updated_at, so the next
    // card row is a new version and the texts read for the old one no longer
    // apply. On a slow runner that landed in the middle of step 4 (held read,
    // inspector on the prefix). Every step starts once the seeded assets are
    // final.
    for (const asset of [longAsset.asset, shortAsset.asset]) await waitForThumbnailReady(ctx, server, asset.id);

    const config = {
      longId: longAsset.asset.id,
      shortId: shortAsset.asset.id,
      heldImagePath,
      heldPrompt,
      flakyPrompt,
      flakyImagePath,
      brokenPrompt,
      brokenImagePath,
      heldPromptV2,
      latePrompt,
      lateImagePath,
      fullPrompt,
      fullInstruction,
      editedPrompt: `${fullPrompt} editedmarker`,
      limit: CARD_TEXT_LIMIT,
      tailWord: TAIL_WORD,
    };
    const result = await ctx.runInPage(server, pageSource(config));
    if (result?.ok !== true) throw new Error(`card-rows-full-text: ${JSON.stringify(result)}`);
    const saved = (await ctx.api(server.origin, "GET", `/api/assets/default/${encodeURIComponent(config.longId)}`))?.asset;
    if (saved?.prompt !== config.editedPrompt) {
      throw new Error(`card-rows-full-text: the saved prompt is ${String(saved?.prompt || "").length} chars, expected ${config.editedPrompt.length}`);
    }
    return result;
  } finally {
    await server.stop();
  }
}

function pageSource(config) {
  return `(async () => {
    const config = ${JSON.stringify(config)};
${PAGE_WAIT_SOURCE}
    const cards = () => Array.from(document.querySelectorAll('.asset-card:not(.asset-card-virtual-placeholder)'));
    const cardFor = (id) => document.querySelector('.asset-card[data-asset-id="' + id + '"]');
    const promptText = () => document.getElementById('asset-prompt')?.textContent || '';
    const instructionText = () => document.getElementById('asset-instruction')?.textContent || '';
    const toastText = () => document.querySelector('.toast')?.textContent || '';
    const describe = (text) => JSON.stringify({ length: text.length, tail: text.slice(-40) });
    const statusText = () => document.querySelector('.details .prompt-provenance[role="status"]')?.textContent || '';
    const readsOf = (path, input, init) => {
      const url = typeof input === 'string' ? input : input.url;
      return new URL(url, location.href).pathname === path && (!init?.method || init.method === 'GET');
    };
    const failedRead = () => new Response('{"error":"e2e failed read"}', { status: 503, headers: { 'content-type': 'application/json' } });
    async function api(path, method, body) {
      const token = sessionStorage.getItem('mosa-client-token') || '';
      const response = await fetch(path, {
        method: method || 'GET',
        headers: { 'x-mosa-client-token': token, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      if (!response.ok) throw new Error((method || 'GET') + ' ' + path + ' -> ' + response.status);
      return response.json();
    }
    // Same reason as on the seeded assets: an asset created here is final
    // (its derivative job done, updated_at settled) before its step holds or
    // fails reads of it. Called before the step wraps fetch.
    async function createFinal(prompt, imagePath) {
      const asset = (await api('/api/assets/create', 'POST', { projectId: 'default', imagePath, prompt })).asset;
      await waitFor(async () => {
        try { return (await api('/api/assets/default/' + encodeURIComponent(asset.id)))?.asset?.thumbnail_ready === true; }
        catch { return false; }
      }, 'thumbnail of ' + asset.id, 30000);
      return asset;
    }
    function menuButton(label) {
      const menu = document.querySelector('.context-menu');
      if (!menu) return null;
      return Array.from(menu.querySelectorAll('button'))
        .find((button) => Array.from(button.querySelectorAll(':scope > span')).some((span) => span.textContent.trim() === label)) || null;
    }
    async function copyFromCardMenu(id) {
      const card = await waitFor(() => cardFor(id), 'card ' + id);
      card.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 640, clientY: 400 }));
      const item = await waitFor(() => menuButton('复制提示词'), 'menu item 复制提示词');
      item.click();
      await waitFor(() => !document.querySelector('.context-menu'), 'menu closes after 复制提示词');
    }
    function setSearch(value) {
      const field = document.querySelector('.search input');
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
      setter.call(field, value);
      field.dispatchEvent(new InputEvent('input', { bubbles: true }));
    }
    async function openInspector(id) {
      const card = await waitFor(() => cardFor(id), 'card ' + id);
      clickVisible(card, 'card ' + id);
      await waitFor(() => document.querySelector('.details') && document.getElementById('asset-prompt'), 'inspector opens');
    }

    await waitFor(() => document.querySelector('.app') && cards().length === 2, 'two seeded cards');

    // The gallery asks for card rows, and the server answers with a prefix.
    const pageRequests = performance.getEntriesByType('resource')
      .map((entry) => entry.name).filter((url) => url.includes('/api/assets?'));
    if (!pageRequests.length || !pageRequests.every((url) => url.includes('fields=card'))) {
      throw new Error('gallery page requests without fields=card: ' + JSON.stringify(pageRequests));
    }
    const cardPage = await api('/api/assets?project=default&limit=50&fields=card');
    const cardRow = (cardPage.assets || []).find((asset) => asset.id === config.longId);
    if (cardRow?.fields !== 'card' || cardRow.prompt !== config.fullPrompt.slice(0, config.limit)) {
      throw new Error('card row prompt ' + describe(String(cardRow?.prompt || '')) + ' fields=' + cardRow?.fields);
    }
    const fullPage = await api('/api/assets?project=default&limit=50');
    const fullRow = (fullPage.assets || []).find((asset) => asset.id === config.longId);
    if (fullRow?.prompt !== config.fullPrompt || fullRow.fields !== undefined) throw new Error('full row prompt ' + describe(String(fullRow?.prompt || '')));

    const sent = [];
    window.electronAPI = {
      writeClipboardText: async (text) => { sent.push(text); return { ok: true }; },
    };
    try {
      // 1) The card menu, before the card was ever inspected (only its card row is loaded).
      await copyFromCardMenu(config.longId);
      await waitFor(() => sent.length === 1, 'card-menu copy reaches the bridge');
      if (sent[0] !== config.fullPrompt) throw new Error('card-menu copy got ' + describe(sent[0]));
      await waitFor(() => toastText().includes('已复制提示词'), 'card-menu copy toast');

      // 2) The inspector shows and copies the whole prompt and instruction.
      await openInspector(config.longId);
      await waitFor(() => promptText() === config.fullPrompt, 'inspector shows the full prompt');
      await waitFor(() => instructionText() === config.fullInstruction, 'inspector shows the full instruction');
      clickVisible(document.querySelector('.details button[aria-label="复制提示词"]'), 'inspector copy prompt');
      await waitFor(() => sent.length === 2, 'inspector prompt copy reaches the bridge');
      if (sent[1] !== config.fullPrompt) throw new Error('inspector prompt copy got ' + describe(sent[1]));
      clickVisible(document.querySelector('.details button[aria-label="复制用户指令"]'), 'inspector copy instruction');
      await waitFor(() => sent.length === 3, 'inspector instruction copy reaches the bridge');
      if (sent[2] !== config.fullInstruction) throw new Error('inspector instruction copy got ' + describe(sent[2]));

      // 3) The editor's draft is the full prompt, and saving keeps all of it.
      clickVisible(document.getElementById('asset-prompt'), 'prompt text (edit entry)');
      const editor = await waitFor(() => document.querySelector('.details textarea[aria-label="编辑提示词"]'), 'prompt editor opens');
      if (editor.value !== config.fullPrompt) throw new Error('editor draft ' + describe(editor.value));
      const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set;
      setter.call(editor, config.editedPrompt);
      editor.dispatchEvent(new Event('input', { bubbles: true }));
      editor.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', metaKey: true, bubbles: true, cancelable: true }));
      await waitFor(() => !document.querySelector('.details textarea[aria-label="编辑提示词"]'), 'prompt editor closes on save');
      await waitFor(async () => (await api('/api/assets/default/' + encodeURIComponent(config.longId)))?.asset?.prompt === config.editedPrompt, 'server keeps the full edited prompt');
      await waitFor(() => promptText() === config.editedPrompt, 'inspector shows the full edited prompt');

      // 4) A word past the card prefix still finds the card; its menu copies
      // the whole prompt. The search swaps the whole list for card rows; the
      // inspected asset is unchanged, so the inspector keeps its whole prompt
      // without reading it again (reads of it are held here: a drop to the
      // prefix would stay on screen).
      const longPath = '/api/assets/default/' + encodeURIComponent(config.longId);
      let releaseLong;
      const longGate = new Promise((resolve) => { releaseLong = resolve; });
      const fetchBeforeSearch = window.fetch;
      window.fetch = async (input, init) => {
        if (readsOf(longPath, input, init)) await longGate;
        return fetchBeforeSearch(input, init);
      };
      try {
        setSearch(config.tailWord);
        await waitFor(() => cards().length === 1 && cardFor(config.longId), 'search by a word past the prefix');
        if (promptText() !== config.editedPrompt) throw new Error('the search list swap dropped the inspector to ' + describe(promptText()));
      } finally {
        releaseLong();
        window.fetch = fetchBeforeSearch;
      }
      await copyFromCardMenu(config.longId);
      await waitFor(() => sent.length === 4, 'search-result copy reaches the bridge');
      if (sent[3] !== config.editedPrompt) throw new Error('search-result copy got ' + describe(sent[3]));
      setSearch('');
      await waitFor(() => cards().length === 2, 'clearing the search brings both cards back');

      // 5) After the list reloads, the short asset's own text is untouched.
      await openInspector(config.shortId);
      await waitFor(() => promptText() === 'card rows short prompt bravo', 'short asset prompt');
      await openInspector(config.longId);
      await waitFor(() => promptText() === config.editedPrompt, 'long asset still shows the full prompt after the reload');

      // 6) The held asset's detail request waits until released: the
      // inspector shows the card's prefix, and an edit or a copy started
      // meanwhile waits for the whole prompt instead of using the prefix.
      const heldId = (await createFinal(config.heldPrompt, config.heldImagePath)).id;
      let release;
      const gate = new Promise((resolve) => { release = resolve; });
      const heldPath = '/api/assets/default/' + encodeURIComponent(heldId);
      const originalFetch = window.fetch;
      window.fetch = async (input, init) => {
        const url = typeof input === 'string' ? input : input.url;
        if (new URL(url, location.href).pathname === heldPath) await gate;
        return originalFetch(input, init);
      };
      try {
        await waitFor(() => cardFor(heldId), 'the new card arrives by live sync');
        await openInspector(heldId);
        await waitFor(() => promptText() === config.heldPrompt.slice(0, config.limit), 'inspector shows the card prefix while the detail is held');
        clickVisible(document.getElementById('asset-prompt'), 'held prompt text (edit entry)');
        clickVisible(document.querySelector('.details button[aria-label="复制提示词"]'), 'held inspector copy prompt');
        await sleep(400); /* e2e-sleep: 确认扣住期间编辑器不打开、剪贴板不写入 */
        if (document.querySelector('.details textarea[aria-label="编辑提示词"]')) throw new Error('the editor opened on the card prefix');
        if (sent.length !== 4) throw new Error('a copy was written before the whole prompt arrived: ' + describe(String(sent[4] || '')));
        release();
        const heldEditor = await waitFor(() => document.querySelector('.details textarea[aria-label="编辑提示词"]'), 'editor opens once the whole prompt arrives');
        if (heldEditor.value !== config.heldPrompt) throw new Error('held editor draft ' + describe(heldEditor.value));
        await waitFor(() => sent.length === 5, 'held copy reaches the bridge');
        if (sent[4] !== config.heldPrompt) throw new Error('held copy got ' + describe(sent[4]));
        heldEditor.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
        await waitFor(() => !document.querySelector('.details textarea[aria-label="编辑提示词"]'), 'held editor closes on Escape');
      } finally {
        release();
        window.fetch = originalFetch;
      }

      // 7) The asset's prompt changes elsewhere and the read of its complete
      // row answers with a version newer than the card the live sync brought
      // (the reads here report one second later). The answer still completes
      // the card, and an edit started on the card goes on with that answer's
      // prompt — not the one loaded before the change. The first read after
      // the change (the live sync's refresh of the inspected card) answers
      // late with the row as it was before the change: that stale answer
      // completes nothing and starts nothing, so the inspector's own read of
      // the complete row is what has to complete the card.
      const staleBody = await api(heldPath);
      if (staleBody?.asset?.prompt !== config.heldPrompt) throw new Error('stale body ' + describe(String(staleBody?.asset?.prompt)));
      let releaseNewer;
      const newerGate = new Promise((resolve) => { releaseNewer = resolve; });
      let newerReads = 0;
      const fetchBeforeNewer = window.fetch;
      window.fetch = async (input, init) => {
        if (!readsOf(heldPath, input, init)) return fetchBeforeNewer(input, init);
        newerReads += 1;
        const stale = newerReads === 1;
        await newerGate;
        if (stale) return new Response(JSON.stringify(staleBody), { status: 200, headers: { 'content-type': 'application/json' } });
        const response = await fetchBeforeNewer(input, init);
        const body = await response.json();
        if (body?.asset?.updated_at) body.asset.updated_at = new Date(Date.parse(body.asset.updated_at) + 1000).toISOString();
        return new Response(JSON.stringify(body), { status: response.status, headers: { 'content-type': 'application/json' } });
      };
      try {
        await api(heldPath, 'PATCH', { prompt: config.heldPromptV2 });
        await waitFor(() => promptText() === config.heldPromptV2.slice(0, config.limit), 'the changed card arrives by live sync (its prefix shows while the read is held)');
        clickVisible(document.getElementById('asset-prompt'), 'changed card prompt text (edit entry)');
        if (document.querySelector('.details textarea[aria-label="编辑提示词"]')) throw new Error('the editor opened on the changed card prefix');
        releaseNewer();
        const newerEditor = await waitFor(() => document.querySelector('.details textarea[aria-label="编辑提示词"]'), 'the edit goes on with the newer answer');
        if (newerEditor.value !== config.heldPromptV2) throw new Error('newer-answer editor draft ' + describe(newerEditor.value));
        newerEditor.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
        await waitFor(() => promptText() === config.heldPromptV2, 'the inspector shows the whole prompt of the newer answer');
      } finally {
        releaseNewer();
        window.fetch = fetchBeforeNewer;
      }

      // 8) Reads of the complete row that fail are tried again (twice) without
      // the user doing anything; when every try fails the inspector says it
      // shows only the opening. Each card is also read once by the selection
      // itself, which fails here too.
      const flaky = await createFinal(config.flakyPrompt, config.flakyImagePath);
      const broken = await createFinal(config.brokenPrompt, config.brokenImagePath);
      const flakyPath = '/api/assets/default/' + encodeURIComponent(flaky.id);
      const brokenPath = '/api/assets/default/' + encodeURIComponent(broken.id);
      let flakyFailuresLeft = 3;
      let brokenReads = 0;
      const fetchBeforeFailures = window.fetch;
      window.fetch = async (input, init) => {
        if (readsOf(flakyPath, input, init) && flakyFailuresLeft > 0) { flakyFailuresLeft -= 1; return failedRead(); }
        if (readsOf(brokenPath, input, init)) { brokenReads += 1; return failedRead(); }
        return fetchBeforeFailures(input, init);
      };
      try {
        await waitFor(() => cardFor(flaky.id) && cardFor(broken.id), 'the two new cards arrive by live sync');
        await openInspector(flaky.id);
        await waitFor(() => promptText() === config.flakyPrompt, 'the selection read, the first read and the first retry fail; the second retry shows the whole prompt');
        if (flakyFailuresLeft !== 0) throw new Error('the failing reads were not all made: ' + flakyFailuresLeft + ' left');
        if (statusText()) throw new Error('a read that succeeded on retry still shows ' + JSON.stringify(statusText()));
        await openInspector(broken.id);
        await waitFor(() => statusText().includes('未能加载完整内容'), 'a read that keeps failing is said in the inspector');
        if (promptText() !== config.brokenPrompt.slice(0, config.limit)) throw new Error('broken asset prompt ' + describe(promptText()));
        if (brokenReads < 4) throw new Error('the failing read was given up after ' + brokenReads + ' reads (selection + 3 tries expected)');
        // A prompt edit started on that card tries the reads again and, when
        // they fail too, gives up with a notice instead of opening on the
        // opening.
        const readsBeforeEdit = brokenReads;
        clickVisible(document.getElementById('asset-prompt'), 'broken prompt text (edit entry)');
        await waitFor(() => toastText().includes('无法加载'), 'an edit whose reads keep failing gives up with a notice');
        if (document.querySelector('.details textarea[aria-label="编辑提示词"]')) throw new Error('the editor opened on the broken card prefix');
        if (brokenReads < readsBeforeEdit + 3) throw new Error('the edit gave up after ' + (brokenReads - readsBeforeEdit) + ' reads (3 tries expected)');
        // Started again, it goes on as soon as the inspected row is complete,
        // whichever request brought it: here the favorite toggle's answer,
        // while every read keeps failing.
        clickVisible(document.getElementById('asset-prompt'), 'broken prompt text (second edit entry)');
        clickVisible(document.querySelector('.details button[aria-label="收藏素材"]'), 'broken asset favorite');
        const brokenEditor = await waitFor(() => document.querySelector('.details textarea[aria-label="编辑提示词"]'), 'the edit goes on with the complete row the favorite toggle brought');
        if (brokenEditor.value !== config.brokenPrompt) throw new Error('broken editor draft ' + describe(brokenEditor.value));
        brokenEditor.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
        await waitFor(() => !document.querySelector('.details textarea[aria-label="编辑提示词"]'), 'broken editor closes on Escape');
        if (statusText()) throw new Error('a complete row still shows ' + JSON.stringify(statusText()));
      } finally {
        window.fetch = fetchBeforeFailures;
      }

      // 9) A copy still loading its card's text gives way to a copy made
      // after it: the later text is what stays on the clipboard.
      const late = await createFinal(config.latePrompt, config.lateImagePath);
      const latePath = '/api/assets/default/' + encodeURIComponent(late.id);
      let releaseLate;
      const lateGate = new Promise((resolve) => { releaseLate = resolve; });
      const lateAnswers = [];
      let lateHeld = 0;
      let lateSettled = 0;
      const fetchBeforeLate = window.fetch;
      window.fetch = async (input, init) => {
        if (!readsOf(latePath, input, init)) return fetchBeforeLate(input, init);
        lateHeld += 1;
        await lateGate;
        let response;
        // The selection's read is called off once the selection moves on.
        try { response = await fetchBeforeLate(input, init); } catch (error) { lateSettled += 1; throw error; }
        // Counted when the app has read the body, not when headers arrive.
        const answer = new Response(await response.text(), { status: response.status, headers: { 'content-type': 'application/json' } });
        const readText = answer.text.bind(answer);
        answer.text = async () => { const value = await readText(); lateAnswers.push(response.status); lateSettled += 1; return value; };
        return answer;
      };
      try {
        await waitFor(() => cardFor(late.id), 'the late card arrives by live sync');
        const before = sent.length;
        await copyFromCardMenu(late.id);
        await copyFromCardMenu(config.shortId);
        await waitFor(() => sent.length === before + 1, 'the later copy reaches the bridge');
        if (sent[before] !== 'card rows short prompt bravo') throw new Error('later copy got ' + describe(sent[before]));
        releaseLate();
        // Every held read (the selection's, called off, and the copy's own)
        // is over, and the copy's answer was read by the app.
        if (lateHeld < 2) throw new Error('the earlier copy did not read the late card (held reads ' + lateHeld + ')');
        await waitFor(() => lateSettled === lateHeld && lateAnswers.length >= 1, 'the app has read the held answer of the earlier copy');
        await sleep(400); /* e2e-sleep: 确认被取代的复制在读到全文后也不再写入剪贴板 */
        if (sent.length !== before + 1) throw new Error('the earlier copy overwrote the later one: ' + describe(String(sent.at(-1) || '')));
      } finally {
        releaseLate();
        window.fetch = fetchBeforeLate;
      }

      // 10) A server repair rewrites an asset's texts without moving its
      // update time (the gallery's order stays) and announces itself with a
      // library-repaired record: the live sync falls back to a full reload,
      // which must not keep the texts the window read before, and the
      // inspected asset is read again. The responses play the repair: the
      // pages and the asset's own reads answer with the repaired prompt and
      // the same updated_at, and the next push carries the announcement.
      await openInspector(config.longId);
      const beforeRepair = (await api(longPath)).asset;
      await waitFor(() => promptText() === beforeRepair.prompt, 'the inspector shows the whole prompt before the repair');
      const repairedPrompt = 'Repaired by the history repair. ' + beforeRepair.prompt;
      const repairAsset = (asset) => {
        if (!asset || asset.id !== config.longId) return;
        asset.prompt = asset.fields === 'card' ? repairedPrompt.slice(0, config.limit) : repairedPrompt;
      };
      const fetchBeforeRepair = window.fetch;
      const parseBeforeRepair = JSON.parse;
      let announce = true;
      let repairedPages = 0;
      window.fetch = async (input, init) => {
        const url = new URL(typeof input === 'string' ? input : input.url, location.href);
        const pageRead = url.pathname === '/api/assets' && (!init?.method || init.method === 'GET');
        if (!pageRead && !readsOf(longPath, input, init)) return fetchBeforeRepair(input, init);
        const response = await fetchBeforeRepair(input, init);
        const body = await response.json();
        if (pageRead) { for (const asset of body.assets || []) repairAsset(asset); if (!announce) repairedPages += 1; }
        else repairAsset(body.asset);
        return new Response(JSON.stringify(body), { status: response.status, headers: { 'content-type': 'application/json' } });
      };
      JSON.parse = function (text, reviver) {
        const value = parseBeforeRepair.call(this, text, reviver);
        if (announce && value && Array.isArray(value.changes) && value.changes.length
          && ('fromRevision' in value || 'sinceRevision' in value)) {
          announce = false;
          const last = value.changes[value.changes.length - 1];
          value.changes.push({ ...last, kind: 'library-repaired', entityType: 'library', entityId: '', assetIds: [], flags: undefined, detail: { reason: 'e2e-repair' } });
        }
        return value;
      };
      try {
        const fallbacks = () => Number(window.__mosaLibrarySync?.stats()?.['unknown-kind']) || 0;
        const fallbacksBefore = fallbacks();
        // Any change sets a push off; the announcement rides along with it.
        await api('/api/assets/default/' + encodeURIComponent(config.shortId) + '/favorite', 'POST');
        await waitFor(() => fallbacks() > fallbacksBefore, 'the repair announcement sends the live sync to a full reload');
        await waitFor(() => promptText() === repairedPrompt, 'the inspector shows the repaired prompt (same update time)');
        // Whichever came first, the selection's new read or the reload, the
        // reload's commit must not bring the old text back.
        await waitFor(() => repairedPages > 0, 'the full reload reads the repaired page');
        await sleep(500); /* e2e-sleep: 整页提交之后复核检视栏仍是修复后的文本 */
        if (promptText() !== repairedPrompt) throw new Error('after the reload the inspector shows ' + describe(promptText()));
        const copied = sent.length;
        clickVisible(document.querySelector('.details button[aria-label="复制提示词"]'), 'repaired inspector copy prompt');
        await waitFor(() => sent.length === copied + 1, 'the repaired copy reaches the bridge');
        if (sent.at(-1) !== repairedPrompt) throw new Error('repaired copy got ' + describe(String(sent.at(-1) || '')));
        await copyFromCardMenu(config.longId);
        await waitFor(() => sent.length === copied + 2, 'the repaired menu copy reaches the bridge');
        if (sent.at(-1) !== repairedPrompt) throw new Error('repaired menu copy got ' + describe(String(sent.at(-1) || '')));
      } finally {
        window.fetch = fetchBeforeRepair;
        JSON.parse = parseBeforeRepair;
      }
    } finally {
      delete window.electronAPI;
    }
    return { ok: true, copies: sent.length, promptLength: config.editedPrompt.length };
  })()`;
}

async function waitForThumbnailReady(ctx, server, id) {
  const deadline = Date.now() + 30000;
  while (Date.now() < deadline) {
    const detail = await ctx.api(server.origin, "GET", `/api/assets/default/${encodeURIComponent(id)}`);
    if (detail?.asset?.thumbnail_ready === true) return;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`card-rows-full-text seed: asset ${id} never got a thumbnail (derivative worker did not run)`);
}
