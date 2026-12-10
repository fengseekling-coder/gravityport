// GravityPort desktop flow (task 464): end-to-end learning guide UI with the
// real Electron shell, real ai-learning-* IPC, real learning-guide HTTP routes,
// and a local 127.0.0.1 fake Claude service (never touches any external host).
//
// Walks through every interaction specified in task 464:
// 1. Add a Claude-format custom service via Settings -> AI pointing at the
//    local fake server, save a fake key (sk-test-0...5678), verify models.
// 2. Seed 3 images in a learning library -> confirm dialog shows longEdge 960
//    and service label -> learn -> verify guide (positioning + >=2 sections +
//    swatches + source counts), 1 log row, no 未学习 in top bar.
// 3. Click 来自 N 张 -> gallery filters to N cards + top bar filter chip ->
//    clear -> back to 3; click learning log row -> chip + 3 cards -> clear.
// 4. Inline edit one entry -> auto-locks -> rebuild guide -> edited text
//    preserved verbatim, unlocked entry updated to v2, 3 log rows.
// 5. Revert latest run -> unlocked entry returns to v1.
// 6. Add 6 more images -> top bar 6 张未学习, button 学新加的 6 张 -> slow mode
//    (2s/img) -> start -> pause as soon as progress appears -> 正在暂停 -> 已暂停
//    -> fake server stops at 4 analyze requests (concurrency 4), stays 4 after
//    3s -> resume -> confirm dialog mentions 剩下的 2 张 -> completes.
// 7. Switch fake server to 401 -> add 1 image -> start -> auth pause + 打开 AI
//    设置 opens AI tab -> close -> 放弃这次学习 -> returns to 学新加的 1 张.
// 7b. Effort high/low on the Claude service -> confirm dialog and fake requests
//    carry both levels.
// 7c. A second 127.0.0.1 fake service in OpenAI format (Chat Completions) added via
//    Settings -> AI -> 其它服务… with its own fake key; analysis + summary switched to
//    its off-price-table model: unknown-price note, no effort selects, confirm dialog
//    shows service + bare model name (no tier brackets), learn 2 new images -> log
//    rows +1; fake server saw json_schema strict, data-URL images, no
//    reasoning_effort, Bearer <its key>, >=1 summary request.
// 8. Raw-byte scan of every file in libraryDir and userDataDir (except
//    ai-credentials.json): neither fake key may appear anywhere.
import { DISABLEABLE_BRIDGES } from "../../lib/runtime-bridges.mjs";
import { createServer } from "node:http";
import { mkdir, readdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { launchDesktopGui } from "../desktop-gui-launcher.mjs";
import { ensureElectronExecutablePath } from "../desktop-runtime-paths.mjs";
import { clickCenter, connectCdp, pointOf, waitFor as waitForCdp, waitForRendererReady } from "./_cdp.mjs";

export const name = "learning-guide";
export const description = "real desktop shell + fake 127.0.0.1 Claude: AI setup -> first learn (confirm 960px + progress + guide/log) -> entry & run gallery filters -> inline edit auto-lock -> rebuild keeps locked -> revert -> add 6 + pause stops at 4 + resume remaining 2 -> 401 auth pause + open AI settings + discard -> effort high/low requests -> OpenAI-format custom service learns once (unknown-price note, no effort, json_schema/data-URL/no reasoning_effort) -> zero secret leak";

const FAKE_KEY = `sk-test-${"0".repeat(30)}5678`;
const FAKE_KEY_BODY = FAKE_KEY.slice("sk-test-".length);
const FAKE_SERVICE_NAME = "Fake Claude 464";
const FAKE_OPENAI_KEY = `sk-test-${"1".repeat(30)}9012`;
const FAKE_OPENAI_KEY_BODY = FAKE_OPENAI_KEY.slice("sk-test-".length);
const FAKE_OPENAI_SERVICE_NAME = "Fake OpenAI 1129";
const FAKE_OPENAI_MODEL = "flow-gpt-a";
const LIBRARY_NAME = "学习手册测试库";

export async function run(ctx) {
  await ctx.prepare();
  const guiRoot = join(ctx.userDataDir, "..", "learning-guide-gui");
  await mkdir(guiRoot, { recursive: true });

  const fakeClaude = await startFakeClaudeServer();
  const fakeOpenAi = await startFakeOpenAiServer();
  const port = await freePort();
  const cdpPort = await freePort();
  const pidFile = join(guiRoot, "pid.txt");
  const logFile = join(guiRoot, "main.log");
  const healthFile = join(guiRoot, "health.json");
  const executable = ensureElectronExecutablePath({ rootDir: ctx.rootDir });
  const qaFlags = process.platform === "win32" ? ["--disable-gpu"] : [];

  const launched = await launchDesktopGui({
    platform: process.platform,
    rootDir: guiRoot,
    executable,
    args: [...qaFlags, "desktop/main.mjs", `--user-data-dir=${ctx.userDataDir}`, `--remote-debugging-port=${cdpPort}`],
    env: {
      ...process.env,
      MOSA_RUNTIME_MODE: "qa",
      MOSA_QA_RUN: "1",
      MOSA_CLIENT_TOKEN: ctx.token,
      MOSA_LIBRARY_DIR: ctx.libraryDir,
      MOSA_USER_DATA: ctx.userDataDir,
      MOSA_DISABLE_BRIDGES: DISABLEABLE_BRIDGES.join(","),
      MOSA_PROJECT_DIR: ctx.rootDir,
      MOSA_DESKTOP_PORT: String(port),
      CODEX_GENERATED_IMAGES_DIR: join(guiRoot, "generated-images"),
      CODEX_SESSIONS_DIR: join(guiRoot, "codex-sessions"),
      GROK_SESSIONS_DIR: join(guiRoot, "grok-sessions"),
      COWART_MOSA_CANVAS_DIR: join(guiRoot, "cowart-data"),
      MOSA_COWART_REGISTRY_PATH: join(guiRoot, "cowart-data", "registry.json"),
    },
    cwd: ctx.rootDir,
    pidFile,
    logFile,
    healthUrl: `http://127.0.0.1:${port}/api/health`,
    healthFile,
  });

  const waiter = launched.waiter;
  let cdp = null;
  try {
    await waitForHealthFile(healthFile);
    const origin = `http://127.0.0.1:${port}`;

    // Seed 3 initial images & a learning library through the local service API.
    const initialIds = [];
    const initialColors = [
      [42, 84, 148],
      [62, 118, 174],
      [28, 52, 96],
    ];
    for (let i = 0; i < initialColors.length; i += 1) {
      const id = await stageAndCreateAsset(ctx, origin, `lg-init-${i + 1}.png`, initialColors[i], `cold blue poster ${i + 1}`);
      initialIds.push(id);
    }
    const createdLib = await ctx.api(origin, "POST", "/api/learning-libraries", {
      projectId: "default",
      name: LIBRARY_NAME,
    });
    const libraryId = createdLib.library.id;
    await ctx.api(origin, "POST", `/api/learning-libraries/${encodeURIComponent(libraryId)}/members`, {
      projectId: "default",
      assetIds: initialIds,
    });
    await waitForPendingCount(ctx, origin, libraryId, 3);

    cdp = await connectCdp(cdpPort, origin);
    const readyOptions = { ready: "Boolean(window.electronAPI && typeof window.electronAPI.aiLearningQuote === 'function')" };
    await waitForRendererReady(cdp, readyOptions);

    // Enable dev switch and reload.
    await cdp.evaluate(`localStorage.setItem('gravityport.dev.ai-generation', '1')`);
    await cdp.evaluate(`location.reload()`);
    await waitForRendererReady(cdp, readyOptions);

    // ── Step 1: Configure Fake Claude via Settings -> AI ──
    await clickCenter(cdp, `document.querySelector('.user-button')`);
    await waitForUi(cdp, `Boolean(document.querySelector('.settings-modal'))`, "settings modal open");
    await waitForUi(
      cdp,
      `Array.from(document.querySelectorAll('.settings-nav button')).some((b) => b.textContent.trim() === 'AI')`,
      "AI nav row",
    );
    await clickCenter(
      cdp,
      `Array.from(document.querySelectorAll('.settings-nav button')).find((b) => b.textContent.trim() === 'AI')`,
    );
    await waitForUi(
      cdp,
      `Boolean(document.querySelector('.settings-modal .ai-services'))`,
      "AI settings two cards",
    );

    // Add Claude-format custom service via quick-add or header menu -> 其它服务….
    await waitForUi(
      cdp,
      `Boolean(document.querySelector('.ai-add-select .toolbar-select')) || Array.from(document.querySelectorAll('.ai-quick-add .settings-action-btn')).some((el) => el.textContent.includes('其它服务'))`,
      "add-service trigger ready",
    );
    const hasHeaderAdd = await cdp.evaluate(`Boolean(document.querySelector('.ai-add-select .toolbar-select'))`);
    if (hasHeaderAdd) {
      await clickCenter(cdp, `document.querySelector('.ai-add-select .toolbar-select')`);
      await waitForUi(
        cdp,
        `Array.from(document.querySelectorAll('.toolbar-select-menu .toolbar-select-option')).some((el) => el.textContent.includes('其它服务'))`,
        "other-service menu option",
      );
      await clickCenter(
        cdp,
        `Array.from(document.querySelectorAll('.toolbar-select-menu .toolbar-select-option')).find((el) => el.textContent.includes('其它服务'))`,
      );
    } else {
      await clickCenter(
        cdp,
        `Array.from(document.querySelectorAll('.ai-quick-add .settings-action-btn')).find((el) => el.textContent.includes('其它服务'))`,
      );
    }
    await waitForUi(cdp, `Boolean(document.querySelector('.ai-add-form'))`, "add service form open");
    await clickCenter(cdp, `document.querySelector('.ai-add-form input.ai-text-input')`);
    await cdp.send("Input.insertText", { text: FAKE_SERVICE_NAME });
    // Choose Claude format.
    await clickCenter(
      cdp,
      `Array.from(document.querySelectorAll('.ai-add-form .segmented button')).find((b) => b.textContent.includes('Claude'))`,
    );
    await clickCenter(cdp, `document.querySelector('.ai-add-form input[type="url"]')`);
    await cdp.send("Input.insertText", { text: fakeClaude.url });
    await clickCenter(
      cdp,
      `Array.from(document.querySelectorAll('.ai-add-actions .settings-action-btn')).find((b) => b.textContent.trim() === '添加')`,
    );
    await waitForUi(cdp, `!document.querySelector('.ai-add-form')`, "add service form closed");
    await waitForUi(
      cdp,
      `Boolean(document.querySelector('.ai-service-row.editing .ai-key-input'))`,
      "custom Claude service row in edit mode",
    );
    // Save fake key -> auto-tests and auto-selects Claude Haiku 5.5 / Sonnet 5.5.
    await clickCenter(cdp, `document.querySelector('.ai-service-row.editing .ai-key-input')`);
    await cdp.send("Input.insertText", { text: FAKE_KEY });
    await clickCenter(
      cdp,
      `Array.from(document.querySelectorAll('.ai-service-row.editing .settings-action-btn')).find((b) => b.textContent.trim() === '保存')`,
    );
    await waitForUi(
      cdp,
      `Array.from(document.querySelectorAll('.ai-service-row')).some((el) => !el.querySelector('.ai-key-input') && el.textContent.includes('连接正常'))`,
      "fake key saved (row folded) and auto-test ok",
    );
    // Verify analysis & summary rows default to Claude Haiku 5.5 / Claude Sonnet 5.5.
    await waitForUi(
      cdp,
      `(document.querySelector('.ai-use-row[data-role="analysis"] .ai-use-model .toolbar-select > span')?.textContent || '').includes('Claude Haiku 5.5') && (document.querySelector('.ai-use-row[data-role="summary"] .ai-use-model .toolbar-select > span')?.textContent || '').includes('Claude Sonnet 5.5')`,
      "analysis and summary defaults to Haiku 5.5 / Sonnet 5.5",
    );
    // 11-29（用户定）：下拉里每个模型右侧写官方单价，不写「是某某的多少倍」；选了贵的模型也不出提示。
    // 逐张分析换成 Claude Sonnet 5.5 → 行下没有提示 → 再从下拉换回 Haiku。
    await clickCenter(cdp, `document.querySelector('.ai-use-row[data-role="analysis"] .ai-use-model .toolbar-select')`);
    await waitForUi(
      cdp,
      `Array.from(document.querySelectorAll('.toolbar-select-menu .toolbar-select-option')).some((el) => el.querySelector('.option-label')?.textContent.trim() === 'Claude Sonnet 5.5')`,
      "Sonnet 5.5 option in analysis menu",
    );
    const analysisMenu = await cdp.evaluate(`({
      unit: document.querySelector('.toolbar-select-menu .toolbar-select-heading .heading-hint')?.textContent?.trim() || '',
      hints: Object.fromEntries(Array.from(document.querySelectorAll('.toolbar-select-menu .toolbar-select-option')).map((el) => [el.querySelector('.option-label')?.textContent.trim(), el.querySelector('.option-hint')?.textContent.trim() || ''])),
    })`);
    if (
      analysisMenu.unit !== "输入 / 输出 · 每百万 token" ||
      analysisMenu.hints["Claude Haiku 5.5"] !== "默认 · $0.10 / $0.50" ||
      analysisMenu.hints["Claude Sonnet 5.5"] !== "$2.00 / $10.00" ||
      Object.values(analysisMenu.hints).some((hint) => hint.includes("倍"))
    ) {
      throw new Error(`analysis menu should list official prices, no multiples: ${JSON.stringify(analysisMenu)}`);
    }
    await clickCenter(
      cdp,
      `Array.from(document.querySelectorAll('.toolbar-select-menu .toolbar-select-option')).find((el) => el.querySelector('.option-label')?.textContent.trim() === 'Claude Sonnet 5.5')`,
    );
    await waitForUi(
      cdp,
      `(document.querySelector('.ai-use-row[data-role="analysis"] .ai-use-model .toolbar-select > span')?.textContent || '').includes('Claude Sonnet 5.5') && !document.querySelector('.ai-use-row[data-role="analysis"] .ai-note')`,
      "analysis switched to Sonnet 5.5 with no cost warning",
    );
    await clickCenter(cdp, `document.querySelector('.ai-use-row[data-role="analysis"] .ai-use-model .toolbar-select')`);
    await waitForUi(
      cdp,
      `Array.from(document.querySelectorAll('.toolbar-select-menu .toolbar-select-option')).some((el) => el.querySelector('.option-label')?.textContent.trim() === 'Claude Haiku 5.5')`,
      "Haiku 5.5 option in analysis menu",
    );
    await clickCenter(
      cdp,
      `Array.from(document.querySelectorAll('.toolbar-select-menu .toolbar-select-option')).find((el) => el.querySelector('.option-label')?.textContent.trim() === 'Claude Haiku 5.5')`,
    );
    await waitForUi(
      cdp,
      `!document.querySelector('.ai-use-row[data-role="analysis"] .ai-note') && (document.querySelector('.ai-use-row[data-role="analysis"] .ai-use-model .toolbar-select > span')?.textContent || '').includes('Claude Haiku 5.5')`,
      "analysis switched back to Haiku 5.5",
    );
    await clickCenter(cdp, `document.querySelector('.settings-modal .modal-close')`);
    await waitForUi(cdp, `!document.querySelector('.settings-modal')`, "settings closed");

    // ── Step 2: Enter learning library -> first learn (3 images) ──
    await waitForUi(
      cdp,
      `Boolean(document.querySelector('.sidebar .group-row[data-drop-learning-library="${libraryId}"]'))`,
      "sidebar learning library row",
    );
    await clickCenter(cdp, `document.querySelector('.sidebar .group-row[data-drop-learning-library="${libraryId}"]')`);
    await waitForUi(
      cdp,
      `document.querySelector('.sidebar .group-row[data-drop-learning-library="${libraryId}"]')?.getAttribute('aria-current') === 'page' && Boolean(document.querySelector('.learn-library-tabs')) && Boolean(document.querySelector('.learn-library-title')) && document.querySelectorAll('.asset-card:not(.asset-card-virtual-placeholder)').length === 3`,
      "learning library view active with 3 cards",
    );
    // Wait a beat for initial gallery selection to settle before switching to 手册 tab.
    await sleep(300);
    await ensureGuideTabActive(cdp);

    // Wait for footer button: 开始学习 3 张（约 …）
    await waitForUi(
      cdp,
      `Boolean(document.querySelector('.learn-footer-btn') && document.querySelector('.learn-footer-btn').textContent.includes('开始学习 3 张（约'))`,
      "footer shows 开始学习 3 张（约 ...）",
    );
    await clickCenter(cdp, `document.querySelector('.learn-footer-btn')`);
    await waitForUi(cdp, `Boolean(document.querySelector('dialog.ui-dialog[open]'))`, "start confirm dialog opens");
    const confirmText = await cdp.evaluate(`document.querySelector('dialog.ui-dialog[open]').textContent`);
    if (!confirmText.includes("长边 960 像素") || !confirmText.includes(FAKE_SERVICE_NAME)) {
      throw new Error(`start confirm dialog missing 960px or service name: ${confirmText}`);
    }

    // Use a brief analyze delay so the progress line is visibly rendered before finishing.
    fakeClaude.state.analyzeDelayMs = 400;
    await clickCenter(
      cdp,
      `Array.from(document.querySelectorAll('dialog.ui-dialog[open] .ui-dialog-actions button')).find((b) => b.textContent.trim() === '开始学习')`,
    );
    await waitForUi(
      cdp,
      `Boolean(document.querySelector('.learn-footer-status') && document.querySelector('.learn-footer-status').textContent.includes('正在学习'))`,
      "progress indicator appears",
    );
    // Wait for learning to finish: positioning + >=2 sections + 1 log row + no 未学习.
    await waitForUi(
      cdp,
      `Boolean(document.querySelector('.learn-guide-positioning') && document.querySelectorAll('.learn-guide-group').length >= 2 && document.querySelectorAll('.learn-log-row').length === 1)`,
      "first learn completes with guide and 1 log row",
      30000,
    );
    // 顶栏的「未学习」由面板取到的状态直接报上来，和手册同一拍更新；仍用
    // waitFor 兜住渲染间隙（PR #357 第三轮 macOS CI 在这里抓到过旧数）。
    await waitForUi(
      cdp,
      `!(document.querySelector('.learn-library-title')?.textContent || '').includes('未学习')`,
      "top bar drops 未学习 after first learn",
      5000,
    );
    const headerAfterFirst = await cdp.evaluate(`document.querySelector('.learn-library-title')?.textContent || ''`);
    if (headerAfterFirst.includes("未学习")) {
      throw new Error(`top bar still shows 未学习 after first learn: ${headerAfterFirst}`);
    }
    const sourceTexts = await cdp.evaluate(
      `Array.from(document.querySelectorAll('.learn-guide-source')).map((el) => el.textContent.trim())`,
    );
    if (!sourceTexts.length || !sourceTexts.every((t) => /^来自 \d+ 张$/.test(t))) {
      throw new Error(`unexpected source buttons: ${JSON.stringify(sourceTexts)}`);
    }
    const swatchCount = await cdp.evaluate(`document.querySelectorAll('.learn-guide-swatch').length`);
    if (swatchCount < 2) throw new Error(`expected palette swatches, got ${swatchCount}`);

    // ── Step 3: Filter by entry source (来自 2 张) & by learning log row ──
    await waitForUi(
      cdp,
      `Array.from(document.querySelectorAll('.learn-guide-source')).some((el) => el.textContent.trim() === '来自 2 张')`,
      "entry with 来自 2 张",
    );
    await clickCenter(
      cdp,
      `Array.from(document.querySelectorAll('.learn-guide-source')).find((el) => el.textContent.trim() === '来自 2 张')`,
    );
    await waitForUi(
      cdp,
      `document.querySelectorAll('.asset-card:not(.asset-card-virtual-placeholder)').length === 2 && Boolean(document.querySelector('.learn-filter-chip'))`,
      "gallery filtered to 2 cards with filter chip",
    );
    const entryChipText = await cdp.evaluate(`document.querySelector('.learn-filter-chip')?.textContent?.trim() || ''`);
    if (!entryChipText.includes("的来源 · 2 张")) {
      throw new Error(`unexpected entry filter chip text: ${entryChipText}`);
    }
    // 窄窗口（≤1000px）里顶栏小字会藏起来，过滤标签和它的 × 不能跟着藏
    // （Windows CI 的窗口就比 1000 窄，464 曾在那里点空）。
    // 清过滤这一下就在 960 宽里点：量坐标和点击在同一个布局里。撤掉视口覆盖
    // 是异步生效的，先撤再点会点到旧坐标上（PR #357 第二轮 macOS CI）。
    const fullWidth = await cdp.evaluate(`window.innerWidth`);
    try {
      // 刚好在 1000px 断点之上，小字还显示、顶栏最挤：× 不能被工具栏盖住。
      for (const width of [1100, 1008]) {
        await cdp.send("Emulation.setDeviceMetricsOverride", { width, height: 760, deviceScaleFactor: 1, mobile: false });
        await waitForUi(cdp, `window.innerWidth === ${width}`, `viewport narrowed to ${width}px`);
        await pointOf(cdp, `document.querySelector('.learn-filter-clear')`, { label: `clear filter button at ${width}px` });
      }
      await cdp.send("Emulation.setDeviceMetricsOverride", { width: 960, height: 760, deviceScaleFactor: 1, mobile: false });
      await waitForUi(cdp, `window.innerWidth === 960`, "viewport narrowed to 960px");
      await waitForUi(
        cdp,
        `(() => { const r = document.querySelector('.learn-filter-clear')?.getBoundingClientRect(); return Boolean(r && r.width > 0 && r.right <= window.innerWidth); })()`,
        "filter chip and its clear button stay visible in a 960px window",
      );
      await clickCenter(cdp, `document.querySelector('.learn-filter-clear')`);
      await waitForUi(
        cdp,
        `document.querySelectorAll('.asset-card:not(.asset-card-virtual-placeholder)').length === 3 && !document.querySelector('.learn-filter-chip')`,
        "gallery returns to 3 cards after clearing entry filter",
      );
    } finally {
      await cdp.send("Emulation.clearDeviceMetricsOverride", {});
      await waitForUi(cdp, `window.innerWidth === ${Number(fullWidth)}`, "viewport restored after the 960px check");
    }

    // Click the learning log row -> filter chip shows 只看 ... 学的 3 张.
    await clickCenter(cdp, `document.querySelector('.learn-log-clickable')`);
    await waitForUi(
      cdp,
      `Boolean(document.querySelector('.learn-filter-chip')) && document.querySelectorAll('.asset-card:not(.asset-card-virtual-placeholder)').length === 3`,
      "run filter chip active with 3 cards",
    );
    const runChipText = await cdp.evaluate(`document.querySelector('.learn-filter-chip')?.textContent?.trim() || ''`);
    if (!runChipText.includes("学的 3 张")) {
      throw new Error(`unexpected run filter chip text: ${runChipText}`);
    }
    await clickCenter(cdp, `document.querySelector('.learn-filter-clear')`);
    await waitForUi(cdp, `!document.querySelector('.learn-filter-chip')`, "run filter chip cleared");

    // ── Step 4: Edit one entry -> auto-locks -> rebuild guide -> locked preserved, unlocked updated ──
    const lockedEditText = "手动锁定的构图规则（464测试）";
    const compositionEntryId = await cdp.evaluate(`(() => {
      const group = Array.from(document.querySelectorAll('.learn-guide-group'))
        .find((g) => g.querySelector('.learn-guide-section-label')?.textContent.trim() === '构图和镜头');
      return group?.querySelector('.learn-guide-entry')?.getAttribute('data-guide-entry-id') || '';
    })()`);
    if (!compositionEntryId) throw new Error("composition guide entry not found");

    await clickCenter(
      cdp,
      `document.querySelector('[data-guide-entry-id="${compositionEntryId}"] .learn-guide-text')`,
    );
    await waitForUi(
      cdp,
      `Boolean(document.querySelector('[data-guide-entry-id="${compositionEntryId}"] .learn-guide-textarea'))`,
      "inline textarea open",
    );
    await cdp.evaluate(`(() => {
      const ta = document.querySelector('[data-guide-entry-id="${compositionEntryId}"] .learn-guide-textarea');
      ta.focus();
      ta.select();
    })()`);
    await cdp.send("Input.insertText", { text: lockedEditText });
    await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
    await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });

    await waitForUi(
      cdp,
      `Boolean(document.querySelector('[data-guide-entry-id="${compositionEntryId}"] .learn-guide-lock.locked'))`,
      "edited entry auto-locked",
    );
    await waitForUi(
      cdp,
      `Boolean(document.querySelector('.learn-footer-btn') && document.querySelector('.learn-footer-btn').textContent.includes('重新整理手册（约'))`,
      "footer shows 重新整理手册（约 ...）",
    );

    // Click 重新整理手册 -> confirm -> wait for v2 text on unlocked lighting entry.
    await clickCenter(cdp, `document.querySelector('.learn-footer-btn')`);
    await waitForUi(cdp, `Boolean(document.querySelector('dialog.ui-dialog[open]'))`, "rebuild confirm opens");
    await clickCenter(
      cdp,
      `Array.from(document.querySelectorAll('dialog.ui-dialog[open] .ui-dialog-actions button')).find((b) => b.textContent.trim() === '重新整理')`,
    );
    await waitForUi(
      cdp,
      `document.querySelectorAll('.learn-log-row').length === 3 && Array.from(document.querySelectorAll('.learn-guide-text')).some((el) => el.textContent.includes('第二版光线总结'))`,
      "rebuild finishes with 3 log rows and v2 unlocked text",
      30000,
    );
    const lockedAfterRebuild = await cdp.evaluate(
      `document.querySelector('[data-guide-entry-id="${compositionEntryId}"] .learn-guide-text')?.textContent?.trim() || ''`,
    );
    if (lockedAfterRebuild !== lockedEditText) {
      throw new Error(`locked entry changed after rebuild: ${JSON.stringify(lockedAfterRebuild)} !== ${JSON.stringify(lockedEditText)}`);
    }

    // ── Step 5: Revert latest run -> unlocked lighting entry returns to v1 text ──
    await waitForUi(cdp, `Boolean(document.querySelector('.learn-log-revert'))`, "revert button visible");
    await clickCenter(cdp, `document.querySelector('.learn-log-revert')`);
    await waitForUi(cdp, `Boolean(document.querySelector('dialog.ui-dialog[open]'))`, "revert confirm dialog opens");
    await clickCenter(
      cdp,
      `Array.from(document.querySelectorAll('dialog.ui-dialog[open] .ui-dialog-actions button')).find((b) => b.textContent.trim() === '撤回')`,
    );
    await waitForUi(
      cdp,
      `Array.from(document.querySelectorAll('.learn-guide-text')).some((el) => el.textContent.includes('第一版光线总结'))`,
      "unlocked entry reverted back to v1 text",
    );

    // ── Step 6: Add 6 more images -> pause stops at 4 requests -> wait 3s -> resume remaining 2 ──
    const sixIds = [];
    for (let i = 0; i < 6; i += 1) {
      const id = await stageAndCreateAsset(ctx, origin, `lg-batch-${i + 1}.png`, [40 + i * 20, 90, 160], `batch poster ${i + 1}`);
      sixIds.push(id);
    }
    await ctx.api(origin, "POST", `/api/learning-libraries/${encodeURIComponent(libraryId)}/members`, {
      projectId: "default",
      assetIds: sixIds,
    });
    await waitForPendingCount(ctx, origin, libraryId, 6);

    await waitForUi(
      cdp,
      `Boolean(document.querySelector('.learn-library-title')?.textContent?.includes('6 张未学习'))`,
      "top bar shows 6 张未学习",
      20000,
    );
    await ensureGuideTabActive(cdp);
    await waitForUi(
      cdp,
      `Boolean(document.querySelector('.learn-footer-btn')?.textContent?.includes('学新加的 6 张'))`,
      "footer shows 学新加的 6 张",
      20000,
    );

    fakeClaude.state.analyzeCount = 0;
    fakeClaude.state.mode = "slow";
    fakeClaude.state.analyzeDelayMs = 2000;

    await clickCenter(cdp, `document.querySelector('.learn-footer-btn')`);
    await waitForUi(cdp, `Boolean(document.querySelector('dialog.ui-dialog[open]'))`, "learn-6 confirm opens");
    await clickCenter(
      cdp,
      `Array.from(document.querySelectorAll('dialog.ui-dialog[open] .ui-dialog-actions button')).find((b) => b.textContent.trim() === '开始学习')`,
    );
    await waitForUi(
      cdp,
      `Boolean(document.querySelector('.learn-footer-progress-row .learn-footer-link'))`,
      "progress + pause button appear",
    );
    // Click 暂停 immediately.
    await clickCenter(cdp, `document.querySelector('.learn-footer-progress-row .learn-footer-link')`);
    await waitForUi(
      cdp,
      `Boolean(document.querySelector('.learn-footer-status')?.textContent?.includes('正在暂停'))`,
      "shows 正在暂停…",
    );
    await waitForUi(
      cdp,
      `Boolean(document.querySelector('.learn-footer-reason')?.textContent?.includes('已暂停'))`,
      "transitions to 已暂停",
      20000,
    );

    const analyzeCountAtPause = fakeClaude.state.analyzeCount;
    console.log(`[e2e] learning-guide pause-check: analyzeCountAtPause=${analyzeCountAtPause}`);
    if (analyzeCountAtPause !== 4) {
      throw new Error(`expected analyzeCount at pause to be 4 (concurrency 4), got ${analyzeCountAtPause}`);
    }
    await sleep(3000);
    const analyzeCountAfter3s = fakeClaude.state.analyzeCount;
    console.log(`[e2e] learning-guide pause-check: analyzeCountAfter3s=${analyzeCountAfter3s}`);
    if (analyzeCountAfter3s !== 4) {
      throw new Error(`analyzeCount increased while paused: ${analyzeCountAfter3s}`);
    }

    // Resume the remaining 2 images.
    fakeClaude.state.mode = "fast";
    fakeClaude.state.analyzeDelayMs = 150;
    await waitForUi(
      cdp,
      `Boolean(document.querySelector('.learn-footer-paused-actions .learn-footer-btn')?.textContent?.includes('继续（约'))`,
      "resume button ready",
    );
    await clickCenter(cdp, `document.querySelector('.learn-footer-paused-actions .learn-footer-btn')`);
    await waitForUi(cdp, `Boolean(document.querySelector('dialog.ui-dialog[open]'))`, "resume confirm opens");
    const resumeConfirmText = await cdp.evaluate(`document.querySelector('dialog.ui-dialog[open]').textContent`);
    if (!resumeConfirmText.includes("剩下的 2 张")) {
      throw new Error(`resume confirm dialog missing 剩下的 2 张: ${resumeConfirmText}`);
    }
    await clickCenter(
      cdp,
      `Array.from(document.querySelectorAll('dialog.ui-dialog[open] .ui-dialog-actions button')).find((b) => b.textContent.trim() === '继续')`,
    );
    await waitForUi(
      cdp,
      `Boolean(document.querySelector('.learn-footer-btn')?.textContent?.includes('重新整理手册')) && !document.querySelector('.learn-library-title')?.textContent?.includes('未学习')`,
      "resumed run finishes and all 9 images are learned",
      30000,
    );

    // ── Step 7: 401 auth pause -> open AI settings -> close -> discard -> back to 学新加的 1 张 ──
    fakeClaude.state.mode = "401";
    const extraId = await stageAndCreateAsset(ctx, origin, "lg-401-1.png", [180, 72, 92], "auth failure image");
    await ctx.api(origin, "POST", `/api/learning-libraries/${encodeURIComponent(libraryId)}/members`, {
      projectId: "default",
      assetIds: [extraId],
    });
    await waitForPendingCount(ctx, origin, libraryId, 1);
    await waitForUi(
      cdp,
      `Boolean(document.querySelector('.learn-library-title')?.textContent?.includes('1 张未学习'))`,
      "top bar shows 1 张未学习",
      20000,
    );
    await ensureGuideTabActive(cdp);
    await waitForUi(
      cdp,
      `Boolean(document.querySelector('.learn-footer-btn')?.textContent?.includes('学新加的 1 张'))`,
      "footer shows 学新加的 1 张",
      20000,
    );
    await clickCenter(cdp, `document.querySelector('.learn-footer-btn')`);
    await waitForUi(cdp, `Boolean(document.querySelector('dialog.ui-dialog[open]'))`, "learn-1 confirm opens");
    await clickCenter(
      cdp,
      `Array.from(document.querySelectorAll('dialog.ui-dialog[open] .ui-dialog-actions button')).find((b) => b.textContent.trim() === '开始学习')`,
    );
    await waitForUi(
      cdp,
      `Boolean(document.querySelector('.learn-footer-reason')?.textContent?.includes('Claude 拒绝了密钥，请到 AI 设置检查'))`,
      "401 auth pause reason shown",
      20000,
    );
    // Click 打开 AI 设置 -> opens Settings modal on AI page.
    await clickCenter(
      cdp,
      `Array.from(document.querySelectorAll('.learn-library-footer .learn-footer-link')).find((b) => b.textContent.trim() === '打开 AI 设置')`,
    );
    await waitForUi(
      cdp,
      `Boolean(document.querySelector('.settings-modal')) && Boolean(document.querySelector('.settings-modal .ai-uses'))`,
      "Settings opens directly on AI tab",
    );
    await clickCenter(cdp, `document.querySelector('.settings-modal .modal-close')`);
    await waitForUi(cdp, `!document.querySelector('.settings-modal')`, "Settings closes");

    // Discard run -> back to 学新加的 1 张.
    await clickCenter(
      cdp,
      `Array.from(document.querySelectorAll('.learn-library-footer .learn-footer-link')).find((b) => b.textContent.trim() === '放弃这次学习')`,
    );
    await waitForUi(cdp, `Boolean(document.querySelector('dialog.ui-dialog[open]'))`, "abandon confirm opens");
    await clickCenter(
      cdp,
      `Array.from(document.querySelectorAll('dialog.ui-dialog[open] .ui-dialog-actions button')).find((b) => b.textContent.trim() === '放弃')`,
    );
    await waitForUi(
      cdp,
      `Boolean(document.querySelector('.learn-footer-btn')?.textContent?.includes('学新加的 1 张'))`,
      "after discard returns to 学新加的 1 张",
      20000,
    );

    // ── Step 7b (task 476): set analysis effort=high, summary effort=low -> confirm dialog & fake Claude requests reflect both ──
    fakeClaude.state.mode = "fast";
    fakeClaude.state.analyzeDelayMs = 0;
    await clickCenter(cdp, `document.querySelector('.user-button')`);
    await waitForUi(cdp, `Boolean(document.querySelector('.settings-modal'))`, "settings modal open for effort");
    await clickCenter(
      cdp,
      `Array.from(document.querySelectorAll('.settings-nav button')).find((b) => b.textContent.trim() === 'AI')`,
    );
    await waitForUi(
      cdp,
      `Boolean(document.querySelector('.ai-use-row[data-role="analysis"] .ai-effort-group .toolbar-select')) && Boolean(document.querySelector('.ai-use-row[data-role="summary"] .ai-effort-group .toolbar-select'))`,
      "effort selects visible in AI settings",
    );
    // 逐张分析设成「高」。
    await clickCenter(cdp, `document.querySelector('.ai-use-row[data-role="analysis"] .ai-effort-group .toolbar-select')`);
    await waitForUi(
      cdp,
      `Array.from(document.querySelectorAll('.toolbar-select-menu .toolbar-select-option')).some((el) => el.querySelector('.option-label')?.textContent.trim() === '高')`,
      "analysis high effort option",
    );
    await clickCenter(
      cdp,
      `Array.from(document.querySelectorAll('.toolbar-select-menu .toolbar-select-option')).find((el) => el.querySelector('.option-label')?.textContent.trim() === '高')`,
    );
    await waitForUi(
      cdp,
      `document.querySelector('.ai-use-row[data-role="analysis"] .ai-effort-group .toolbar-select > span')?.textContent?.trim() === '推理强度 高'`,
      "analysis effort switched to 高",
    );
    // 汇总手册设成「低」。
    await clickCenter(cdp, `document.querySelector('.ai-use-row[data-role="summary"] .ai-effort-group .toolbar-select')`);
    await waitForUi(
      cdp,
      `Array.from(document.querySelectorAll('.toolbar-select-menu .toolbar-select-option')).some((el) => el.querySelector('.option-label')?.textContent.trim() === '低')`,
      "summary low effort option",
    );
    await clickCenter(
      cdp,
      `Array.from(document.querySelectorAll('.toolbar-select-menu .toolbar-select-option')).find((el) => el.querySelector('.option-label')?.textContent.trim() === '低')`,
    );
    await waitForUi(
      cdp,
      `document.querySelector('.ai-use-row[data-role="summary"] .ai-effort-group .toolbar-select > span')?.textContent?.trim() === '推理强度 低'`,
      "summary effort switched to 低",
    );
    await clickCenter(cdp, `document.querySelector('.settings-modal .modal-close')`);
    await waitForUi(cdp, `!document.querySelector('.settings-modal')`, "settings closed after effort update");

    const reqBeforeEffortRun = fakeClaude.state.requests.length;
    await ensureGuideTabActive(cdp);
    await waitForUi(
      cdp,
      `Boolean(document.querySelector('.learn-footer-btn')?.textContent?.includes('学新加的 1 张'))`,
      "footer ready for effort run",
      20000,
    );
    await clickCenter(cdp, `document.querySelector('.learn-footer-btn')`);
    await waitForUi(cdp, `Boolean(document.querySelector('dialog.ui-dialog[open]'))`, "effort run confirm dialog opens");
    const effortConfirmText = await cdp.evaluate(`document.querySelector('dialog.ui-dialog[open]').textContent`);
    if (!effortConfirmText.includes("（高）") || !effortConfirmText.includes("（低）")) {
      throw new Error(`confirm dialog missing effort labels (高)/(低): ${effortConfirmText}`);
    }
    await clickCenter(
      cdp,
      `Array.from(document.querySelectorAll('dialog.ui-dialog[open] .ui-dialog-actions button')).find((b) => b.textContent.trim() === '开始学习')`,
    );
    await waitForUi(
      cdp,
      `Boolean(document.querySelector('.learn-footer-btn')?.textContent?.includes('重新整理手册')) && !document.querySelector('.learn-library-title')?.textContent?.includes('未学习')`,
      "effort run completes",
      30000,
    );
    const effortRunRequests = fakeClaude.state.requests.slice(reqBeforeEffortRun);
    const analyzeEffortReqs = effortRunRequests.filter((r) => r.kind === "analyze");
    const summaryEffortReqs = effortRunRequests.filter((r) => r.kind === "summarize");
    if (analyzeEffortReqs.length < 1 || !analyzeEffortReqs.every((r) => r.effort === "high")) {
      throw new Error(`expected analyze requests with effort=high, got ${JSON.stringify(effortRunRequests)}`);
    }
    if (summaryEffortReqs.length < 1 || !summaryEffortReqs.every((r) => r.effort === "low")) {
      throw new Error(`expected summarize requests with effort=low, got ${JSON.stringify(effortRunRequests)}`);
    }

    // ── Step 7c (11-29): OpenAI-format custom service learns once via Chat Completions ──
    const openAiLogRowsBefore = await cdp.evaluate(`document.querySelectorAll('.learn-log-row').length`);
    await clickCenter(cdp, `document.querySelector('.user-button')`);
    await waitForUi(cdp, `Boolean(document.querySelector('.settings-modal'))`, "settings modal open for OpenAI service");
    await clickCenter(
      cdp,
      `Array.from(document.querySelectorAll('.settings-nav button')).find((b) => b.textContent.trim() === 'AI')`,
    );
    await waitForUi(
      cdp,
      `Boolean(document.querySelector('.settings-modal .ai-uses')) && (Boolean(document.querySelector('.ai-add-select .toolbar-select')) || Array.from(document.querySelectorAll('.ai-quick-add .settings-action-btn')).some((el) => el.textContent.includes('其它服务')))`,
      "AI settings with add-service trigger for OpenAI",
    );
    const hasHeaderAdd2 = await cdp.evaluate(`Boolean(document.querySelector('.ai-add-select .toolbar-select'))`);
    if (hasHeaderAdd2) {
      await clickCenter(cdp, `document.querySelector('.ai-add-select .toolbar-select')`);
      await waitForUi(
        cdp,
        `Array.from(document.querySelectorAll('.toolbar-select-menu .toolbar-select-option')).some((el) => el.textContent.includes('其它服务'))`,
        "other-service menu option (openai)",
      );
      await clickCenter(
        cdp,
        `Array.from(document.querySelectorAll('.toolbar-select-menu .toolbar-select-option')).find((el) => el.textContent.includes('其它服务'))`,
      );
    } else {
      await clickCenter(
        cdp,
        `Array.from(document.querySelectorAll('.ai-quick-add .settings-action-btn')).find((el) => el.textContent.includes('其它服务'))`,
      );
    }
    await waitForUi(cdp, `Boolean(document.querySelector('.ai-add-form'))`, "add OpenAI service form open");
    await clickCenter(cdp, `document.querySelector('.ai-add-form input.ai-text-input')`);
    await cdp.send("Input.insertText", { text: FAKE_OPENAI_SERVICE_NAME });
    await clickCenter(
      cdp,
      `Array.from(document.querySelectorAll('.ai-add-form .segmented button')).find((b) => b.textContent.includes('OpenAI 格式'))`,
    );
    await clickCenter(cdp, `document.querySelector('.ai-add-form input[type="url"]')`);
    await cdp.send("Input.insertText", { text: `${fakeOpenAi.url}/v1` });
    await clickCenter(
      cdp,
      `Array.from(document.querySelectorAll('.ai-add-actions .settings-action-btn')).find((b) => b.textContent.trim() === '添加')`,
    );
    await waitForUi(cdp, `!document.querySelector('.ai-add-form')`, "add OpenAI service form closed");
    await waitForUi(
      cdp,
      `Boolean(document.querySelector('.ai-service-row.editing[data-service-id] .ai-key-input'))`,
      "OpenAI service row in edit mode",
    );
    const openAiServiceId = await cdp.evaluate(
      `document.querySelector('.ai-service-row.editing[data-service-id]')?.getAttribute('data-service-id') || ''`,
    );
    if (!openAiServiceId) throw new Error("OpenAI service row missing data-service-id");
    await clickCenter(cdp, `document.querySelector('.ai-service-row.editing .ai-key-input')`);
    await cdp.send("Input.insertText", { text: FAKE_OPENAI_KEY });
    await clickCenter(
      cdp,
      `Array.from(document.querySelectorAll('.ai-service-row.editing .settings-action-btn')).find((b) => b.textContent.trim() === '保存')`,
    );
    await waitForUi(
      cdp,
      `document.querySelector('.ai-service-row[data-service-id="${openAiServiceId}"] .ai-status-line')?.textContent?.includes('连接正常') && !document.querySelector('.ai-service-row[data-service-id="${openAiServiceId}"] .ai-key-input')`,
      "OpenAI service key saved and auto-test ok",
    );

    // 逐张分析换到这家的表外模型（连带把汇总换成这一家），汇总再确认是同一个模型。
    const pickModel = async (role, label) => {
      await clickCenter(cdp, `document.querySelector('.ai-use-row[data-role="${role}"] .ai-use-model .toolbar-select')`);
      await waitForUi(
        cdp,
        `Array.from(document.querySelectorAll('.toolbar-select-menu .toolbar-select-option')).some((el) => el.querySelector('.option-label')?.textContent.trim() === '${label}')`,
        `${role} menu lists ${label}`,
      );
      await clickCenter(
        cdp,
        `Array.from(document.querySelectorAll('.toolbar-select-menu .toolbar-select-option')).find((el) => el.querySelector('.option-label')?.textContent.trim() === '${label}')`,
      );
      await waitForUi(
        cdp,
        `(document.querySelector('.ai-use-row[data-role="${role}"] .ai-use-model .toolbar-select > span')?.textContent || '').includes('${label}')`,
        `${role} switched to ${label}`,
      );
    };
    await pickModel("analysis", FAKE_OPENAI_MODEL);
    const summaryShowsModel = await cdp.evaluate(
      `(document.querySelector('.ai-use-row[data-role="summary"] .ai-use-model .toolbar-select > span')?.textContent || '').includes('${FAKE_OPENAI_MODEL}')`,
    );
    if (!summaryShowsModel) await pickModel("summary", FAKE_OPENAI_MODEL);
    const openAiRows = await cdp.evaluate(`({
      analysisNote: document.querySelector('.ai-use-row[data-role="analysis"] .ai-note')?.textContent?.trim() || '',
      analysisEffort: document.querySelectorAll('.ai-use-row[data-role="analysis"] .ai-effort-group').length,
      summaryEffort: document.querySelectorAll('.ai-use-row[data-role="summary"] .ai-effort-group').length,
      summaryText: document.querySelector('.ai-use-row[data-role="summary"] .ai-use-model .toolbar-select > span')?.textContent || '',
    })`);
    if (!openAiRows.analysisNote.includes("不在单价表里") || !openAiRows.analysisNote.includes("最贵一档") || openAiRows.analysisNote.includes("不支持")) {
      throw new Error(`OpenAI analysis row should show the unknown-price note only: ${JSON.stringify(openAiRows)}`);
    }
    if (openAiRows.analysisEffort !== 0 || openAiRows.summaryEffort !== 0 || !openAiRows.summaryText.includes(FAKE_OPENAI_MODEL)) {
      throw new Error(`OpenAI learning rows should have no effort select and summary on ${FAKE_OPENAI_MODEL}: ${JSON.stringify(openAiRows)}`);
    }
    await clickCenter(cdp, `document.querySelector('.settings-modal .modal-close')`);
    await waitForUi(cdp, `!document.querySelector('.settings-modal')`, "settings closed after OpenAI switch");

    // 学习库里再加 2 张图，用这家学一次。
    const openAiIds = [];
    for (let i = 0; i < 2; i += 1) {
      openAiIds.push(await stageAndCreateAsset(ctx, origin, `lg-openai-${i + 1}.png`, [150 + i * 30, 110, 60], `openai poster ${i + 1}`));
    }
    await ctx.api(origin, "POST", `/api/learning-libraries/${encodeURIComponent(libraryId)}/members`, {
      projectId: "default",
      assetIds: openAiIds,
    });
    await waitForPendingCount(ctx, origin, libraryId, 2);
    await ensureGuideTabActive(cdp);
    await waitForUi(
      cdp,
      `Boolean(document.querySelector('.learn-footer-btn')?.textContent?.includes('学新加的 2 张'))`,
      "footer shows 学新加的 2 张",
      20000,
    );
    await clickCenter(cdp, `document.querySelector('.learn-footer-btn')`);
    await waitForUi(cdp, `Boolean(document.querySelector('dialog.ui-dialog[open]'))`, "OpenAI learn confirm opens");
    const openAiConfirm = await cdp.evaluate(`document.querySelector('dialog.ui-dialog[open]').textContent`);
    if (!openAiConfirm.includes(FAKE_OPENAI_SERVICE_NAME) || !openAiConfirm.includes(FAKE_OPENAI_MODEL)) {
      throw new Error(`OpenAI confirm dialog missing service or model name: ${openAiConfirm}`);
    }
    if (openAiConfirm.includes(`${FAKE_OPENAI_MODEL}（`) || openAiConfirm.includes(`${FAKE_OPENAI_MODEL}(`)) {
      throw new Error(`OpenAI confirm dialog should not append an effort bracket to the model name: ${openAiConfirm}`);
    }
    const reqBeforeOpenAi = fakeOpenAi.state.requests.length;
    await clickCenter(
      cdp,
      `Array.from(document.querySelectorAll('dialog.ui-dialog[open] .ui-dialog-actions button')).find((b) => b.textContent.trim() === '开始学习')`,
    );
    await waitForUi(
      cdp,
      `Boolean(document.querySelector('.learn-footer-btn')?.textContent?.includes('重新整理手册')) && !document.querySelector('.learn-library-title')?.textContent?.includes('未学习') && document.querySelectorAll('.learn-log-row').length === ${Number(openAiLogRowsBefore) + 1}`,
      "OpenAI learn completes with one more log row",
      30000,
    );
    const openAiRequests = fakeOpenAi.state.requests.slice(reqBeforeOpenAi);
    const openAiAnalyze = openAiRequests.filter((r) => r.kind === "analyze");
    const openAiSummary = openAiRequests.filter((r) => r.kind === "summarize");
    if (openAiAnalyze.length !== 2) {
      throw new Error(`expected 2 OpenAI analyze requests, got ${JSON.stringify(openAiRequests)}`);
    }
    if (openAiSummary.length < 1) {
      throw new Error(`expected at least 1 OpenAI summarize request, got ${JSON.stringify(openAiRequests)}`);
    }
    for (const r of openAiAnalyze) {
      if (r.model !== FAKE_OPENAI_MODEL) throw new Error(`analyze request used model ${r.model}`);
      if (r.responseFormatType !== "json_schema" || r.strict !== true) {
        throw new Error(`analyze request should use strict json_schema: ${JSON.stringify(r)}`);
      }
      if (!r.imageUrlIsDataUrl) throw new Error(`analyze request image is not a data:image base64 URL: ${JSON.stringify(r)}`);
    }
    for (const r of openAiRequests) {
      if (r.reasoningEffort !== "") throw new Error(`off-table model must not send reasoning_effort: ${JSON.stringify(r)}`);
      if (r.authorization !== `Bearer ${FAKE_OPENAI_KEY}`) throw new Error(`unexpected Authorization on OpenAI request: ${JSON.stringify(r)}`);
    }

    // ── Step 8: Raw byte scan for fake key across libraryDir and userDataDir (except ai-credentials.json) ──
    const leaked = [
      ...(await scanDirectoryForSecret(ctx.libraryDir, [FAKE_KEY, FAKE_KEY_BODY, FAKE_OPENAI_KEY, FAKE_OPENAI_KEY_BODY], new Set())),
      ...(await scanDirectoryForSecret(ctx.userDataDir, [FAKE_KEY, FAKE_KEY_BODY, FAKE_OPENAI_KEY, FAKE_OPENAI_KEY_BODY], new Set(["ai-credentials.json"]))),
    ];
    if (leaked.length > 0) {
      throw new Error(`fake keys leaked into files: ${JSON.stringify(leaked)}`);
    }

    return {
      ok: true,
      analyzeCountAtPause,
      analyzeCountAfter3s,
      totalSummaryCalls: fakeClaude.state.summaryCount,
      openAiAnalyzeRequests: openAiAnalyze.length,
      openAiSummaryRequests: openAiSummary.length,
      leakedFiles: 0,
    };
  } finally {
    if (cdp) cdp.close();
    try {
      const childPid = Number((await readFile(pidFile, "utf8")).trim());
      if (Number.isInteger(childPid) && childPid > 1) process.kill(childPid, "SIGTERM");
    } catch {}
    if (waiter.exitCode === null) waiter.kill("SIGTERM");
    await fakeClaude.close();
    await fakeOpenAi.close();
    await rm(guiRoot, { recursive: true, force: true }).catch(() => {});
  }
}

async function ensureGuideTabActive(cdp) {
  const isGuide = await cdp.evaluate(
    `Array.from(document.querySelectorAll('.learn-library-tabs button')).find((b) => b.textContent.trim() === '手册')?.getAttribute('aria-selected') === 'true'`,
  );
  if (!isGuide) {
    await clickCenter(
      cdp,
      `Array.from(document.querySelectorAll('.learn-library-tabs button')).find((b) => b.textContent.trim() === '手册')`,
    );
  }
  await waitForUi(cdp, `Boolean(document.querySelector('.learn-library-panel'))`, "guide panel mounted");
}

async function stageAndCreateAsset(ctx, origin, fileName, rgb, prompt) {
  const pngPath = await ctx.makePng(fileName, rgb, { width: 120, height: 160 });
  const staged = await fetch(`${origin}/api/import/stage`, {
    method: "POST",
    headers: {
      "content-type": "image/png",
      "x-mosa-file-name": encodeURIComponent(fileName),
      "x-mosa-client-token": ctx.token,
    },
    body: await readFile(pngPath),
  });
  if (!staged.ok) throw new Error(`stage failed (${staged.status}) for ${fileName}`);
  const { path } = await staged.json();
  const created = await ctx.api(origin, "POST", "/api/assets/create", {
    projectId: "default",
    imagePath: path,
    prompt,
  });
  return created.asset.id;
}

async function waitForPendingCount(ctx, origin, libraryId, expectedPending, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const state = await ctx.api(origin, "GET", `/api/learning-libraries/${encodeURIComponent(libraryId)}/learning?project=default`);
    if (state?.counts?.pending === expectedPending) return state;
    await sleep(150);
  }
  throw new Error(`timeout waiting for pending count ${expectedPending}`);
}

async function scanDirectoryForSecret(dir, needles, skipNames) {
  const hits = [];
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      hits.push(...(await scanDirectoryForSecret(full, needles, skipNames)));
    } else if (entry.isFile()) {
      if (skipNames.has(entry.name)) continue;
      const bytes = await readFile(full).catch(() => null);
      if (!bytes) continue;
      for (const needle of needles) {
        if (bytes.includes(Buffer.from(needle, "utf8"))) {
          hits.push(full);
          break;
        }
      }
    }
  }
  return hits;
}

function startFakeClaudeServer() {
  const state = {
    mode: "fast",
    analyzeDelayMs: 0,
    analyzeCount: 0,
    summaryCount: 0,
    totalRequests: 0,
    requests: [],
  };

  const server = createServer(async (req, res) => {
    const parsedUrl = new URL(req.url || "/", "http://127.0.0.1");
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const rawBody = Buffer.concat(chunks).toString("utf8");
    let body = null;
    try { body = rawBody ? JSON.parse(rawBody) : null; } catch { body = null; }

    if (req.method === "GET" && parsedUrl.pathname === "/v1/models") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: [{ id: "claude-haiku-5-5" }, { id: "claude-sonnet-5-5" }] }));
      return;
    }

    if (req.method === "POST" && parsedUrl.pathname === "/v1/messages") {
      state.totalRequests += 1;
      if (state.mode === "401") {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({
          type: "error",
          error: { type: "authentication_error", message: "invalid api key" },
        }));
        return;
      }

      const content = Array.isArray(body?.messages?.[0]?.content) ? body.messages[0].content : [];
      const hasImage = content.some((block) => block && block.type === "image");
      state.requests.push({
        kind: hasImage ? "analyze" : "summarize",
        model: body?.model || "",
        effort: body?.output_config?.effort || "",
      });

      if (hasImage) {
        state.analyzeCount += 1;
        const delay = state.mode === "slow" ? 2000 : state.analyzeDelayMs;
        if (delay > 0) await sleep(delay);
        const note = {
          subject: "冷蓝系人像海报",
          style_keywords: ["冷蓝", "高对比", "电影感"],
          palette: [
            { hex: "#1B3A5C", role: "main", name: "深海蓝" },
            { hex: "#D6ECFF", role: "accent", name: "冰白高光" },
          ],
          composition: "竖版人物居中偏下，上方留白",
          camera: "中景平视",
          lighting: "冷色逆光加清晰轮廓光",
          material: "光泽金属与薄雾反射",
          character: "单人主体正面凝视",
          mood_keywords: ["克制", "冷静"],
          prompt_techniques: ["cold rim lighting", "clean silhouette"],
          has_text: false,
        };
        if (body?.stream === true) {
          const noteText = JSON.stringify(note);
          const events = [
            {
              type: "message_start",
              message: {
                id: `msg_ana_${state.analyzeCount}`,
                type: "message",
                role: "assistant",
                model: body?.model || "claude-haiku-5-5",
                content: [],
                stop_reason: null,
                usage: { input_tokens: 1800, output_tokens: 0 },
              },
            },
            { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
            { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: noteText } },
            { type: "content_block_stop", index: 0 },
            { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 450 } },
            { type: "message_stop" },
          ];
          const sse = events.map((ev) => `event: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`).join("");
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.end(sse);
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({
          id: `msg_ana_${state.analyzeCount}`,
          type: "message",
          role: "assistant",
          model: body?.model || "claude-haiku-5-5",
          content: [
            { type: "thinking", thinking: "inspecting composition and palette" },
            { type: "text", text: JSON.stringify(note) },
          ],
          stop_reason: "end_turn",
          usage: { input_tokens: 1800, output_tokens: 450 },
        }));
        return;
      }

      // Summary call (SSE stream).
      state.summaryCount += 1;
      const userText = typeof body?.messages?.[0]?.content === "string"
        ? body.messages[0].content
        : content.map((b) => b?.text || "").join("\n");
      const refs = [...new Set([...userText.matchAll(/#(\d+)\b/g)].map((m) => Number(m[1])).filter((n) => n >= 1))];
      const allRefs = refs.length ? refs : [1];
      const subsetRefs = allRefs.length >= 2 ? allRefs.slice(0, 2) : allRefs;
      const version = state.summaryCount;

      const guide = {
        entries: [
          {
            section: "positioning",
            text: version === 1 ? "冷蓝暗调的电影感人像海报风格" : "冷蓝暗调与金属高光结合的视觉风格（第二版）",
            swatches: [],
            sources: allRefs,
          },
          {
            section: "palette",
            text: version === 1 ? "深蓝打底配合冰白高光，整体保持克制偏暗。" : "第二版配色总结：深蓝主调加青白轮廓高光。",
            swatches: [
              { hex: "#1B3A5C", name: "深海蓝" },
              { hex: "#D6ECFF", name: "冰白高光" },
              { hex: "#0E1624", name: "夜色底" },
            ],
            sources: subsetRefs,
          },
          {
            section: "composition",
            text: version === 1 ? "竖版主体居中偏下，画面顶部保留呼吸空间。" : "第二版构图总结：中景竖幅居中，顶部预留标题区。",
            swatches: [],
            sources: allRefs,
          },
          {
            section: "lighting",
            text: version === 1 ? "第一版光线总结：冷色逆光勾勒肩线轮廓，暗部保留细节。" : "第二版光线总结：强化冰蓝边缘光与薄雾体积感。",
            swatches: [],
            sources: allRefs,
          },
        ],
      };

      const textPayload = JSON.stringify(guide);
      const events = [
        {
          type: "message_start",
          message: {
            id: `msg_sum_${version}`,
            type: "message",
            role: "assistant",
            model: body?.model || "claude-sonnet-5-5",
            content: [],
            stop_reason: null,
            usage: { input_tokens: 2400, output_tokens: 0 },
          },
        },
        { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
        { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: textPayload } },
        { type: "content_block_stop", index: 0 },
        { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 900 } },
        { type: "message_stop" },
      ];
      const sse = events.map((ev) => `event: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`).join("");
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(sse);
      return;
    }

    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "not found" }));
  });

  return new Promise((resolveServer) => {
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      resolveServer({
        port,
        url: `http://127.0.0.1:${port}`,
        state,
        close: () => new Promise((resolveClose) => server.close(() => resolveClose())),
      });
    });
  });
}

// 假 OpenAI 服务（Chat Completions，只监听本机）：地址按「到 /v1 这层」的自定义服务拼
// /v1/models 和 /v1/chat/completions；返回的笔记和手册同假 Claude，能过学习结构校验。
function startFakeOpenAiServer() {
  const state = { summaryCount: 0, analyzeCount: 0, requests: [] };
  const note = {
    subject: "暖橙系静物海报",
    style_keywords: ["暖橙", "柔光", "胶片感"],
    palette: [
      { hex: "#C8742B", role: "main", name: "焦糖橙" },
      { hex: "#FFF1DC", role: "accent", name: "奶油白" },
    ],
    composition: "横版静物居中，四周留白",
    camera: "近景微俯",
    lighting: "暖色侧光配柔和阴影",
    material: "哑光陶瓷与粗麻布",
    character: "无人物，单件主体",
    mood_keywords: ["温和", "安静"],
    prompt_techniques: ["warm side lighting", "soft shadow"],
    has_text: false,
  };

  const server = createServer(async (req, res) => {
    const parsedUrl = new URL(req.url || "/", "http://127.0.0.1");
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const rawBody = Buffer.concat(chunks).toString("utf8");
    let body = null;
    try { body = rawBody ? JSON.parse(rawBody) : null; } catch { body = null; }

    if (req.method === "GET" && parsedUrl.pathname === "/v1/models") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: [{ id: FAKE_OPENAI_MODEL }] }));
      return;
    }

    if (req.method === "POST" && parsedUrl.pathname === "/v1/chat/completions") {
      const userContent = body?.messages?.[1]?.content;
      const imagePart = Array.isArray(userContent) ? userContent.find((part) => part?.type === "image_url") : null;
      const kind = imagePart ? "analyze" : "summarize";
      state.requests.push({
        kind,
        model: body?.model || "",
        authorization: String(req.headers.authorization || ""),
        responseFormatType: body?.response_format?.type || "",
        strict: body?.response_format?.json_schema?.strict,
        reasoningEffort: typeof body?.reasoning_effort === "string" ? body.reasoning_effort : "",
        stream: body?.stream === true,
        imageUrlIsDataUrl: /^data:image\/[a-z0-9.+-]+;base64,/i.test(String(imagePart?.image_url?.url || "")),
      });

      let text;
      let usage;
      if (kind === "analyze") {
        state.analyzeCount += 1;
        text = JSON.stringify(note);
        usage = { prompt_tokens: 1800, completion_tokens: 450 };
      } else {
        state.summaryCount += 1;
        const userText = typeof userContent === "string"
          ? userContent
          : Array.isArray(userContent) ? userContent.map((part) => part?.text || "").join("\n") : "";
        const refs = [...new Set([...userText.matchAll(/#(\d+)\b/g)].map((m) => Number(m[1])).filter((n) => n >= 1))];
        const allRefs = refs.length ? refs : [1];
        const subsetRefs = allRefs.length >= 2 ? allRefs.slice(0, 2) : allRefs;
        text = JSON.stringify({
          entries: [
            { section: "positioning", text: "冷蓝与暖橙并存的柔光视觉风格（OpenAI 版）", swatches: [], sources: allRefs },
            {
              section: "palette",
              text: "深蓝打底，辅以焦糖橙点缀。",
              swatches: [
                { hex: "#1B3A5C", name: "深海蓝" },
                { hex: "#C8742B", name: "焦糖橙" },
              ],
              sources: subsetRefs,
            },
            { section: "composition", text: "主体居中，四周保留呼吸空间。", swatches: [], sources: allRefs },
            { section: "lighting", text: "柔和侧光，阴影干净。", swatches: [], sources: allRefs },
          ],
        });
        usage = { prompt_tokens: 2400, completion_tokens: 900 };
      }

      if (body?.stream === true) {
        const events = [
          { choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }] },
          { choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
          { choices: [], usage },
        ];
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(`${events.map((ev) => `data: ${JSON.stringify(ev)}\n\n`).join("")}data: [DONE]\n\n`);
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        id: `chatcmpl_${state.requests.length}`,
        object: "chat.completion",
        model: body?.model || FAKE_OPENAI_MODEL,
        choices: [{ index: 0, message: { role: "assistant", content: text, refusal: null }, finish_reason: "stop" }],
        usage,
      }));
      return;
    }

    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { message: "not found" } }));
  });

  return new Promise((resolveServer) => {
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      resolveServer({
        port,
        url: `http://127.0.0.1:${port}`,
        state,
        close: () => new Promise((resolveClose) => server.close(() => resolveClose())),
      });
    });
  });
}

const LEARNING_GUIDE_SCENE = `(() => ({
  title: document.querySelector('.learn-library-title')?.textContent?.trim() || '',
  footer: document.querySelector('.learn-library-footer')?.textContent?.trim() || '',
  entries: document.querySelectorAll('[data-guide-entry-id]').length,
  logs: document.querySelectorAll('.learn-log-row').length,
  cards: document.querySelectorAll('.asset-card:not(.asset-card-virtual-placeholder)').length,
  dialog: document.querySelector('dialog.ui-dialog[open]')?.textContent?.trim() || '',
  toast: document.querySelector('.toast')?.textContent?.trim() || '',
}))()`;

async function waitForUi(cdp, expression, label, timeoutMs = 20000) {
  await waitForCdp(cdp, expression, label, { timeoutMs, scene: LEARNING_GUIDE_SCENE });
}

async function waitForHealthFile(filePath, timeoutMs = 60000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const health = JSON.parse(await readFile(filePath, "utf8"));
      if (health?.product === "mosa") return health;
    } catch {}
    await sleep(250);
  }
  throw new Error("desktop health file timeout");
}

function freePort() {
  return new Promise((resolvePort, rejectPort) => {
    const server = createServer();
    server.once("error", rejectPort);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close(() => resolvePort(address.port));
    });
  });
}

function sleep(ms) {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
}
