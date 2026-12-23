import { PAGE_WAIT_SOURCE } from "./_shared.mjs";

export const name = "show-in-library";
export const description = "Reveal a page-two stack member from search and the filtered viewer, and a loose asset in the root gallery";

export async function run(ctx) {
  await ctx.prepare();
  const server = await ctx.startServer();
  try {
    const paths = new Map();
    const create = async (index, prompt) => {
      const imagePath = await ctx.makePng(`reveal-${index}.png`, [index + 20, 131, 72]);
      const result = await ctx.api(server.origin, "POST", "/api/assets/create", { projectId: "default", imagePath, prompt });
      paths.set(result.asset.id, result.asset.image_path);
      return result.asset.id;
    };
    // The stack opens newest first. Keep the target on page two and off the cover.
    const target = await create(101, "revealneedle");
    const members = [];
    for (let start = 0; start < 101; start += 6) {
      members.push(...await Promise.all(Array.from({ length: Math.min(6, 101 - start) }, (_, i) =>
        create(start + i, "filler"))));
    }
    members.push(target);
    await ctx.api(server.origin, "POST", "/api/asset-stacks", { projectId: "default", assetIds: members });
    const loose = await create(102, "revealloose");
    const ids = { cover: members[0], target: members.at(-1), loose, size: members.length };
    await ctx.api(server.origin, "POST", "/api/groups", { projectId: "default", name: "subset" });
    await ctx.api(server.origin, "POST", "/api/assets/batch", {
      action: "group", projectId: "default", assetIds: [ids.target, loose], group: "subset",
    });
    return await ctx.runInPage(server, `(async () => {
      ${PAGE_WAIT_SOURCE}
      const { cover, target, loose, size } = ${JSON.stringify(ids)};
      const expected = ${JSON.stringify([paths.get(ids.loose), paths.get(ids.target)])};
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
      const checkMember = () => waitFor(() => {
        if (Number(grid()?.dataset.loadedAssets) !== size || stack() || !card(target)?.classList.contains('asset-selected')) return false;
        const box = card(target).getBoundingClientRect();
        const viewport = grid().getBoundingClientRect();
        return grid().scrollTop > 0 && box.top < viewport.bottom && box.bottom > viewport.top;
      }, 'last member selected and scrolled into the stack viewport');
      await checkMember();
      document.querySelector('button[aria-label="后退"]').click();
      await waitFor(() => search()?.value === 'revealneedle' && card(target) && grid()?.dataset.loadedAssets === '1', 'back to search');
      await reveal('revealloose', loose);
      await waitFor(() => stack() && card(loose)?.classList.contains('asset-selected'), 'loose asset selected in collapsed root');
      document.querySelector('.nav-row.group-row[aria-label="subset"]').click();
      await waitFor(() => card(target)?.querySelector('.stack-mark') && card(loose) && !card(cover), 'filtered stack representative');
      card(loose).dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
      const viewerReady = () => {
        const image = document.querySelector('.viewer-stage img.viewer-image');
        return image?.naturalWidth && getComputedStyle(image).visibility === 'visible';
      };
      const position = () => document.querySelector('.viewer-title span')?.textContent;
      await waitFor(() => viewerReady() && ['1 / 2', '2 / 2'].includes(position()), 'loose asset in viewer');
      const mac = navigator.platform.startsWith('Mac');
      const command = key => window.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ctrlKey: !mac, metaKey: mac }));
      const menuItem = label => document.querySelector('[role="menuitem"][aria-label="' + label + '"]');
      const openMenu = async () => {
        document.querySelector('.viewer-stage').dispatchEvent(new MouseEvent('contextmenu', { button: 2, bubbles: true, cancelable: true, clientX: 340, clientY: 120 }));
        await waitFor(() => menuItem('在素材库中显示'), 'viewer menu');
        if (menuItem('在查看器中打开')) throw new Error('viewer offers to open itself');
      };
      const shortcut = (label, key) => {
        const button = menuItem(label);
        const hint = button?.querySelector('small[data-shortcut]');
        const expected = key === 'Delete' ? key : (mac ? '⌘' : 'Ctrl+') + key;
        const content = hint && getComputedStyle(hint, '::after').content;
        const box = hint?.getBoundingClientRect();
        if (hint?.dataset.shortcut !== expected || ![JSON.stringify(expected), 'attr(data-shortcut)'].includes(content)
          || getComputedStyle(hint).visibility !== 'visible' || !box.width
          || box.left < button.querySelector('span:not(.menu-icon-slot)').getBoundingClientRect().right
          || box.right > button.getBoundingClientRect().right + 1) {
          throw new Error('shortcut not rendered beside ' + label + ': ' + expected);
        }
      };
      const originalBridge = window.electronAPI;
      const copies = [];
      const bridge = { writeClipboardFiles: async files => { copies.push(files); return { ok: true, count: files.length }; } };
      window.electronAPI = bridge;
      if (window.electronAPI !== bridge) throw new Error('test clipboard unavailable');
      const expectCopy = async (index, path) => {
        const files = await waitFor(() => copies[index], 'viewer copy ' + index);
        if (files.length !== 1 || files[0] !== path) throw new Error('viewer copied the wrong file or expanded a stack');
      };
      if (command('a')) throw new Error('select all not handled');
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      if (command('x')) throw new Error('viewer failed to cut the loose image in a mixed selection');
      command('c');
      await expectCopy(0, expected[0]);
      await openMenu();
      shortcut('复制文件', 'C');
      shortcut('剪切', 'X');
      shortcut('移到回收站', 'Delete');
      menuItem('复制文件').click();
      await expectCopy(1, expected[0]);
      await waitFor(() => !menuItem('复制文件'), 'viewer menu closed');
      const first = position();
      document.querySelector(first === '1 / 2' ? '.viewer-next' : '.viewer-previous').click();
      await waitFor(() => viewerReady() && position() !== first, 'matching non-cover in viewer');
      if (!command('x')) throw new Error('cut accepted a stack cover');
      command('c');
      await expectCopy(2, expected[1]);
      await openMenu();
      if (!menuItem('剪切')?.disabled || menuItem('剪切').querySelector('small[data-shortcut]')) throw new Error('viewer advertises cut for a stack cover');
      window.electronAPI = originalBridge;
      menuItem('在素材库中显示').click();
      await checkMember();
      return { revealed: size, loose: true, filteredViewer: true };
    })()`);
  } finally {
    await server.stop();
  }
}
