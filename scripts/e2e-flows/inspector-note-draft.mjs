// GravityPort React UI flow: a note that did not reach the library stays a
// draft. The note editor saves when it loses focus, and selecting another
// image is one way of losing it, so a failed save used to leave nothing to
// retry. Now the text is kept per asset until exactly that text was written.
//
// Runs in the real desktop shell with trusted input: mouse clicks on cards and
// text, typing, ⌘/Ctrl+Enter and Esc. Clicking another card really moves focus
// out of the editor, which is what triggers the save. A page-side wrapper
// around fetch decides what happens to PATCH …/curation: pass it on, answer
// 503, or hold it until the flow releases it.
//
//   1. 503: edit three images in turn and click the next one each time. Each
//      failure names its image and offers 重试; going back to each shows the
//      editor open with the draft and 备注尚未保存。, without taking focus.
//   2. Retry from another image: the draft of the image that failed is
//      written, the selected image is not touched, the other drafts stay.
//   3. Typing after ⌘/Ctrl+Enter while the request is on its way keeps the
//      editor open with the longer text; the longer text is written after the
//      first answer, never alongside it (also when focus leaves before the
//      first answer arrives).
//   4. Two saves in flight for two images, one succeeds and one fails: each
//      draft follows its own image.
//   5. Esc gives the draft up for good.
//   6. Version canvas: a failed save says the draft was kept and the next edit
//      continues from it.
//   7. Version canvas, two saves in a row: the second is not sent next to the
//      first, goes out after the first answered, and the card never shows the
//      older text again; the library ends with the newer one.
//   8. Version canvas, Esc while a save is on its way: the save then fails, the
//      given-up draft does not come back (no "draft kept" message, the editor
//      reopens on the stored note).
//   9. Details panel and canvas saving the same image: one request at a time,
//      in order, and each surface ends up showing the last text.
//  10. A long paste stops at 4000 characters in both editors, says so, and the
//      text that is saved is exactly what the editor holds.
//  11. Canvas: a save A is on the library's side with its answer held, B is
//      submitted behind it, then C is typed (not submitted) and keeps the
//      focus: when A's answer arrives the queue sends B, never C, and the
//      library ends with B.
//  12. Canvas: A on its way, B submitted, the editor reopens on B and Esc is
//      pressed: B is still sent and the library ends with B, not A or empty.
//  13. Canvas to details: a save from the canvas is still on its way when the
//      details panel reopens on the draft; once the answer arrives the panel no
//      longer says the note is unsaved.
//  14. Details panel: A submitted, B queued behind it, the editor typed back to
//      A's words and not submitted: when the answers arrive the editor and its
//      draft are still there, the library ends with B.
import { clickCenter, waitFor as waitForCdp } from "./_cdp.mjs";
import { runDesktopShell } from "./_animated-desktop.mjs";

export const name = "inspector-note-draft";
export const description = "real desktop input: failed note save on image switch keeps the draft per image (editor reopens unfocused with 备注尚未保存。) -> retry from another image -> typing after a held ⌘/Ctrl+Enter save stays and saves in order -> two saves in flight follow their own images -> Esc discards -> version canvas keeps the draft -> canvas saves go out one at a time in order -> Esc on a waiting canvas save is not undone by its failure -> details and canvas saving one image share one queue -> long paste stops at 4000 characters with a hint -> a queued canvas save sends its own frozen text, not what is typed or Esc'd afterwards -> the details panel drops its unsaved hint once the canvas save lands";

const IMAGES = {
  one: { stem: "备注图一", color: [182, 70, 70] },
  two: { stem: "备注图二", color: [70, 150, 90] },
  three: { stem: "备注图三", color: [70, 100, 180] },
  four: { stem: "备注图四", color: [190, 160, 60], note: "四号原备注" },
  five: { stem: "备注图五", color: [140, 70, 170] },
  six: { stem: "备注图六", color: [60, 160, 170] },
  seven: { stem: "备注图七", color: [200, 110, 60] },
  eight: { stem: "备注图八", color: [110, 130, 60] },
  nine: { stem: "备注图九", color: [90, 90, 90] },
  ten: { stem: "备注图十", color: [200, 90, 140], note: "十号库里备注" },
};
const CANVAS_PARENT = { stem: "画布父图", color: [48, 86, 128] };
const CANVAS_CHILD = { stem: "画布子图", color: [164, 92, 62], note: "画布库里备注" };

// Installed once into the page, before any edit. In mode "pass" the request
// goes on to the library; "fail" answers 503 without sending it; "hold" parks
// it until the flow calls releaseSeq(seq, "pass" | "fail"); "late" sends it at
// once and parks only the answer until releaseSeq(seq). Every request is
// logged with when it reached fetch and when it was answered. No backticks or
// dollar-brace sequences in here: the text is a template literal.
const GATE_SOURCE = `(() => {
  if (window.__noteGate) return true;
  const gate = { mode: 'pass', log: [], held: [] };
  window.__noteGate = gate;
  const realFetch = window.fetch.bind(window);
  const outage = () => new Response(JSON.stringify({ error: 'simulated outage' }), { status: 503, headers: { 'content-type': 'application/json' } });
  window.fetch = (input, init) => {
    const url = typeof input === 'string' ? input : (input && input.url) || String(input);
    const method = String((init && init.method) || (input && input.method) || 'GET').toUpperCase();
    const parts = url.split('?')[0].split('/');
    if (method !== 'PATCH' || parts.length !== 6 || parts[1] !== 'api' || parts[2] !== 'assets' || parts[5] !== 'curation') {
      return realFetch(input, init);
    }
    const entry = {
      seq: gate.log.length + 1,
      assetId: decodeURIComponent(parts[4]),
      note: JSON.parse(String((init && init.body) || '{}')).curation_note,
      mode: gate.mode,
      startedAt: performance.now(),
      settledAt: null,
      outcome: null,
    };
    gate.log.push(entry);
    const forward = () => realFetch(input, init).then((response) => {
      entry.settledAt = performance.now();
      entry.outcome = 'sent ' + response.status;
      return response;
    });
    if (gate.mode === 'fail') {
      entry.settledAt = performance.now();
      entry.outcome = 'refused 503';
      return Promise.resolve(outage());
    }
    if (gate.mode === 'late') {
      // The request reaches the library at once; only its answer is parked.
      entry.outcome = 'sent, answer held';
      const sent = realFetch(input, init);
      return new Promise((resolve, reject) => {
        gate.held.push({ seq: entry.seq, release: () => {
          sent.then((response) => {
            entry.settledAt = performance.now();
            entry.outcome = 'sent ' + response.status;
            resolve(response);
          }, reject);
        } });
      });
    }
    if (gate.mode === 'hold') {
      entry.outcome = 'held';
      return new Promise((resolve, reject) => {
        gate.held.push({ seq: entry.seq, release: (how) => {
          if (how === 'fail') {
            entry.settledAt = performance.now();
            entry.outcome = 'refused 503';
            resolve(outage());
          } else {
            forward().then(resolve, reject);
          }
        } });
      });
    }
    return forward();
  };
  gate.releaseSeq = (seq, how) => {
    const index = gate.held.findIndex((item) => item.seq === seq);
    if (index < 0) throw new Error('no held request ' + seq);
    gate.held.splice(index, 1)[0].release(how);
    return true;
  };
  return true;
})()`;

export async function run(ctx) {
  if (process.platform !== "darwin" && process.platform !== "win32") {
    throw new Error(`inspector-note-draft drives the real desktop shell (darwin/win32), not ${process.platform}`);
  }
  await ctx.prepare();
  const server = await ctx.startServer();
  const ids = {};
  try {
    const seed = async (key, image, prompt) => {
      const created = await ctx.api(server.origin, "POST", "/api/assets/create", {
        projectId: "default", imagePath: await ctx.makePng(`${image.stem}.png`, image.color), prompt,
      });
      const id = created.asset.id;
      if (image.note) {
        await ctx.api(server.origin, "PATCH", `/api/assets/default/${encodeURIComponent(id)}/curation`, { curation_note: image.note });
      }
      ids[key] = id;
      return id;
    };
    for (const [key, image] of Object.entries(IMAGES)) await seed(key, image, `note draft ${key}`);
    // The canvas pair: the child is generated from the parent, which gives the
    // version tree two cards to open the canvas on.
    const parentId = await seed("canvasParent", CANVAS_PARENT, "poster v1 sunlit bottle");
    const childId = await seed("canvasChild", CANVAS_CHILD, "poster v2 warmer rim light");
    await ctx.api(server.origin, "POST", "/api/generations", {
      outputAssetId: parentId, provider: "chatgpt", providerAssetId: "note-draft-parent", conversationId: "note-draft-conv",
      messageId: "note-draft-msg-1", effectivePrompt: "poster v1 sunlit bottle", verificationLevel: "observed", createdAt: "2026-11-14T10:00:00.000Z",
    });
    await ctx.api(server.origin, "POST", "/api/generations", {
      outputAssetId: childId, provider: "chatgpt", conversationId: "note-draft-conv", messageId: "note-draft-msg-2",
      effectivePrompt: "warmer rim light around neck", references: [{ provider_asset_id: "note-draft-parent" }],
      verificationLevel: "observed", createdAt: "2026-11-14T10:05:00.000Z",
    });
  } finally {
    // The desktop shell opens the same library directory: one writer at a time.
    await server.stop();
  }

  const modifierMask = process.platform === "darwin" ? 4 : 2;
  return runDesktopShell(ctx, async ({ origin, evaluate, cdp }) => {
    const stemOf = (key) => ({ ...IMAGES, canvasParent: CANVAS_PARENT, canvasChild: CANVAS_CHILD })[key].stem;
    const cardOf = (id) => `document.querySelector('.asset-card[data-asset-id="${id}"]')`;
    const serverNote = async (key) => {
      const payload = await ctx.api(origin, "GET", `/api/assets/default/${encodeURIComponent(ids[key])}`);
      return String(payload.asset.curation_note ?? "");
    };
    const expectServerNote = async (key, expected, label) => {
      const actual = await serverNote(key);
      if (actual !== expected) throw new Error(`${label}: the library holds ${JSON.stringify(actual)} as the note of ${key}, expected ${JSON.stringify(expected)}`);
    };
    const press = async (keyName, code, windowsVirtualKeyCode, modifiers = 0) => {
      await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: keyName, code, windowsVirtualKeyCode, modifiers });
      await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: keyName, code, windowsVirtualKeyCode, modifiers });
    };
    const pressSave = () => press("Enter", "Enter", 13, modifierMask);
    const pressEscape = () => press("Escape", "Escape", 27);

    // The note section of the details panel, as the user sees it.
    const panel = () => evaluate(`(() => {
      const editor = document.querySelector('.details .note-section textarea.detail-editor');
      const reading = document.querySelector('.details #asset-note');
      const hint = document.querySelector('.details .note-section .detail-editor-hint');
      return {
        name: document.querySelector('.details .asset-name')?.textContent || '',
        editing: Boolean(editor),
        value: editor ? editor.value : null,
        focused: Boolean(editor) && document.activeElement === editor,
        hint: hint ? hint.textContent.trim() : null,
        reading: reading ? reading.textContent : null,
      };
    })()`);
    // The panel settles one render after a selection, so the state is polled
    // for a few seconds; the last reading is what a failure reports.
    const expectPanel = async (key, expected, label, timeoutMs = 5000) => {
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        const state = await panel();
        const problems = [];
        if (!state.name.includes(stemOf(key))) problems.push(`the panel shows ${JSON.stringify(state.name)}`);
        for (const [field, want] of Object.entries(expected)) {
          if (state[field] !== want) problems.push(`${field} is ${JSON.stringify(state[field])}, expected ${JSON.stringify(want)}`);
        }
        if (!problems.length) return state;
        if (Date.now() > deadline) throw new Error(`${label} (${key}): ${problems.join("; ")} — ${JSON.stringify(state)}`);
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    };
    // The name the panel shows for each image, learned when it is selected:
    // the toast quotes that name (an extension included, if the library keeps one).
    const shownName = {};
    const waitForFailureToast = async (key, label) => {
      if (!shownName[key]) throw new Error(`${label}: the name of ${key} was never read from the panel`);
      const needle = `无法保存「${shownName[key]}」的备注`;
      await waitForCdp(cdp, `(() => {
        const node = document.querySelector('.toast');
        return Boolean(node) && node.textContent.includes(${JSON.stringify(needle)}) && node.querySelector('.toast-action')?.textContent.trim() === '重试';
      })()`, `${label}: the failure toast naming ${stemOf(key)} with a 重试 button`);
    };
    const gateLog = () => evaluate(`window.__noteGate.log.map((entry) => ({ ...entry }))`);
    const setMode = (mode) => evaluate(`(window.__noteGate.mode = ${JSON.stringify(mode)}, true)`);
    const waitForLogLength = (length, label) => waitForCdp(cdp, `window.__noteGate.log.length === ${length}`, label);
    const release = (seq, how) => evaluate(`window.__noteGate.releaseSeq(${seq}, ${JSON.stringify(how)})`);

    const selectImage = async (key) => {
      await clickCenter(cdp, cardOf(ids[key]), { label: `the card of ${stemOf(key)}` });
      await waitForCdp(cdp, `document.querySelector('.asset-card.asset-selected')?.getAttribute('data-asset-id') === ${JSON.stringify(ids[key])}
        && (document.querySelector('.details .asset-name')?.textContent || '').includes(${JSON.stringify(stemOf(key))})`,
      `${stemOf(key)} selected and shown in the details panel`);
      shownName[key] = await evaluate(`document.querySelector('.details .asset-name').textContent`);
    };
    const openEditor = async (key) => {
      await clickCenter(cdp, `document.querySelector('.details #asset-note')`, { label: `the note text of ${stemOf(key)}` });
      await waitForCdp(cdp, `(() => {
        const editor = document.querySelector('.details .note-section textarea.detail-editor');
        return Boolean(editor) && document.activeElement === editor;
      })()`, `the note editor of ${stemOf(key)} open and focused`);
    };
    // Types at the caret and waits for the editor to hold `expectedValue`.
    const typeNote = async (text, expectedValue) => {
      await cdp.send("Input.insertText", { text });
      await waitForCdp(cdp, `document.querySelector('.details .note-section textarea.detail-editor')?.value === ${JSON.stringify(expectedValue)}`,
        `the editor holding ${JSON.stringify(expectedValue)}`);
    };
    // Waits until the answer of a save reached the panel: the copy button is
    // enabled once the asset the panel holds has a note.
    const waitForNoteInPanel = () => waitForCdp(cdp,
      `document.querySelector('.details .note-section .field-heading button[aria-label="复制备注"]')?.disabled === false`,
      "the saved note reaching the details panel");

    // The answer of a saved image's request has arrived once the log says so.
    const expectServerNoteSoon = async (key, expected) => {
      await waitForCdp(cdp, `window.__noteGate.log.some((entry) => entry.assetId === ${JSON.stringify(ids[key])} && entry.outcome === 'sent 200')`, `the save of ${key} answered`);
      await expectServerNote(key, expected, `after the save of ${key}`);
    };
    const typeCanvasNote = async (text, expectedValue) => {
      await cdp.send("Input.insertText", { text });
      await waitForCdp(cdp, `document.querySelector('.vc-inspector .note-section textarea')?.value === ${JSON.stringify(expectedValue)}`, `the canvas editor holding ${JSON.stringify(expectedValue)}`);
    };

    await waitForCdp(cdp, `Object.values(${JSON.stringify(ids)}).every((id) => document.querySelector('.asset-card[data-asset-id="' + id + '"]'))`, "the seeded cards", 30000);
    await evaluate(GATE_SOURCE);
    const notes = {};

    // ── 1) 503 on every save: the report's steps ──
    await setMode("fail");
    const draft = { one: "草稿一：先写这一条", two: "草稿二：另一条备注", three: "草稿三：第三条备注" };
    await selectImage("one");
    for (const [from, to] of [["one", "two"], ["two", "three"], ["three", "four"]]) {
      await openEditor(from);
      await typeNote(draft[from], draft[from]);
      await selectImage(to); // the click moves focus out of the editor: a real save, refused
      await waitForFailureToast(from, `step 1 after leaving ${from}`);
    }
    let log = await gateLog();
    if (log.length !== 3 || log.some((entry) => entry.outcome !== "refused 503")) {
      throw new Error(`step 1: expected three refused saves, got ${JSON.stringify(log)}`);
    }
    for (const [index, key] of ["one", "two", "three"].entries()) {
      if (log[index].assetId !== ids[key] || log[index].note !== draft[key]) {
        throw new Error(`step 1: save ${index + 1} was for ${log[index].assetId} with ${JSON.stringify(log[index].note)}, expected ${key} with ${JSON.stringify(draft[key])}`);
      }
    }
    // Back to each image: the editor is open on the draft, says so, and has not taken focus.
    for (const key of ["one", "two", "three"]) {
      await selectImage(key);
      await waitForCdp(cdp, `Boolean(document.querySelector('.details .note-section textarea.detail-editor'))`, `the editor reopening on ${key}`);
      await expectPanel(key, { editing: true, value: draft[key], hint: "备注尚未保存。", focused: false, reading: null }, "step 1 back on the image");
      const active = await evaluate(`(() => { const el = document.activeElement; return el ? el.tagName.toLowerCase() + (el.className ? '.' + String(el.className).split(' ')[0] : '') : null; })()`);
      if (/textarea/.test(String(active))) throw new Error(`step 1: the reopened editor of ${key} took the focus (${active})`);
      await expectServerNote(key, "", "step 1");
    }
    if ((await gateLog()).length !== 3) throw new Error(`step 1: looking at the drafts sent more saves: ${JSON.stringify(await gateLog())}`);
    notes.step1 = "three refused saves, three kept drafts";

    // ── 2) a failure on another image, retried from there ──
    // Now on image three with its unfocused editor: click into it, then leave.
    await clickCenter(cdp, `document.querySelector('.details .note-section textarea.detail-editor')`, { label: "the kept editor of image three" });
    await waitForCdp(cdp, `document.activeElement === document.querySelector('.details .note-section textarea.detail-editor')`, "the kept editor focused by the click");
    await selectImage("four");
    await waitForFailureToast("three", "step 2");
    await setMode("pass");
    await clickCenter(cdp, `document.querySelector('.toast .toast-action')`, { label: "重试 in the failure toast" });
    await waitForCdp(cdp, `window.__noteGate.log.length === 5 && window.__noteGate.log[4].outcome === 'sent 200'`, "the retry request answered");
    log = await gateLog();
    if (log[4].assetId !== ids.three || log[4].note !== draft.three) {
      throw new Error(`step 2: the retry was for ${log[4].assetId} with ${JSON.stringify(log[4].note)}, expected three with ${JSON.stringify(draft.three)}`);
    }
    await expectServerNote("three", draft.three, "step 2 after the retry");
    await expectServerNote("four", IMAGES.four.note, "step 2: the image that was selected");
    await expectPanel("four", { editing: false, reading: IMAGES.four.note, hint: null }, "step 2: the selected image keeps its own note");
    await selectImage("three");
    await expectPanel("three", { editing: false, reading: draft.three, hint: null }, "step 2 back on the retried image");
    for (const key of ["one", "two"]) {
      await selectImage(key);
      await expectPanel(key, { editing: true, value: draft[key], hint: "备注尚未保存。" }, "step 2: the other drafts");
      await expectServerNote(key, "", "step 2");
    }
    notes.step2 = "retry from another image wrote only that image";

    // ── 3) typing while the save is in flight ──
    // 3a: ⌘/Ctrl+Enter, the request is held, more text, then the answer.
    await setMode("hold");
    await selectImage("five");
    await openEditor("five");
    await typeNote("第一句", "第一句");
    const base = (await gateLog()).length;
    await pressSave();
    await waitForLogLength(base + 1, "step 3a: the first save reaching fetch");
    await typeNote("，第二句", "第一句，第二句");
    await expectPanel("five", { editing: true, value: "第一句，第二句", focused: true }, "step 3a while the first save is held");
    await setMode("pass");
    await release(base + 1, "pass");
    await waitForNoteInPanel();
    await expectPanel("five", { editing: true, value: "第一句，第二句" }, "step 3a after the first answer: the editor stays with the longer text");
    await expectServerNote("five", "第一句", "step 3a after the first answer");
    await selectImage("four"); // focus leaves: the longer text is written
    await waitForCdp(cdp, `window.__noteGate.log.length === ${base + 2} && window.__noteGate.log[${base + 1}].outcome === 'sent 200'`, "step 3a: the second save answered");
    log = await gateLog();
    if (log[base + 1].note !== "第一句，第二句" || log[base + 1].startedAt < log[base].settledAt) {
      throw new Error(`step 3a: the saves were ${JSON.stringify(log.slice(base))}; the second must carry the longer text and start after the first answered`);
    }
    await expectServerNote("five", "第一句，第二句", "step 3a final");
    await selectImage("five");
    await expectPanel("five", { editing: false, reading: "第一句，第二句", hint: null }, "step 3a back on the image");
    // 3b: the focus leaves while the first save is still held. The second save
    // must wait for the first answer instead of going out next to it.
    await setMode("hold");
    await selectImage("six");
    await openEditor("six");
    await typeNote("先写一句", "先写一句");
    const base3b = (await gateLog()).length;
    await pressSave();
    await waitForLogLength(base3b + 1, "step 3b: the first save reaching fetch");
    await typeNote("再补一句", "先写一句再补一句");
    await setMode("pass"); // anything sent from now on goes straight through
    await selectImage("four");
    log = await gateLog();
    if (log.length !== base3b + 1) throw new Error(`step 3b: a second save was sent while the first was in flight: ${JSON.stringify(log.slice(base3b))}`);
    await release(base3b + 1, "pass");
    await waitForCdp(cdp, `window.__noteGate.log.length === ${base3b + 2} && window.__noteGate.log[${base3b + 1}].outcome === 'sent 200'`, "step 3b: the queued save answered");
    log = await gateLog();
    if (log[base3b + 1].note !== "先写一句再补一句" || log[base3b + 1].startedAt < log[base3b].settledAt) {
      throw new Error(`step 3b: the saves were ${JSON.stringify(log.slice(base3b))}; the second must carry the longer text and start after the first answered`);
    }
    await expectServerNote("six", "先写一句再补一句", "step 3b final");
    notes.step3 = "longer text kept and written after the first answer, in order";

    // ── 4) two saves in flight at once, one fails ──
    await setMode("hold");
    await selectImage("seven");
    await openEditor("seven");
    await typeNote("七号草稿", "七号草稿");
    const base4 = (await gateLog()).length;
    await selectImage("eight"); // seven's save is on its way
    await waitForLogLength(base4 + 1, "step 4: the save of seven reaching fetch");
    await openEditor("eight");
    await typeNote("八号新备注", "八号新备注");
    await selectImage("nine"); // eight's save is on its way
    await waitForLogLength(base4 + 2, "step 4: the save of eight reaching fetch");
    log = await gateLog();
    if (log[base4].assetId !== ids.seven || log[base4 + 1].assetId !== ids.eight) {
      throw new Error(`step 4: the held saves are ${JSON.stringify(log.slice(base4))}`);
    }
    await release(base4 + 2, "pass");
    await expectServerNoteSoon("eight", "八号新备注");
    await release(base4 + 1, "fail");
    await waitForFailureToast("seven", "step 4");
    await expectServerNote("seven", "", "step 4: the failed save wrote nothing");
    await selectImage("seven");
    await expectPanel("seven", { editing: true, value: "七号草稿", hint: "备注尚未保存。", focused: false }, "step 4: the failed image keeps its draft");
    await selectImage("eight");
    await expectPanel("eight", { editing: false, reading: "八号新备注", hint: null }, "step 4: the saved image shows its new note");
    notes.step4 = "eight saved, seven kept its draft";

    // ── 5) Esc gives the draft up ──
    await setMode("fail");
    await selectImage("ten");
    await openEditor("ten");
    await typeNote("追加草稿", `${IMAGES.ten.note}追加草稿`);
    await selectImage("four");
    await waitForFailureToast("ten", "step 5");
    await selectImage("ten");
    await expectPanel("ten", { editing: true, value: `${IMAGES.ten.note}追加草稿`, hint: "备注尚未保存。" }, "step 5 before Esc");
    const beforeEsc = (await gateLog()).length;
    await clickCenter(cdp, `document.querySelector('.details .note-section textarea.detail-editor')`, { label: "the kept editor of image ten" });
    await waitForCdp(cdp, `document.activeElement === document.querySelector('.details .note-section textarea.detail-editor')`, "the editor focused before Esc");
    await pressEscape();
    await waitForCdp(cdp, `!document.querySelector('.details .note-section textarea.detail-editor')`, "step 5: the editor closing on Esc");
    await expectPanel("ten", { editing: false, reading: IMAGES.ten.note, hint: null }, "step 5 right after Esc");
    await selectImage("four");
    await selectImage("ten");
    await expectPanel("ten", { editing: false, reading: IMAGES.ten.note, hint: null }, "step 5 back on the image: the editor does not reopen");
    await expectServerNote("ten", IMAGES.ten.note, "step 5");
    if ((await gateLog()).length !== beforeEsc) throw new Error(`step 5: Esc or leaving afterwards sent a save: ${JSON.stringify((await gateLog()).slice(beforeEsc))}`);
    notes.step5 = "Esc dropped the draft";

    // ── 6) the version canvas ──
    await setMode("fail");
    await selectImage("canvasParent");
    await clickCenter(cdp, `(() => {
      const section = Array.from(document.querySelectorAll('.details .detail-section')).find((sec) => sec.querySelector('.field-heading')?.textContent?.includes('版本树'));
      return section ? section.querySelector('button.section-action') : null;
    })()`, { label: "the version tree button" });
    await waitForCdp(cdp, `Boolean(document.querySelector('.version-canvas')) && document.querySelectorAll('.vc-node').length >= 2`, "the version canvas with its cards", 30000);
    const noteText = `document.getElementById('vc-note-${ids.canvasChild}')`;
    await clickCenter(cdp, `document.querySelector('.vc-node[data-canvas-node="${ids.canvasChild}"] .vc-node-image')`, { label: "the child card on the canvas" });
    await waitForCdp(cdp, `Boolean(${noteText})`, "the note of the child card in the canvas panel");
    const canvasNote = () => evaluate(`(() => {
      const editor = document.querySelector('.vc-inspector .note-section textarea');
      const reading = ${noteText};
      return { editing: Boolean(editor), value: editor ? editor.value : null, reading: reading ? reading.textContent : null,
        toast: document.querySelector('.vc-toast')?.textContent || '' };
    })()`);
    await clickCenter(cdp, noteText, { label: "the note text in the canvas panel" });
    await waitForCdp(cdp, `Boolean(document.querySelector('.vc-inspector .note-section textarea'))`, "the canvas note editor");
    await typeCanvasNote("画布草稿", `${CANVAS_CHILD.note}画布草稿`);
    await pressSave();
    await waitForCdp(cdp, `(document.querySelector('.vc-toast')?.textContent || '').includes('备注没有保存成功，草稿已保留。')`, "step 6: the canvas failure toast");
    await waitForCdp(cdp, `!document.querySelector('.vc-inspector .note-section textarea') && ${noteText}?.textContent === ${JSON.stringify(CANVAS_CHILD.note)}`, "step 6: the card going back to the stored note");
    await expectServerNote("canvasChild", CANVAS_CHILD.note, "step 6 after the failure");
    await clickCenter(cdp, noteText, { label: "the note text after the failure" });
    await waitForCdp(cdp, `document.querySelector('.vc-inspector .note-section textarea')?.value === ${JSON.stringify(`${CANVAS_CHILD.note}画布草稿`)}`, "step 6: the editor opening on the draft, not the stored note");
    await setMode("pass");
    await pressSave();
    await waitForCdp(cdp, `!document.querySelector('.vc-inspector .note-section textarea') && ${noteText}?.textContent === ${JSON.stringify(`${CANVAS_CHILD.note}画布草稿`)} && (document.querySelector('.vc-toast')?.textContent || '').includes('已保存')`, "step 6: the draft saved");
    await expectServerNote("canvasChild", `${CANVAS_CHILD.note}画布草稿`, "step 6 after the save");
    const finalCanvas = await canvasNote();
    notes.step6 = finalCanvas.reading;

    // ── 7) the canvas queues its saves like the details panel ──
    const stored6 = `${CANVAS_CHILD.note}画布草稿`;
    const waitToastGone = () => waitForCdp(cdp, `!document.querySelector('.vc-toast')`, "the canvas message gone", 8000);
    const canvasEditorOpen = () => waitForCdp(cdp, `Boolean(document.querySelector('.vc-inspector .note-section textarea'))`, "the canvas note editor");
    const canvasReading = (text, label) => waitForCdp(cdp,
      `!document.querySelector('.vc-inspector .note-section textarea') && ${noteText}?.textContent === ${JSON.stringify(text)}`, label);
    const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    await waitToastGone();
    await setMode("hold");
    await clickCenter(cdp, noteText, { label: "the note text before the first of two saves" });
    await canvasEditorOpen();
    await typeCanvasNote("甲", `${stored6}甲`);
    const base7 = (await gateLog()).length;
    await pressSave();
    await waitForLogLength(base7 + 1, "step 7: the first canvas save reaching fetch");
    await canvasReading(`${stored6}甲`, "step 7: the card showing the first text while it is on its way");
    await clickCenter(cdp, noteText, { label: "the note text while the first save is on its way" });
    await canvasEditorOpen();
    await waitForCdp(cdp, `document.querySelector('.vc-inspector .note-section textarea')?.value === ${JSON.stringify(`${stored6}甲`)}`, "step 7: the editor reopening on the draft that is on its way");
    await typeCanvasNote("乙", `${stored6}甲乙`);
    await pressSave();
    await pause(800);
    log = await gateLog();
    if (log.length !== base7 + 1) throw new Error(`step 7: a second canvas save was sent next to the first: ${JSON.stringify(log.slice(base7))}`);
    await expectServerNote("canvasChild", stored6, "step 7: nothing reached the library while the first save was held");
    // The mode stays "hold": the second save is parked too, so the state right
    // after the first answer can be looked at.
    await release(base7 + 1, "pass");
    await waitForLogLength(base7 + 2, "step 7: the second canvas save sent after the first answered");
    log = await gateLog();
    if (log[base7].note !== `${stored6}甲` || log[base7 + 1].note !== `${stored6}甲乙` || log[base7 + 1].startedAt < log[base7].settledAt) {
      throw new Error(`step 7: the saves were ${JSON.stringify(log.slice(base7))}; the second must carry the longer text and start after the first answered`);
    }
    await expectServerNote("canvasChild", `${stored6}甲`, "step 7: the library after the first answer");
    await canvasReading(`${stored6}甲乙`, "step 7: the first answer did not put its older text over the newer one");
    await setMode("pass");
    await release(base7 + 2, "pass");
    await waitForCdp(cdp, `window.__noteGate.log[${base7 + 1}].outcome === 'sent 200'`, "step 7: the second canvas save answered");
    await expectServerNote("canvasChild", `${stored6}甲乙`, "step 7 final");
    await canvasReading(`${stored6}甲乙`, "step 7: the card after the second answer");
    const stored7 = `${stored6}甲乙`;
    notes.step7 = "canvas saves went out one at a time, in order";

    // ── 8) Esc while a canvas save is on its way ──
    await waitToastGone();
    await setMode("hold");
    await clickCenter(cdp, noteText, { label: "the note text before the save that will fail" });
    await canvasEditorOpen();
    await typeCanvasNote("丙", `${stored7}丙`);
    const base8 = (await gateLog()).length;
    await pressSave();
    await waitForLogLength(base8 + 1, "step 8: the canvas save reaching fetch");
    await clickCenter(cdp, noteText, { label: "the note text while the save is on its way" });
    await canvasEditorOpen();
    await waitForCdp(cdp, `document.querySelector('.vc-inspector .note-section textarea')?.value === ${JSON.stringify(`${stored7}丙`)}`, "step 8: the editor on the draft that is on its way");
    await pressEscape();
    await waitForCdp(cdp, `!document.querySelector('.vc-inspector .note-section textarea')`, "step 8: the editor closing on Esc");
    await setMode("pass");
    await release(base8 + 1, "fail");
    await canvasReading(stored7, "step 8: the card going back to the stored note after the failure");
    await pause(1200);
    const afterFailure = await canvasNote();
    if (afterFailure.toast.includes("草稿已保留")) throw new Error(`step 8: the failure claimed a draft was kept after Esc gave it up: ${JSON.stringify(afterFailure)}`);
    await clickCenter(cdp, noteText, { label: "the note text after the given-up draft failed" });
    await canvasEditorOpen();
    await waitForCdp(cdp, `document.querySelector('.vc-inspector .note-section textarea')?.value === ${JSON.stringify(stored7)}`, "step 8: the editor opening on the stored note, not on the given-up draft");
    await pressEscape();
    await waitForCdp(cdp, `!document.querySelector('.vc-inspector .note-section textarea')`, "step 8: the editor closed again");
    await expectServerNote("canvasChild", stored7, "step 8");
    if ((await gateLog()).length !== base8 + 1) throw new Error(`step 8: more saves were sent: ${JSON.stringify((await gateLog()).slice(base8))}`);
    notes.step8 = "the failed save did not bring the given-up draft back";

    // ── 8b) a long paste in the canvas editor ──
    await clickCenter(cdp, noteText, { label: "the note text before the long paste" });
    await canvasEditorOpen();
    await cdp.send("Input.insertText", { text: "字".repeat(4100) });
    await waitForCdp(cdp, `document.querySelector('.vc-inspector .note-section textarea')?.value.length === 4000
      && (document.querySelector('.vc-inspector .note-section .detail-editor-hint')?.textContent || '').trim() === '备注最多 4000 个字符。'`,
    "step 8b: the canvas editor stopping at 4000 characters and saying so");
    await pressEscape();
    await waitForCdp(cdp, `!document.querySelector('.vc-inspector .note-section textarea')`, "step 8b: the editor closed");
    await expectServerNote("canvasChild", stored7, "step 8b: the long paste was given up");

    // ── 9) details panel and canvas saving the same image ──
    await clickCenter(cdp, `document.querySelector('.version-canvas button[aria-label="返回素材库"]')`, { label: "back to the library from the canvas" });
    await waitForCdp(cdp, `!document.querySelector('.version-canvas')`, "step 9: the canvas closed");
    await selectImage("canvasChild");
    await expectPanel("canvasChild", { editing: false, reading: stored7 }, "step 9: the details panel on the child");
    await openEditor("canvasChild");
    await typeNote("丁", `${stored7}丁`);
    await setMode("hold");
    const base9 = (await gateLog()).length;
    await pressSave();
    await waitForLogLength(base9 + 1, "step 9: the details save reaching fetch");
    await clickCenter(cdp, `(() => {
      const section = Array.from(document.querySelectorAll('.details .detail-section')).find((sec) => sec.querySelector('.field-heading')?.textContent?.includes('版本树'));
      return section ? section.querySelector('button.section-action') : null;
    })()`, { label: "the version tree button while the details save is on its way" });
    await waitForCdp(cdp, `Boolean(document.querySelector('.version-canvas')) && document.querySelectorAll('.vc-node').length >= 2`, "step 9: the version canvas", 30000);
    await clickCenter(cdp, `document.querySelector('.vc-node[data-canvas-node="${ids.canvasChild}"] .vc-node-image')`, { label: "the child card on the canvas" });
    await waitForCdp(cdp, `Boolean(${noteText})`, "step 9: the note of the child card in the canvas panel");
    await clickCenter(cdp, noteText, { label: "the canvas note text while the details save is on its way" });
    await canvasEditorOpen();
    await waitForCdp(cdp, `document.querySelector('.vc-inspector .note-section textarea')?.value === ${JSON.stringify(`${stored7}丁`)}`, "step 9: the canvas editor continuing from the draft the details panel sent");
    await typeCanvasNote("戊", `${stored7}丁戊`);
    await pressSave();
    await pause(800);
    log = await gateLog();
    if (log.length !== base9 + 1) throw new Error(`step 9: the canvas sent a save next to the one from the details panel: ${JSON.stringify(log.slice(base9))}`);
    await release(base9 + 1, "pass");
    await waitForLogLength(base9 + 2, "step 9: the canvas save sent after the details save answered");
    log = await gateLog();
    if (log[base9].note !== `${stored7}丁` || log[base9 + 1].note !== `${stored7}丁戊` || log[base9 + 1].startedAt < log[base9].settledAt) {
      throw new Error(`step 9: the saves were ${JSON.stringify(log.slice(base9))}`);
    }
    await expectServerNote("canvasChild", `${stored7}丁`, "step 9: after the details save");
    await setMode("pass");
    await release(base9 + 2, "pass");
    await waitForCdp(cdp, `window.__noteGate.log[${base9 + 1}].outcome === 'sent 200'`, "step 9: the canvas save answered");
    await expectServerNote("canvasChild", `${stored7}丁戊`, "step 9 final");
    await canvasReading(`${stored7}丁戊`, "step 9: the canvas showing the last text");
    await clickCenter(cdp, `document.querySelector('.version-canvas button[aria-label="返回素材库"]')`, { label: "back to the library after the shared saves" });
    await waitForCdp(cdp, `!document.querySelector('.version-canvas')`, "step 9: the canvas closed again");
    await selectImage("canvasChild");
    await expectPanel("canvasChild", { editing: false, reading: `${stored7}丁戊` }, "step 9: the details panel showing the last text");
    notes.step9 = "details and canvas shared one write at a time";

    // ── 10) a long paste in the details editor ──
    await selectImage("nine");
    await openEditor("nine");
    await cdp.send("Input.insertText", { text: "长".repeat(4100) });
    await waitForCdp(cdp, `document.querySelector('.details .note-section textarea.detail-editor')?.value.length === 4000
      && (document.querySelector('.details .note-section .detail-editor-hint')?.textContent || '').trim() === '备注最多 4000 个字符。'`,
    "step 10: the details editor stopping at 4000 characters and saying so");
    const base10 = (await gateLog()).length;
    await pressSave();
    await waitForCdp(cdp, `window.__noteGate.log.length === ${base10 + 1} && window.__noteGate.log[${base10}].outcome === 'sent 200'`, "step 10: the long note saved");
    log = await gateLog();
    if (log[base10].note !== "长".repeat(4000)) throw new Error(`step 10: the save carried ${log[base10].note?.length} characters, expected the 4000 the editor held`);
    await expectServerNote("nine", "长".repeat(4000), "step 10");
    await expectPanel("nine", { editing: false, reading: "长".repeat(4000), hint: null }, "step 10: the draft counts as saved because the library holds it whole");
    notes.step10 = "long paste stopped at 4000 and was stored whole";

    // ── 11–13) queued saves keep the text they were submitted with ──
    const waitServerNote = async (key, expected, label) => {
      const deadline = Date.now() + 8000;
      for (;;) {
        if ((await serverNote(key)) === expected) return;
        if (Date.now() > deadline) throw new Error(`${label}: the library holds ${JSON.stringify(await serverNote(key))}, expected ${JSON.stringify(expected)}`);
        await pause(100);
      }
    };
    const stored9 = `${stored7}丁戊`;
    await selectImage("canvasChild");
    await clickCenter(cdp, `(() => {
      const section = Array.from(document.querySelectorAll('.details .detail-section')).find((sec) => sec.querySelector('.field-heading')?.textContent?.includes('版本树'));
      return section ? section.querySelector('button.section-action') : null;
    })()`, { label: "the version tree button for the queued-save steps" });
    await waitForCdp(cdp, `Boolean(document.querySelector('.version-canvas')) && document.querySelectorAll('.vc-node').length >= 2`, "steps 11-13: the version canvas", 30000);
    await clickCenter(cdp, `document.querySelector('.vc-node[data-canvas-node="${ids.canvasChild}"] .vc-node-image')`, { label: "the child card on the canvas" });
    await waitForCdp(cdp, `Boolean(${noteText})`, "steps 11-13: the note of the child card");
    const openCanvasEditorAndType = async (text, expectedValue) => {
      await waitToastGone();
      await clickCenter(cdp, noteText, { label: "the canvas note text" });
      await canvasEditorOpen();
      await typeCanvasNote(text, expectedValue);
    };
    const canvasEditorValue = () => evaluate(`document.querySelector('.vc-inspector .note-section textarea')?.value ?? null`);

    // 11) B queued behind A, then C typed and not submitted.
    await setMode("late");
    const base11 = (await gateLog()).length;
    await openCanvasEditorAndType("甲", `${stored9}甲`);
    await pressSave();
    await waitForLogLength(base11 + 1, "step 11: A reaching the library");
    await waitServerNote("canvasChild", `${stored9}甲`, "step 11: A on the library's side while its answer is held");
    await clickCenter(cdp, noteText, { label: "the note text while A's answer is held" });
    await canvasEditorOpen();
    await typeCanvasNote("乙", `${stored9}甲乙`);
    await pressSave(); // B is submitted
    await pause(600);
    if ((await gateLog()).length !== base11 + 1) throw new Error(`step 11: B was sent next to A: ${JSON.stringify((await gateLog()).slice(base11))}`);
    await clickCenter(cdp, noteText, { label: "the note text while B is queued" });
    await canvasEditorOpen();
    await typeCanvasNote("丙", `${stored9}甲乙丙`); // C: typed, not submitted, focus stays
    await setMode("pass");
    await release(base11 + 1, "pass");
    await waitForLogLength(base11 + 2, "step 11: B sent after A's answer");
    log = await gateLog();
    if (log[base11 + 1].note !== `${stored9}甲乙`) throw new Error(`step 11: the queued save sent ${JSON.stringify(log[base11 + 1].note)}, expected the submitted B text`);
    await waitServerNote("canvasChild", `${stored9}甲乙`, "step 11: the library ends with B, read back from the server");
    if ((await canvasEditorValue()) !== `${stored9}甲乙丙`) throw new Error(`step 11: the editor lost C: ${JSON.stringify(await canvasEditorValue())}`);
    await pressEscape(); // C is given up
    await waitForCdp(cdp, `!document.querySelector('.vc-inspector .note-section textarea')`, "step 11: the editor closed on Esc");
    await pause(500);
    await waitServerNote("canvasChild", `${stored9}甲乙`, "step 11 after Esc");
    if ((await gateLog()).length !== base11 + 2) throw new Error(`step 11: Esc brought more requests: ${JSON.stringify((await gateLog()).slice(base11))}`);
    await canvasReading(`${stored9}甲乙`, "step 11: the card showing B");
    notes.step11 = "the queued save sent B, not the unsubmitted C";

    // 12) B queued behind A, the editor reopens on B and Esc is pressed.
    const stored11 = `${stored9}甲乙`;
    await setMode("late");
    const base12 = (await gateLog()).length;
    await openCanvasEditorAndType("丁", `${stored11}丁`);
    await pressSave();
    await waitForLogLength(base12 + 1, "step 12: A reaching the library");
    await clickCenter(cdp, noteText, { label: "the note text while A's answer is held" });
    await canvasEditorOpen();
    await typeCanvasNote("戊", `${stored11}丁戊`);
    await pressSave(); // B
    await pause(600);
    await clickCenter(cdp, noteText, { label: "the note text to reopen on B" });
    await canvasEditorOpen();
    await waitForCdp(cdp, `document.querySelector('.vc-inspector .note-section textarea')?.value === ${JSON.stringify(`${stored11}丁戊`)}`, "step 12: the editor reopening on B");
    await pressEscape();
    await waitForCdp(cdp, `!document.querySelector('.vc-inspector .note-section textarea')`, "step 12: the editor closed on Esc");
    await pause(600);
    // Before A's answer: the library has A only, B has not been sent.
    if ((await gateLog()).length !== base12 + 1) throw new Error(`step 12: B was sent before A's answer: ${JSON.stringify((await gateLog()).slice(base12))}`);
    await waitServerNote("canvasChild", `${stored11}丁`, "step 12: the library holds A only while A's answer is held");
    await setMode("pass");
    await release(base12 + 1, "pass");
    await waitForLogLength(base12 + 2, "step 12: B sent after A's answer despite the Esc");
    log = await gateLog();
    if (log[base12 + 1].note !== `${stored11}丁戊`) throw new Error(`step 12: the queued save sent ${JSON.stringify(log[base12 + 1].note)}`);
    if (log[base12 + 1].startedAt < log[base12].settledAt) throw new Error(`step 12: B started at ${log[base12 + 1].startedAt} before A's answer at ${log[base12].settledAt}`);
    await waitServerNote("canvasChild", `${stored11}丁戊`, "step 12: the library ends with B, not A and not empty");
    notes.step12 = "Esc did not lose the queued save";

    // 13) a canvas save is on its way when the details panel reopens on the draft.
    const stored12 = `${stored11}丁戊`;
    await setMode("late");
    const base13 = (await gateLog()).length;
    await openCanvasEditorAndType("己", `${stored12}己`);
    await pressSave();
    await waitForLogLength(base13 + 1, "step 13: the canvas save reaching the library");
    await clickCenter(cdp, `document.querySelector('.version-canvas button[aria-label="返回素材库"]')`, { label: "back to the library while the canvas save's answer is held" });
    await waitForCdp(cdp, `!document.querySelector('.version-canvas')`, "step 13: the canvas closed");
    await selectImage("canvasChild");
    await expectPanel("canvasChild", { editing: true, value: `${stored12}己`, hint: "备注尚未保存。" }, "step 13: the panel reopening on the draft that is on its way");
    await setMode("pass");
    await release(base13 + 1, "pass");
    await expectPanel("canvasChild", { editing: false, hint: null, reading: `${stored12}己` }, "step 13: the unsaved hint gone once the canvas save landed");
    await waitServerNote("canvasChild", `${stored12}己`, "step 13 final");
    notes.step13 = "the details panel followed the canvas save";

    // ── 14) typed back to an earlier submission's words, not submitted: an older answer must not take that draft away ──
    const stored13 = `${stored12}己`;
    await setMode("late");
    const base14 = (await gateLog()).length;
    await openEditor("canvasChild");
    await typeNote("庚", `${stored13}庚`);
    await pressSave(); // A
    await waitForLogLength(base14 + 1, "step 14: A reaching the library");
    await typeNote("辛", `${stored13}庚辛`);
    await pressSave(); // B, queued behind A
    await pause(600);
    if ((await gateLog()).length !== base14 + 1) throw new Error(`step 14: B was sent next to A`);
    await press("Backspace", "Backspace", 8); // back to A's words, not submitted
    await waitForCdp(cdp, `document.querySelector('.details .note-section textarea.detail-editor')?.value === ${JSON.stringify(`${stored13}庚`)}`, "step 14: the editor back at A's words");
    await setMode("pass");
    await release(base14 + 1, "pass");
    await waitForLogLength(base14 + 2, "step 14: B sent after A's answer");
    await waitForCdp(cdp, `window.__noteGate.log[${base14 + 1}].outcome === 'sent 200'`, "step 14: B answered");
    await waitServerNote("canvasChild", `${stored13}庚辛`, "step 14: the library ends with B");
    await expectPanel("canvasChild", { editing: true, value: `${stored13}庚`, focused: true }, "step 14: the editor and the draft survive both answers");
    if ((await gateLog()).length !== base14 + 2) throw new Error("step 14: an extra request appeared");
    await pressEscape();
    await expectPanel("canvasChild", { editing: false, reading: `${stored13}庚辛`, hint: null }, "step 14: Esc gives the unsubmitted draft up and the card shows B");
    notes.step14 = "an old answer did not settle a later same-worded draft";
    return notes;
  });
}
