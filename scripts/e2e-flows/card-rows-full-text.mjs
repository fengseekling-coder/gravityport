// Gallery card rows carry only a prompt prefix (`fields=card`, MosaAsset.complete
// false). Every place that hands the text to the user must still get the whole
// one: the card menu's 复制提示词 before the card was ever inspected, the
// inspector's text and copy buttons, the prompt editor's draft (a save must not
// write the prefix back), and search, which matches words past the prefix. A
// recording desktop bridge stands in for the preload so the copies are read
// back without touching the system clipboard (same stand-in as context-menus).
import { PAGE_WAIT_SOURCE } from "./_shared.mjs";

export const name = "card-rows-full-text";
export const description = "long prompt + instruction seeded via API -> gallery asks for fields=card and gets a 300-char prefix -> card-menu copy, inspector text, inspector copies and the prompt editor all use the full text -> saving keeps the full prompt -> a search word past the prefix still finds the card and copies the full prompt -> with the detail request held, an edit or copy started on a card row waits and then uses the full text";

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
    const stored = (await ctx.api(server.origin, "GET", `/api/assets/default/${encodeURIComponent(longAsset.asset.id)}`))?.asset;
    if (stored?.prompt !== fullPrompt) throw new Error(`card-rows-full-text seed: stored prompt differs (${String(stored?.prompt || "").length} chars)`);
    if (stored?.source?.user_message !== fullInstruction) throw new Error(`card-rows-full-text seed: stored instruction ${JSON.stringify(String(stored?.source?.user_message || "").slice(0, 80))}`);

    const config = {
      longId: longAsset.asset.id,
      shortId: shortAsset.asset.id,
      heldImagePath,
      heldPrompt,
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

      // 4) A word past the card prefix still finds the card; its menu copies the whole prompt.
      setSearch(config.tailWord);
      await waitFor(() => cards().length === 1 && cardFor(config.longId), 'search by a word past the prefix');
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
      const created = await api('/api/assets/create', 'POST', { projectId: 'default', imagePath: config.heldImagePath, prompt: config.heldPrompt });
      const heldId = created.asset.id;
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
    } finally {
      delete window.electronAPI;
    }
    return { ok: true, copies: sent.length, promptLength: config.editedPrompt.length };
  })()`;
}
