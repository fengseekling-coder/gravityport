// GravityPort React UI flow: the count a title shows belongs to the view on
// screen. Two places used to borrow a number from somewhere else:
//  - opening a stack: until its members arrive, the title already carries the
//    stack's name, and the count beside it must be the stack's own (read from
//    the card it was opened from), never the count of the view it left;
//  - a source view (smart group): a live sync must reconcile against that
//    source, so the viewer's "1 / N" keeps counting the source, not the project.
import { PAGE_WAIT_SOURCE } from "./_shared.mjs";

export const name = "view-total-count";
export const description =
  "151 cards with a 5-member stack -> opening the stack shows only its own count while members load -> ChatGPT source view (130) keeps '1 / 130' in the viewer after a live sync";

const SOURCE_TOTAL = 130;
const OTHER_TOTAL = 20;
const STACK_MEMBERS = 5;

export async function run(ctx) {
  await ctx.prepare();
  const server = await ctx.startServer();
  try {
    const sourcePath = await ctx.makePng("view-total-source.png", [74, 127, 181]);
    const otherPath = await ctx.makePng("view-total-other.png", [181, 127, 74]);
    const stackPath = await ctx.makePng("view-total-stack.png", [90, 170, 110]);
    const createMany = async (count, imagePath, prompt, source) => {
      const ids = [];
      const workers = 6;
      for (let created = 0; created < count; created += workers) {
        const batch = Math.min(workers, count - created);
        const made = await Promise.all(Array.from({ length: batch }, () =>
          ctx.api(server.origin, "POST", "/api/assets/create", {
            projectId: "default", imagePath, prompt, ...(source ? { source } : {}),
          })));
        ids.push(...made.map(entry => entry.asset.id));
      }
      return ids;
    };
    await createMany(OTHER_TOTAL, otherPath, "view total other source", { type: "web-gemini" });
    await createMany(SOURCE_TOTAL, sourcePath, "view total source", { type: "web-chatgpt" });
    // Created last, so the stack card sits on the first page of 所有素材.
    const memberIds = await createMany(STACK_MEMBERS, stackPath, "view total stack member");
    const stack = await ctx.api(server.origin, "POST", "/api/asset-stacks", { projectId: "default", assetIds: memberIds });

    const result = await ctx.runInPage(server, pageSource({ token: ctx.token, stackId: stack.stack.id }), { windowSize: [1440, 940] });

    const own = `${STACK_MEMBERS} 个素材`;
    const checks = {
      // The old grid was still on screen for part of the wait, and the title
      // was read during it: the scene really covers the in-between frames.
      stackWaitWasSampled: result?.stack?.staleSamples >= 1,
      stackTitleOnlyItsOwnCount: JSON.stringify(result?.stack?.titles) === JSON.stringify([own]),
      sourceCountBeforeSync: result?.source?.before === `1 / ${SOURCE_TOTAL}`,
      sourceCountAfterSync: result?.source?.after === `1 / ${SOURCE_TOTAL}`,
    };
    if (Object.values(checks).some(value => value !== true)) {
      throw new Error(`view-total-count result: ${JSON.stringify({ result, checks })}`);
    }
    return { ...result, checks };
  } finally {
    await server.stop();
  }
}

function pageSource(config) {
  return `(async () => {
    const config = ${JSON.stringify(config)};
    ${PAGE_WAIT_SOURCE}
    const cards = () => Array.from(document.querySelectorAll('.asset-card[data-asset-id]:not(.asset-card-virtual-placeholder)'));
    const isStack = (card) => Boolean(card?.querySelector('.stack-mark'));
    const titleShown = () => Boolean(document.querySelector('.viewer-title strong'));
    const titleCount = () => document.querySelector('.viewer-title span')?.textContent?.trim() || '';

    // Hold the stack's member list back so the wait is long enough to read.
    const realFetch = window.fetch.bind(window);
    window.__holdStackMembers = 0;
    window.fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : (input && input.url) || '';
      if (window.__holdStackMembers > 0 && url.includes('/api/asset-stacks/' + config.stackId + '/assets')) {
        await sleep(window.__holdStackMembers);
      }
      return realFetch(input, init);
    };

    // ── Opening a stack ──
    await waitFor(() => cards().length === 100 && cards().some(isStack), 'the first page shows the stack card');
    const titles = new Set();
    let staleSamples = 0;
    let sampling = true;
    const sample = () => {
      if (!sampling) return;
      if (titleShown()) {
        titles.add(titleCount());
        if (cards().length !== ${STACK_MEMBERS}) staleSamples += 1;
      }
      requestAnimationFrame(sample);
    };
    window.__holdStackMembers = 900;
    cards().find(isStack).dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true }));
    requestAnimationFrame(sample);
    await waitFor(() => titleShown() && cards().length === ${STACK_MEMBERS}, 'the stack members arrive');
    await sleep(200);
    sampling = false;
    window.__holdStackMembers = 0;
    const stack = { titles: [...titles], staleSamples };

    document.querySelector('.main-header button[aria-label="后退"], button[aria-label="后退"]').click();
    await waitFor(() => !titleShown() && cards().length === 100, 'back in 所有素材');

    // ── A source view under a live sync ──
    const sourceList = () => document.querySelector('#sidebar-group-0');
    const sourceButton = () => sourceList()?.querySelector('button[aria-label="ChatGPT"]') || null;
    if (!sourceButton() || sourceList().hidden) document.querySelector('button.section-toggle[aria-label="智能分组"]').click();
    await waitFor(() => sourceButton() && !sourceList().hidden, 'the smart groups are listed');
    sourceButton().click();
    await waitFor(() => sourceButton()?.getAttribute('aria-current') === 'page' && cards().length === 100 && !cards().some(isStack), 'the source view loads its first page');
    const viewedId = cards()[0].getAttribute('data-asset-id');
    cards()[0].dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true }));
    await waitFor(() => document.querySelector('img.viewer-image')?.complete === true && /^1 \\/ /.test(titleCount()), 'the viewer opens on the first card');
    const before = titleCount();
    // A change made elsewhere to the viewed asset: the live sync reconciles it.
    const response = await fetch('/api/assets/batch', {
      method: 'POST',
      headers: { 'x-mosa-client-token': config.token, 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'favorite', projectId: 'default', assetIds: [viewedId], favorite: true }),
    });
    if (!response.ok) throw new Error('favorite -> ' + response.status);
    await waitFor(() => document.querySelector('button[aria-label="收藏素材"]')?.getAttribute('aria-pressed') === 'true', 'the live sync lands the change');
    await sleep(250);
    const after = titleCount();

    return { stack, source: { before, after } };
  })()`;
}
