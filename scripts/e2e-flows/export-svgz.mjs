import assert from "node:assert/strict";
import { readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { PAGE_WAIT_SOURCE } from "./_shared.mjs";

export const name = "export-svgz";
export const description = "Export a compressed SVG through the asset menu and compare the Chromium download with the original gzip bytes";

export async function run(ctx) {
  await ctx.prepare();
  const server = await ctx.startServer();
  try {
    const imagePath = join(ctx.fixturesDir, "compressed.svgz");
    const bytes = gzipSync('<svg xmlns="http://www.w3.org/2000/svg" width="54" height="36"><rect width="40" height="24" fill="red"/></svg>');
    await writeFile(imagePath, bytes);
    const { asset } = await ctx.api(server.origin, "POST", "/api/assets/create", { projectId: "default", imagePath });
    const result = await ctx.runInPage(server, `(async () => {
      ${PAGE_WAIT_SOURCE}
      const id = ${JSON.stringify(asset.id)};
      const card = await waitFor(() => document.querySelector('.asset-grid [data-asset-id="' + id + '"]'), 'SVGZ card');
      const rect = card.getBoundingClientRect();
      card.dispatchEvent(new MouseEvent('contextmenu', {
        bubbles: true, cancelable: true, clientX: rect.left + rect.width / 2, clientY: rect.top + rect.height / 2,
      }));
      const item = await waitFor(() => [...document.querySelectorAll('.context-menu button > span')]
        .find(span => span.textContent.trim() === '导出…')?.closest('button'), 'SVGZ export button');
      item.click();
      return { waitForDownload: true };
    })()`);
    assert.equal(result?.waitForDownload, true, JSON.stringify(result));
    const directory = join(ctx.userDataDir, "downloads");
    const files = await readdir(directory);
    assert.equal(files.length, 1, JSON.stringify(files));
    assert.match(files[0], /\.svgz$/i);
    assert.deepEqual(await readFile(join(directory, files[0])), bytes);
    return { bytes: bytes.length };
  } finally {
    await server.stop();
  }
}
