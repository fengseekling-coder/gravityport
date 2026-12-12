// A card row of a newer version of the inspected asset (a finished thumbnail,
// a change from outside) must not take the inspector back to the opening of
// its long texts while the complete row of that version is read again. The
// gallery's card rows cut the long texts to a prefix (MosaAsset.complete);
// the complete row of the unchanged version is paired with its card row by
// updated_at, and a finished derivative job moves updated_at without touching
// a word. The texts the window already holds stay on screen, with the prompt
// still expanded, until the new read answers.
import { PAGE_WAIT_SOURCE } from "./_shared.mjs";

export const name = "inspector-text-refresh";
export const description = "long prompt + instruction, prompt expanded -> a change from outside moves updated_at and the read of the complete row is held: the inspector keeps the whole texts and the expanded prompt, a changed text still replaces them -> a new asset's thumbnail finishing while its complete row is read again does the same";

const CARD_TEXT_LIMIT = 300;

export async function run(ctx) {
  await ctx.prepare();
  const server = await ctx.startServer();
  try {
    const filler = Array.from({ length: 60 }, (_, index) => `filler segment ${index} keeps the text long`).join(". ");
    const prompt = `Refresh flow prompt. ${filler}. Final sentence of the prompt.`;
    const instruction = `Refresh flow instruction. ${filler}. Final sentence of the instruction.`;
    const changedPrompt = `Refresh flow prompt, rewritten at once. ${filler}. Rewritten final sentence.`;
    if (prompt.length < CARD_TEXT_LIMIT * 3 || instruction.length < CARD_TEXT_LIMIT * 3) {
      throw new Error("inspector-text-refresh seed: the texts must be long");
    }
    const steady = await ctx.api(server.origin, "POST", "/api/assets/create", {
      projectId: "default",
      imagePath: await ctx.makePng("text-refresh-steady.png", [92, 140, 188]),
      prompt,
      sourceType: "web-chatgpt",
      source: { user_message: instruction },
    });
    // A finished derivative job moves updated_at; the first part starts once
    // this one is final, so the only change it sees is the one it makes.
    await waitForThumbnailReady(ctx, server, steady.asset.id);
    const result = await ctx.runInPage(server, pageSource({
      steadyId: steady.asset.id,
      prompt,
      instruction,
      changedPrompt,
      tailChangedPrompt: `${changedPrompt} Edited past the prefix.`,
      // Large flat images. The derivative worker takes them one after the
      // other (two at a time) and runs the three tiers of one above 40
      // megapixels one by one, so the last image (the new asset, 126
      // megapixels) gets its thumbnail seconds after its card, long after the
      // page has read its complete row.
      bigImagePaths: await Promise.all([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map((index) => ctx.makePng(`text-refresh-big-${index}.png`, [188 - index * 12, 140, 92 + index * 12], index === 10 ? { width: 14000, height: 9000 } : { width: 6000, height: 4000 }))),
      limit: CARD_TEXT_LIMIT,
    }), { windowSize: [1440, 940] });
    if (result?.ok !== true) throw new Error(`inspector-text-refresh: ${JSON.stringify(result)}`);
    return result;
  } finally {
    await server.stop();
  }
}

function pageSource(config) {
  return `(async () => {
    const config = ${JSON.stringify(config)};
${PAGE_WAIT_SOURCE}
    const cardFor = (id) => document.querySelector('.asset-card[data-asset-id="' + id + '"]');
    const promptText = () => document.getElementById('asset-prompt')?.textContent || '';
    const instructionText = () => document.getElementById('asset-instruction')?.textContent || '';
    const promptToggle = () => document.querySelector('.details .reading-toggle[aria-controls="asset-prompt"]');
    const describe = (text) => JSON.stringify({ length: text.length, head: text.slice(0, 24), tail: text.slice(-24) });
    const readsOf = (path, input, init) => {
      const url = typeof input === 'string' ? input : input.url;
      return new URL(url, location.href).pathname === path && (!init?.method || init.method === 'GET');
    };
    const rawFetch = window.fetch.bind(window);
    async function api(path, method, body) {
      const token = sessionStorage.getItem('mosa.client-token') || sessionStorage.getItem('mosa-client-token') || '';
      const response = await rawFetch(path, {
        method: method || 'GET',
        headers: { 'x-mosa-client-token': token, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      if (!response.ok) throw new Error((method || 'GET') + ' ' + path + ' -> ' + response.status);
      return response.json();
    }
    async function openInspector(id) {
      const card = await waitFor(() => cardFor(id), 'card ' + id);
      clickVisible(card, 'card ' + id);
      await waitFor(() => document.querySelector('.details') && document.getElementById('asset-prompt'), 'inspector opens');
    }
    // What the inspector shows is checked after every change to it and every
    // 20 ms: the moment a prefix is on screen is the failure, however briefly.
    function watch(expected) {
      const problems = [];
      const kinds = {};
      const check = (via) => {
        const found = [];
        if (promptText() !== expected.prompt) { found.push('prompt ' + describe(promptText())); kinds.prompt = true; }
        if (instructionText() !== expected.instruction) { found.push('instruction ' + describe(instructionText())); kinds.instruction = true; }
        const toggle = promptToggle();
        if (!toggle || toggle.getAttribute('aria-expanded') !== 'true') { found.push('prompt toggle ' + (toggle ? 'aria-expanded=' + toggle.getAttribute('aria-expanded') : 'missing')); kinds.expansion = true; }
        if (found.length && problems.length < 3) problems.push(via + ': ' + found.join(', '));
      };
      const details = document.querySelector('.details');
      const observer = new MutationObserver(() => check('mutation'));
      observer.observe(details, { subtree: true, childList: true, characterData: true, attributes: true });
      const timer = setInterval(() => check('timer'), 20);
      return { problems, kinds, stop() { clearInterval(timer); observer.disconnect(); } };
    }
    async function expandPrompt() {
      const toggle = await waitFor(() => promptToggle(), 'the prompt toggle (the prompt is longer than five lines)');
      clickVisible(toggle, 'prompt toggle');
      await waitFor(() => promptToggle()?.getAttribute('aria-expanded') === 'true', 'the prompt expands');
    }
    const finishedReads = (path) => performance.getEntriesByType('resource')
      .filter((entry) => new URL(entry.name).pathname === path && entry.responseEnd > 0).length;
    // Holds the reads (GET) of one path until released.
    function holdReads(path) {
      let release;
      const gate = new Promise((resolve) => { release = resolve; });
      const before = window.fetch;
      const state = { asked: 0, baseline: 0 };
      const wrapper = async (input, init) => {
        if (readsOf(path, input, init)) { state.asked += 1; await gate; }
        return before(input, init);
      };
      window.fetch = wrapper;
      // Holds may nest and end in any order: a released one that is no longer
      // the outermost stays in the chain and passes everything through.
      state.release = () => { state.baseline = finishedReads(path); release(); if (window.fetch === wrapper) window.fetch = before; };
      return state;
    }
    // Waits for the answers of the reads that were held to be on screen: one
    // has finished since the release, and a few frames have passed.
    async function settled(path, state) {
      if (state.asked) await waitFor(() => finishedReads(path) > state.baseline, 'the released reads answer');
      let frames = 0;
      await new Promise((resolve) => { const tick = () => { frames += 1; if (frames >= 6) resolve(); else requestAnimationFrame(tick); }; requestAnimationFrame(tick); });
    }

    await waitFor(() => document.querySelector('.app') && cardFor(config.steadyId), 'the seeded card');

    // 1) A change from outside moves updated_at (a new tag: a favorite would
    // not) and brings the same card row a finished thumbnail does. The read of
    // the complete row it asks for is held.
    const steadyPath = '/api/assets/default/' + encodeURIComponent(config.steadyId);
    await openInspector(config.steadyId);
    await waitFor(() => promptText() === config.prompt && instructionText() === config.instruction, 'the whole texts in the inspector');
    await expandPrompt();
    const held = holdReads(steadyPath);
    const watching = watch(config);
    try {
      await api(steadyPath, 'PATCH', { addTags: ['refresh-flow'] });
      await waitFor(() => held.asked >= 1, 'the inspector reads the complete row of the newer version');
      let frames = 0;
      await waitFor(() => (frames += 1) >= 8, 'a stretch of frames with the read held');
    } finally {
      held.release();
    }
    await settled(steadyPath, held);
    watching.stop();
    if (watching.problems.length) throw new Error('the inspector left the whole texts while the read was held: ' + JSON.stringify({ kinds: watching.kinds, problems: watching.problems }));
    if (promptText() !== config.prompt || instructionText() !== config.instruction) throw new Error('after the read the inspector shows ' + describe(promptText()));

    // 2) What the card row shows differently is shown as it is, and what it
    // cannot vouch for (the text past its prefix) is corrected by the read.
    // A prompt rewritten from its first words replaces the text at once (the
    // read is held); one rewritten only past the prefix shows the old text
    // until the read answers, then the new one.
    const heldRewrite = holdReads(steadyPath);
    try {
      await api(steadyPath, 'PATCH', { prompt: config.changedPrompt });
      await waitFor(() => promptText() === config.changedPrompt.slice(0, config.limit), 'the rewritten prompt opens the inspector on its new beginning');
      await waitFor(() => heldRewrite.asked >= 1, 'the inspector reads the rewritten complete row');
    } finally {
      heldRewrite.release();
    }
    await waitFor(() => promptText() === config.changedPrompt, 'the whole rewritten prompt');
    const heldTail = holdReads(steadyPath);
    try {
      await api(steadyPath, 'PATCH', { prompt: config.tailChangedPrompt });
      await waitFor(() => heldTail.asked >= 1, 'the inspector reads the complete row after a change past the prefix');
    } finally {
      heldTail.release();
    }
    await waitFor(() => promptText() === config.tailChangedPrompt, 'the whole prompt changed past its prefix');
    if (promptToggle()?.getAttribute('aria-expanded') !== 'true') throw new Error('the prompt was collapsed by the rewrites');

    // 3) The thumbnail of a new asset finishes while its complete row is read
    // again (the report this flow comes from). The live feed is held from the
    // moment the new card is in, so the page has the whole texts on screen
    // before it hears of the finished derivatives; if the job had already
    // finished by then, the part only reports that.
    // The fillers are imported all at once so the worker's queue is as long as
    // it gets before the new asset (the last image) is added behind them.
    const fillerPaths = config.bigImagePaths.slice(0, -1);
    await Promise.all(fillerPaths.map((imagePath, index) => api('/api/assets/create', 'POST', { projectId: 'default', imagePath, prompt: 'queue filler ' + index })));
    const created = (await api('/api/assets/create', 'POST', { projectId: 'default', imagePath: config.bigImagePaths[config.bigImagePaths.length - 1], prompt: config.prompt, source: { user_message: config.instruction } })).asset;
    const createdPath = '/api/assets/default/' + encodeURIComponent(created.id);
    await waitFor(() => cardFor(created.id), 'the new card arrives by live sync');
    const feed = holdReads('/api/library-changes');
    let heldThumb = null;
    let watchingThumb = null;
    let raced = false;
    try {
      await openInspector(created.id);
      await waitFor(() => promptText() === config.prompt && instructionText() === config.instruction, 'the whole texts of the new asset');
      await expandPrompt();
      raced = (await api(createdPath)).asset.thumbnail_ready !== true;
      heldThumb = holdReads(createdPath);
      watchingThumb = watch(config);
      await waitFor(async () => (await api(createdPath)).asset.thumbnail_ready === true, 'the thumbnail of the new asset', 60000);
    } finally {
      feed.release();
    }
    try {
      if (raced) {
        await waitFor(() => heldThumb.asked >= 1, 'the inspector reads the complete row of the version with its thumbnail', 30000);
        let frames = 0;
        await waitFor(() => (frames += 1) >= 8, 'a stretch of frames with the read held');
      }
    } finally {
      heldThumb.release();
    }
    await settled(createdPath, heldThumb);
    watchingThumb.stop();
    if (watchingThumb.problems.length) throw new Error('the inspector left the whole texts while the thumbnail finished (raced=' + raced + ', reads=' + heldThumb.asked + '): ' + JSON.stringify({ kinds: watchingThumb.kinds, problems: watchingThumb.problems }));
    return { ok: true, derivativeRaced: raced, derivativeReads: heldThumb.asked, steadyReads: held.asked };
  })()`;
}

async function waitForThumbnailReady(ctx, server, id) {
  const deadline = Date.now() + 30000;
  while (Date.now() < deadline) {
    const detail = await ctx.api(server.origin, "GET", `/api/assets/default/${encodeURIComponent(id)}`);
    if (detail?.asset?.thumbnail_ready === true) return;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`inspector-text-refresh seed: asset ${id} never got a thumbnail (derivative worker did not run)`);
}
