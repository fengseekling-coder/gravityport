import { PAGE_WAIT_SOURCE } from "./_shared.mjs";

export const name = "show-in-library";
export const description = "From search, reveal a member on page two inside its stack, then reveal a loose asset in the root gallery";

export async function run(ctx) {
  await ctx.prepare();
  const server = await ctx.startServer();
  try {
    const create = async (index, prompt) => {
      const imagePath = await ctx.makePng(`reveal-${index}.png`, [index + 20, 131, 72]);
      const result = await ctx.api(server.origin, "POST", "/api/assets/create", { projectId: "default", imagePath, prompt });
      return result.asset.id;
    };
    const members = [];
    for (let start = 0; start < 102; start += 6) {
      members.push(...await Promise.all(Array.from({ length: 6 }, (_, i) =>
        create(start + i, start + i === 101 ? "revealneedle" : "filler"))));
    }
    await ctx.api(server.origin, "POST", "/api/asset-stacks", { projectId: "default", assetIds: members });
    const loose = await create(102, "revealloose");
    const ids = { cover: members[0], target: members.at(-1), loose, size: members.length };
    return await ctx.runInPage(server, `(async () => {
      ${PAGE_WAIT_SOURCE}
      const { cover, target, loose, size } = ${JSON.stringify(ids)};
      const grid = () => document.querySelector('.asset-grid');
      const card = id => grid()?.querySelector('.asset-card[data-asset-id="' + id + '"]');
      const stack = () => card(cover)?.querySelector('.stack-mark');
      const search = () => document.querySelector('.search input');
      const reveal = async (term, id) => {
        const input = search();
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, term);
        input.dispatchEvent(new Event('input', { bubbles: true }));
        await waitFor(() => grid()?.dataset.loadedAssets === '1' && card(id), 'one search result for ' + term);
        card(id).dispatchEvent(new MouseEvent('contextmenu', { button: 2, bubbles: true, cancelable: true, clientX: 340, clientY: 120 }));
        const action = await waitFor(() => document.querySelector('[role="menuitem"][aria-label="在素材库中显示"]'), 'reveal action');
        action.click();
        await waitFor(() => search()?.value === '' && card(id)?.classList.contains('asset-selected'), 'reveal ' + term);
      };
      await waitFor(() => stack() && card(loose), 'collapsed root');
      await reveal('revealneedle', target);
      await waitFor(() => {
        if (Number(grid()?.dataset.loadedAssets) !== size || stack() || !card(target)?.classList.contains('asset-selected')) return false;
        const box = card(target).getBoundingClientRect();
        const viewport = grid().getBoundingClientRect();
        return grid().scrollTop > 0 && box.top < viewport.bottom && box.bottom > viewport.top;
      }, 'last member selected and scrolled into the stack viewport');
      document.querySelector('button[aria-label="后退"]').click();
      await waitFor(() => search()?.value === 'revealneedle' && card(target) && grid()?.dataset.loadedAssets === '1', 'back to search');
      await reveal('revealloose', loose);
      await waitFor(() => stack() && card(loose)?.classList.contains('asset-selected'), 'loose asset selected in collapsed root');
      return { revealed: size, loose: true };
    })()`);
  } finally {
    await server.stop();
  }
}
