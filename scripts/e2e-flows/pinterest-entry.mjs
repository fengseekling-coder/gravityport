// GravityPort React UI flow: the sidebar Pinterest row opens the live
// Pinterest view (guide page while not connected) instead of filtering local
// assets; the workspace top bar stays in place while local-library search/grid
// and the inspector (before a Pin is selected) stay hidden, and Settings → 连接
// hosts the Pinterest connection card.
export const name = "pinterest-entry";
export const description = "Pinterest row -> guide page with shared top bar and a connect button, empty sidebar count slot, no local gallery search/inspector -> ⌘A+Delete touch nothing -> 打开设置 lands on 连接 with the connection card (last on the page, scrolled into view; 未连接 with a connect button) below the MCP card";

export async function run(ctx) {
  await ctx.prepare();
  const server = await ctx.startServer();
  try {
    for (const [file, color] of [["pin-entry-a.png", [74, 127, 181]], ["pin-entry-b.png", [181, 68, 74]]]) {
      await ctx.api(server.origin, "POST", "/api/assets/create", {
        projectId: "default", imagePath: await ctx.makePng(file, color), prompt: "pinterest entry seed",
      });
    }
    const result = await ctx.runInPage(server, pinterestEntrySource());
    const trash = (await ctx.api(server.origin, "GET", "/api/assets?project=default&trash=1&limit=250")).assets || [];
    if (trash.length) throw new Error(`gallery shortcuts reached hidden assets from the Pinterest view: ${trash.length} trashed`);
    return result;
  } finally {
    await server.stop();
  }
}

function pinterestEntrySource() {
  return `(async () => {
    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    async function waitFor(check, label, timeoutMs = 15000) {
      const deadline = Date.now() + timeoutMs;
      let stable = 0;
      while (Date.now() < deadline) {
        if (check()) { stable += 1; if (stable >= 2) return true; } else stable = 0;
        await sleep(100);
      }
      throw new Error('Timed out waiting for ' + label + ' | nav=' + activeNav() + ' | main=' + (document.querySelector('main')?.innerText || '').slice(0, 200));
    }
    const cards = () => document.querySelectorAll('.asset-card').length;
    const navButton = (label) => Array.from(document.querySelectorAll('.main-nav button'))
      .find((button) => Array.from(button.querySelectorAll(':scope > span')).some((span) => span.textContent.trim() === label));
    const activeNav = () => document.querySelector('.main-nav .nav-row[aria-current="page"] > span:not(.brand-icon)')?.textContent?.trim();
    const key = (init) => document.body.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init }));

    await waitFor(() => document.querySelector('.app') && cards() === 2, 'two seeded cards');

    const baselineSelected = document.querySelectorAll('.asset-card.asset-selected').length;
    navButton('Pinterest').click();
    await waitFor(() => activeNav() === 'Pinterest' && document.querySelector('.pinterest-guide'), 'Pinterest guide page');
    const galleryHidden = Boolean(document.querySelector('.toolbar'))
      && !document.querySelector('.asset-grid')
      && !document.querySelector('.toolbar .search')
      && !document.querySelector('.details');
    if (!galleryHidden) throw new Error('local gallery chrome shown or shared top bar missing in the Pinterest guide view');
    const sidebarCount = navButton('Pinterest').querySelector('small')?.textContent ?? null;
    if (sidebarCount !== '') throw new Error('Pinterest row should leave the count slot empty: ' + JSON.stringify(sidebarCount));
    // First connections are open: the guide offers the connect button and no
    // 即将上线 badge. The button is not clicked here; connecting needs the
    // fixed callback port and would open the system browser.
    if (document.querySelector('.pinterest-guide .pinterest-status-badge')) throw new Error('guide still shows a status badge in place of the connect button');
    const guideConnect = document.querySelector('.pinterest-guide .pinterest-primary')?.textContent?.trim() ?? null;
    if (guideConnect !== '连接 Pinterest') throw new Error('guide should offer 连接 Pinterest: ' + JSON.stringify(guideConnect));

    // ⌘A then Delete in the Pinterest view must not select or trash the
    // hidden gallery's assets.
    key({ key: 'a', metaKey: true });
    await sleep(400);
    key({ key: 'Delete' });
    await sleep(400);
    if (document.querySelector('[role="alertdialog"]')) throw new Error('Delete opened the trash confirmation from the Pinterest view');

    document.querySelector('.pinterest-guide .pinterest-link').click();
    await waitFor(() => document.querySelector('.settings-modal .pinterest-connection-card'), 'connection card in Settings');
    const activeTab = document.querySelector('.settings-nav button[aria-pressed="true"]')?.textContent?.trim();
    if (activeTab !== '连接') throw new Error('打开设置 should land on 连接, got ' + JSON.stringify(activeTab));
    // The Pinterest connection is not an MCP integration; the separate
    // AI assistants (MCP) card above it is (task 208). 连接页重排: capture
    // cards come first, then the MCP card, and the Pinterest card closes the page.
    if (/MCP/.test(document.querySelector('.settings-modal .pinterest-connection-card').textContent)) throw new Error('Pinterest card still mentions MCP');
    await waitFor(() => document.querySelector('.settings-modal .mcp-config-card + .pinterest-connection-card'), 'Pinterest card right below the AI assistants (MCP) card');
    if (document.querySelector('.settings-modal .settings-page > :last-child') !== document.querySelector('.settings-modal .pinterest-connection-card')) throw new Error('Pinterest card should be the last card on 连接');
    // 打开设置 was clicked for this card: although it is the last one, it must
    // end up fully inside the page's scroll viewport, and stay there once the
    // cards above have loaded their status and grown.
    const cardInView = () => {
      const page = document.querySelector('.settings-modal .settings-page').getBoundingClientRect();
      const card = document.querySelector('.settings-modal .pinterest-connection-card').getBoundingClientRect();
      return card.top >= page.top - 1 && card.bottom <= page.bottom + 1;
    };
    await waitFor(cardInView, 'Pinterest card scrolled into view');
    // Wait for the cards above to finish loading (that is when they grow),
    // then give the reveal's ResizeObserver two frames to follow.
    const modal = document.querySelector('.settings-modal');
    // The extension card has settled once its badge stops saying 正在加载…
    // (it no longer carries a switch of its own that loads separately).
    const cardsAboveSettled = () =>
      modal.querySelector('.web-capture-status-card .web-capture-badge')?.textContent?.trim() !== '正在加载…' &&
      modal.querySelector('.bridge-status-card :is(.bridge-status-rows, .bridge-status-error)') &&
      modal.querySelector('.mcp-config-card :is(.mcp-config-copy-button, .mcp-guide-button)');
    await waitFor(cardsAboveSettled, 'cards above the Pinterest card finished loading');
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    if (!cardInView()) throw new Error('Pinterest card left the viewport after the cards above finished loading');
    const connectScrollTop = Math.round(document.querySelector('.settings-modal .settings-page').scrollTop);
    // Same in Settings once the status has loaded: 未连接 with a connect button.
    await waitFor(() => document.querySelector('.settings-modal .pinterest-connection-card .pinterest-status-badge')?.textContent?.trim() === '未连接', 'connection card saying 未连接');
    const cardConnect = document.querySelector('.settings-modal .pinterest-connection-card .pinterest-card-primary')?.textContent?.trim() ?? null;
    if (cardConnect !== '连接 Pinterest') throw new Error('connection card should offer 连接 Pinterest: ' + JSON.stringify(cardConnect));
    key({ key: 'Escape' });
    await waitFor(() => !document.querySelector('.settings-modal'), 'settings closed');

    navButton('所有素材').click();
    await waitFor(() => activeNav() === '所有素材' && cards() === 2, 'gallery back with both cards');
    // The gallery always marks its focused card; ⌘A would have marked both.
    const selectedAfter = document.querySelectorAll('.asset-card.asset-selected').length;
    if (selectedAfter > baselineSelected) throw new Error('⌘A in the Pinterest view selected gallery cards: ' + selectedAfter + ' > ' + baselineSelected);

    return { galleryHidden, sidebarCount, guideConnect, cardConnect, activeTab, connectScrollTop, baselineSelected, selectedAfter };
  })()
  `;
}
