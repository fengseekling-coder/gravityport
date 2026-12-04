// GravityPort React UI flow: the move-to-trash confirmation belongs to the
// view it was opened in, and it counts exactly what the move will take.
//
// The library holds 103 plain assets and, older than all of them, one stack of
// 3 members. The root view shows 104 cards on two pages, so the stack card is
// NOT among the 100 cards of the first page.
//   1. A search is typed, a card picked and Backspace pressed inside the
//      180 ms before the search lands: the dialog opens for the old list, and
//      when the new list lands it is void (closed), never re-pointed, and the
//      server's Trash stays empty.
//   2. ⌘A selects the whole result across pages and Backspace asks for the
//      trash: the dialog says 106 (103 plain + 3 stack members), not 104 (the
//      cards). Confirming moves exactly that many assets (server truth through
//      ctx.api); the three members went with their stack card.
import { PAGE_WAIT_SOURCE } from "./_shared.mjs";

export const name = "operation-target-delete-count";
export const description = "103 plain assets + a 3-member stack beyond the first page -> a dialog opened inside the search debounce window closes when the new list lands -> ⌘A then Backspace counts 106 -> confirming trashes exactly 106 (server truth)";

const FILLER = 101;
const MEMBERS = 3;

export async function run(ctx) {
  await ctx.prepare();
  const server = await ctx.startServer();
  try {
    // The stack first, so it is the oldest card and falls off the first page.
    const memberIds = [];
    for (let index = 0; index < MEMBERS; index += 1) {
      const created = await ctx.api(server.origin, "POST", "/api/assets/create", {
        projectId: "default", imagePath: await ctx.makePng(`count-member-${index}.png`, [60 + index * 30, 90, 200]),
        prompt: `delete count member ${index}`,
      });
      memberIds.push(created.asset.id);
    }
    await ctx.api(server.origin, "POST", "/api/asset-stacks", {
      projectId: "default", assetIds: memberIds, coverAssetId: memberIds[0],
    });
    const fixture = await ctx.makePng("count-filler.png", [196, 150, 62]);
    let created = 0;
    const workers = 6;
    while (created < FILLER) {
      const batch = Math.min(workers, FILLER - created);
      await Promise.all(Array.from({ length: batch }, () =>
        ctx.api(server.origin, "POST", "/api/assets/create", { projectId: "default", imagePath: fixture, prompt: "delete count filler" })));
      created += batch;
    }
    // The newest two: a named card to pick, and the one card the search keeps.
    const named = await ctx.api(server.origin, "POST", "/api/assets/create", {
      projectId: "default", imagePath: await ctx.makePng("count-named.png", [62, 150, 90]), prompt: "delete count named",
    });
    const kept = await ctx.api(server.origin, "POST", "/api/assets/create", {
      projectId: "default", imagePath: await ctx.makePng("留下的搜索结果.png", [120, 62, 196]), prompt: "delete count search keeper",
    });
    const config = {
      namedId: named.asset.id,
      keptId: kept.asset.id,
      coverId: memberIds[0],
      cards: FILLER + 2 + 1,
      total: FILLER + 2 + MEMBERS,
    };

    const result = await ctx.runInPage(server, flowSource(config), { windowSize: [1440, 940] });
    const problems = Object.entries(result?.checks || {}).filter(([, ok]) => ok !== true).map(([key]) => key);
    if (problems.length) {
      throw new Error(`operation-target-delete-count page checks failed: ${problems.join(", ")} | ${JSON.stringify(result)}`);
    }

    // ── Server truth ──
    const trashed = (await ctx.api(server.origin, "GET", "/api/assets?project=default&trash=1&limit=250")).assets.map((asset) => asset.id);
    const live = (await ctx.api(server.origin, "GET", "/api/assets?project=default&limit=250")).assets.map((asset) => asset.id);
    if (trashed.length !== config.total) {
      throw new Error(`the confirmation counted ${result.notes?.claimedCount}, the Trash holds ${trashed.length} (expected ${config.total})`);
    }
    for (const id of memberIds) {
      if (!trashed.includes(id)) throw new Error(`stack member ${id} was not moved with its stack card`);
    }
    if (live.length) throw new Error(`select-all + confirm must leave nothing behind, still live: ${live.length}`);
    return result;
  } finally {
    await server.stop();
  }
}

function flowSource(config) {
  return `(async () => {
    const config = ${JSON.stringify(config)};
    ${PAGE_WAIT_SOURCE}
    const checks = {};
    const notes = {};
    const loadedCount = () => Number(document.querySelector('.asset-grid')?.dataset.loadedAssets || 0);
    const dialog = () => document.querySelector('[role="alertdialog"]');
    const dialogText = () => (dialog()?.textContent || '').replace(/\\s+/g, ' ').trim();
    const press = (key, init) => window.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...(init || {}) }));
    const cardById = (id) => document.querySelector('.asset-card[data-asset-id="' + id + '"]');
    const clickCard = (card) => card.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    const buttonNamed = (root, label) => Array.from(root.querySelectorAll('button')).find((button) => button.textContent.trim() === label);
    function setSearch(value) {
      const input = document.querySelector('.search input');
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
      setter.call(input, value);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    }
    // True as soon as the check holds, false when the time ran out. A bound
    // for an event that has to happen, not a pause.
    async function until(check, boundMs) {
      const deadline = Date.now() + boundMs;
      while (Date.now() < deadline) {
        if (check()) return true;
        await sleep(50);
      }
      return Boolean(check());
    }
    async function trashTotal() {
      const response = await fetch('/api/assets?project=default&trash=1&limit=1', {
        headers: { 'x-mosa-client-token': sessionStorage.getItem('mosa.client-token') || '' },
      });
      return (await response.json()).page?.total ?? -1;
    }

    await waitFor(() => loadedCount() === 100 && cardById(config.namedId) && cardById(config.keptId), 'the first page of 100 cards');
    // The premise: the stack card is on page two.
    checks.stackCardBeyondTheFirstPage = !cardById(config.coverId);

    // ── 1) A dialog opened inside the search debounce window is void when the new list lands ──
    // Typing, picking and Backspace follow each other within a few
    // milliseconds, far inside the 180 ms debounce: the dialog opens for the
    // old list. flush() only lets React commit between the steps.
    const flush = async () => { await sleep(0); await sleep(0); };
    const typedAt = Date.now();
    setSearch('留下的搜索结果');
    clickCard(cardById(config.namedId));
    await flush();
    press('Backspace');
    await flush();
    notes.dialogInsideWindow = dialogText();
    notes.msSinceTyping = Date.now() - typedAt;
    notes.selectedAfterClick = document.querySelectorAll('.asset-card.asset-selected').length;
    checks.dialogOpenedInsideTheWindow = Boolean(dialog()) && notes.dialogInsideWindow.includes('count-named');
    checks.stepsStayedInsideTheDebounceWindow = notes.msSinceTyping < 150;
    // The new list lands: the search result is the only card, the old card is gone.
    await waitFor(() => cardById(config.keptId) && !cardById(config.namedId), 'the search result lands');
    checks.dialogVoidWhenTheNewListLands = await until(() => !dialog(), 4000);
    notes.dialogAfterLanding = dialogText();
    if (dialog()) buttonNamed(dialog(), '取消').click();
    await waitFor(() => !dialog(), 'a leftover dialog is cancelled');
    checks.nothingTrashedByTheVoidDialog = (await trashTotal()) === 0;
    setSearch('');
    await waitFor(() => loadedCount() === 100 && cardById(config.namedId), 'the full list is back');

    // ── 2) ⌘A across pages, Backspace: the dialog counts the stack members ──
    press('a', { metaKey: true });
    await waitFor(() => (document.querySelector('.toast')?.textContent || '').trim() === '已选择 ' + config.cards + ' 项',
      'select-all announces all ' + config.cards + ' cards');
    press('Backspace');
    const confirmation = await waitFor(() => dialog(), 'the trash confirmation');
    notes.dialog = dialogText();
    notes.claimedCount = Number((notes.dialog.match(/(\\d+) 个素材/) || [])[1] || 0);
    checks.confirmationCountsEveryAsset = notes.claimedCount === config.total;
    buttonNamed(confirmation, '移到回收站').click();
    await waitFor(() => !dialog(), 'the confirmation closed');
    checks.everyCardLeftTheGrid = await until(() => loadedCount() === 0, 8000);
    return { checks, notes };
  })()
  `;
}
