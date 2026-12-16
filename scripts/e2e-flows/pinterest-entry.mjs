// GravityPort React UI flow: the sidebar Pinterest row opens the live
// Pinterest view (guide page while not connected) instead of filtering local
// assets; the workspace top bar stays in place while local-library search/grid
// and the inspector (before a Pin is selected) stay hidden, and Settings → 连接
// hosts the Pinterest connection card.
export const name = "pinterest-entry";
export const description = "Pinterest row (企业账号 tag in the count slot) -> guide page with shared top bar, connect button + business account note + 转换方法 link, no local gallery search/inspector -> no 打开设置 link while unconnected -> ⌘A+Delete touch nothing -> sidebar settings button, 连接 page with the connection card (last on the page, scrolled into view; 企业账号 badge, connect button) below the MCP card";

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
    // Not connected: the count slot carries the 企业账号 tag.
    await waitFor(() => navButton('Pinterest').querySelector('small')?.textContent?.trim() === '企业账号', 'Pinterest row tagged 企业账号');
    const sidebarCount = navButton('Pinterest').querySelector('small')?.textContent?.trim() ?? null;
    // Pinterest only lets business accounts be read: the guide offers the
    // connection, says so, and links to the free conversion steps.
    const guideConnect = document.querySelector('.pinterest-guide .pinterest-primary')?.textContent?.trim() ?? null;
    if (guideConnect !== '连接 Pinterest') throw new Error('guide should offer 连接 Pinterest: ' + JSON.stringify(guideConnect));
    const guideText = document.querySelector('.pinterest-guide').innerText;
    if (!/个人账号可在 Pinterest 设置中免费转为企业账号。/.test(guideText)) throw new Error('guide misses the business account note: ' + guideText);
    if (/即将上线/.test(guideText) || /即将上线/.test(document.querySelector('.main-nav').innerText)) throw new Error('即将上线 is still shown');
    const guideLink = document.querySelector('.pinterest-guide .pinterest-convert-link')?.textContent?.trim() ?? null;
    if (guideLink !== '转换方法') throw new Error('guide misses the conversion link: ' + JSON.stringify(guideLink));

    // ⌘A then Delete in the Pinterest view must not select or trash the
    // hidden gallery's assets.
    key({ key: 'a', metaKey: true });
    await sleep(400);
    key({ key: 'Delete' });
    await sleep(400);
    if (document.querySelector('[role="alertdialog"]')) throw new Error('Delete opened the trash confirmation from the Pinterest view');

    // Not connected: the guide carries no 打开设置 link (it only appears when
    // the authorization has to be reconnected). Settings is reached from the
    // sidebar's settings button instead.
    const guideButtons = Array.from(document.querySelectorAll('.pinterest-guide button')).map((button) => button.textContent.trim());
    if (guideButtons.includes('打开设置')) throw new Error('unconnected guide still has 打开设置: ' + JSON.stringify(guideButtons));
    document.querySelector('.user-button').click();
    await waitFor(() => document.querySelector('.settings-modal'), 'settings opened from the sidebar button');
    Array.from(document.querySelectorAll('.settings-nav button')).find((button) => button.textContent.trim() === '连接').click();
    await waitFor(() => document.querySelector('.settings-modal .pinterest-connection-card'), 'connection card in Settings');
    const activeTab = document.querySelector('.settings-nav button[aria-pressed="true"]')?.textContent?.trim();
    if (activeTab !== '连接') throw new Error('settings should be on 连接, got ' + JSON.stringify(activeTab));
    // The Pinterest connection is not an MCP integration; the separate
    // AI assistants (MCP) card above it is (task 208). 连接页重排: capture
    // cards come first, then the MCP card, and the Pinterest card closes the page.
    if (/MCP/.test(document.querySelector('.settings-modal .pinterest-connection-card').textContent)) throw new Error('Pinterest card still mentions MCP');
    await waitFor(() => document.querySelector('.settings-modal .mcp-config-card + .pinterest-connection-card'), 'Pinterest card right below the AI assistants (MCP) card');
    if (document.querySelector('.settings-modal .settings-page > :last-child') !== document.querySelector('.settings-modal .pinterest-connection-card')) throw new Error('Pinterest card should be the last card on 连接');
    // The card is the last one on the page: once the cards above have loaded
    // their status (that is when they grow), scrolling it into view must leave
    // it fully inside the page's scroll viewport.
    const modal = document.querySelector('.settings-modal');
    const cardInView = () => {
      const page = document.querySelector('.settings-modal .settings-page').getBoundingClientRect();
      const card = document.querySelector('.settings-modal .pinterest-connection-card').getBoundingClientRect();
      return card.top >= page.top - 1 && card.bottom <= page.bottom + 1;
    };
    // The extension card has settled once its badge stops saying 正在加载…
    // (it no longer carries a switch of its own that loads separately).
    const cardsAboveSettled = () =>
      modal.querySelector('.web-capture-status-card .web-capture-badge')?.textContent?.trim() !== '正在加载…' &&
      modal.querySelector('.bridge-status-card :is(.bridge-status-rows, .bridge-status-error)') &&
      modal.querySelector('.mcp-config-card :is(.mcp-config-copy-button, .mcp-guide-button)');
    await waitFor(cardsAboveSettled, 'cards above the Pinterest card finished loading');
    document.querySelector('.settings-modal .pinterest-connection-card').scrollIntoView({ block: 'nearest' });
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    await waitFor(cardInView, 'Pinterest card scrolled into view');
    const connectScrollTop = Math.round(document.querySelector('.settings-modal .settings-page').scrollTop);
    // Same in Settings once the status has loaded: the 企业账号 badge, the
    // note with its link, and the connect button.
    await waitFor(() => document.querySelector('.settings-modal .pinterest-connection-card .pinterest-status-badge')?.textContent?.trim() === '企业账号', 'connection card badge 企业账号');
    const cardBadge = '企业账号';
    const cardEl = document.querySelector('.settings-modal .pinterest-connection-card');
    if (cardEl.querySelector('.pinterest-card-primary')?.textContent?.trim() !== '连接 Pinterest') throw new Error('connection card should offer 连接 Pinterest');
    if (!/个人账号可在 Pinterest 设置中免费转为企业账号。/.test(cardEl.innerText) || !cardEl.querySelector('.pinterest-convert-link')) throw new Error('connection card misses the business account note or link: ' + cardEl.innerText);
    if (/即将上线/.test(cardEl.innerText)) throw new Error('connection card still says 即将上线');
    key({ key: 'Escape' });
    await waitFor(() => !document.querySelector('.settings-modal'), 'settings closed');

    navButton('所有素材').click();
    await waitFor(() => activeNav() === '所有素材' && cards() === 2, 'gallery back with both cards');
    // The gallery always marks its focused card; ⌘A would have marked both.
    const selectedAfter = document.querySelectorAll('.asset-card.asset-selected').length;
    if (selectedAfter > baselineSelected) throw new Error('⌘A in the Pinterest view selected gallery cards: ' + selectedAfter + ' > ' + baselineSelected);

    return { galleryHidden, sidebarCount, guideConnect, guideLink, cardBadge, activeTab, connectScrollTop, baselineSelected, selectedAfter };
  })()
  `;
}
