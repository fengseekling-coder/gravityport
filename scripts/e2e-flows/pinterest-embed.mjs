// GravityPort React UI flow: a video Pin Pinterest gives no playable address
// for plays in Pinterest's official player, embedded in the viewer. The player
// loads by itself after its cover has been on screen for a moment (not while
// paging past), lies exactly over the cover with its caption below, clear of
// the zoom bar at every window size, stays aligned at 1:1, holds no stored
// credentials and sends no referrer, gives the keyboard back after a click, and
// leaves with the Pin. On a private board, whose own Pins the player cannot show,
// it plays the Pin that one was saved from.
// The Pinterest API is faked inside the page and the driver answers
// assets.pinterest.com itself (pinterestPlayer): no real Pinterest call.
import { PAGE_WAIT_SOURCE } from "./_shared.mjs";

export const name = "pinterest-embed";
export const description = "Video Pin without an address -> official player over the cover: loads after the cover settles, aligned in fit and 1:1, caption clear of the zoom bar, no referrer or credentials, gone on paging, not loaded while paging past";

const STAND_IN = `<!doctype html><meta charset="utf-8"><style>html,body{margin:0;height:100%}</style><body><script>
parent.postMessage({ player: { search: location.search, width: innerWidth, height: innerHeight, referrer: document.referrer, credentialless: window.credentialless === true } }, "*")
</script></body>`;

export async function run(ctx) {
  await ctx.prepare();
  const server = await ctx.startServer();
  try {
    await ctx.api(server.origin, "POST", "/api/assets/create", {
      projectId: "default", imagePath: await ctx.makePng("pin-embed.png", [74, 127, 181]), prompt: "pinterest embed seed",
    });
    const result = await ctx.runInPage(server, SOURCE, { pinterestPlayer: STAND_IN });
    if (result?.__pageError) throw new Error("pinterest-embed page error: " + result.__pageError);
    return result;
  } finally {
    await server.stop();
  }
}

const SOURCE = `(async () => {
  ${PAGE_WAIT_SOURCE}
  const q = (selector) => document.querySelector(selector);
  const qa = (selector) => Array.from(document.querySelectorAll(selector));
  const key = (name) => window.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, key: name }));
  const title = () => q('.toolbar .viewer-title')?.innerText.replace(/\\s+/g, ' ').trim() || '';

  await waitFor(() => qa('.asset-card').length === 1, 'seeded card');
  const seeded = (await (await fetch('/api/assets?project=default&limit=10', { credentials: 'same-origin' })).json()).assets[0];
  const cover = seeded.thumbnail_url || seeded.image_url;
  const pin = (id, width, height, lead) => ({
    id, title: 'Pin ' + id, description: '', link: '', pin_url: 'https://www.pinterest.com/pin/' + id + '/', board_id: '1', created_at: '',
    media_type: lead, lead_media_type: lead, image: { url: cover, width, height }, thumbnail: { url: cover, width, height },
    video: null, video_cover_url: lead === 'video' ? cover : '',
  });
  const pins = [pin('9000000000001', 1200, 2133, 'video'), pin('9000000000002', 1200, 800, 'image'), pin('9000000000003', 1200, 675, 'video')];
  const realFetch = window.fetch.bind(window);
  window.fetch = async (input, init) => {
    const path = new URL(typeof input === 'string' ? input : input.url, location.href).pathname;
    if (!path.startsWith('/api/pinterest/')) return realFetch(input, init);
    const body = path === '/api/pinterest/status' ? { connected: true, username: 'tester' }
      : path === '/api/pinterest/boards' ? { items: ['PUBLIC', 'SECRET'].map((privacy, i) => ({ id: String(i + 1), name: privacy, description: '', privacy, pin_count: 3, cover_url: cover })), bookmark: '' }
      : path.includes('/boards/2/') ? { items: [{ ...pin('9000000000004', 1200, 675, 'video'), source_pin_id: '9000000000005' }], bookmark: '' }
      : { items: pins, bookmark: '' };
    return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const players = [];
  window.addEventListener('message', (event) => {
    if (event.origin === 'https://assets.pinterest.com' && event.data?.player) players.push(event.data.player);
  });

  qa('.main-nav button').find((button) => button.textContent.includes('Pinterest')).click();
  await waitFor(() => qa('.pinterest-board-card').length === 2, 'board cards');
  q('.pinterest-board-card').click();
  await waitFor(() => qa('.pinterest-pin-card').length === 3, 'three Pin cards');
  if (q('iframe')) throw new Error('the grid loads a player');
  qa('.pinterest-pin-card').find((card) => card.getAttribute('title') === 'Pin 9000000000001').dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true }));

  const frame = () => q('.image-viewer iframe.viewer-embed');
  const image = () => q('.image-viewer img.viewer-image');
  const shown = () => frame() && getComputedStyle(frame()).visibility === 'visible';
  // The player lies on the cover: same left, top and width; below the cover only its caption.
  const placement = () => {
    const a = frame().getBoundingClientRect(), b = image().getBoundingClientRect();
    const bar = q('.image-viewer .viewer-controls').getBoundingClientRect(), stage = q('.viewer-stage').getBoundingClientRect();
    const zoom = b.width / Math.min(600, b.width);
    return { left: a.left - b.left, top: a.top - b.top, width: a.width - b.width, caption: (a.bottom - b.bottom) / zoom, clear: bar.top - a.bottom, head: a.top - stage.top, box: [Math.round(b.width), Math.round(b.height)] };
  };
  const aligned = (p) => Math.abs(p.left) < 1 && Math.abs(p.top) < 1 && Math.abs(p.width) < 1 && Math.abs(p.caption - 98) < 1;
  const fits = (p) => aligned(p) && p.clear > 15 && p.head > 15;

  await waitFor(shown, 'player over the portrait cover');
  await waitFor(() => players.length === 1, 'the player page answered');
  if (players[0].search !== '?id=9000000000001' || players[0].referrer !== '' || !players[0].credentialless) throw new Error('player page: ' + JSON.stringify(players[0]));
  if (frame().getAttribute('sandbox') !== 'allow-scripts allow-same-origin allow-popups allow-popups-to-escape-sandbox') throw new Error('sandbox: ' + frame().getAttribute('sandbox'));
  if (q('.viewer-notice')) throw new Error('an embedded player shows the Pinterest-only note');
  const portrait = placement();
  if (!fits(portrait)) throw new Error('portrait player placement: ' + JSON.stringify(portrait));
  // Focus a click moved into the player comes back to the viewer; focus passing by with Tab is left alone.
  const enterPlayer = () => { frame().focus(); window.dispatchEvent(new FocusEvent('blur')); };
  key('Tab');
  enterPlayer();
  await sleep(100);
  if (document.activeElement !== frame()) throw new Error('Tab focus was pulled out of the player: ' + document.activeElement?.tagName);
  await waitFor(() => { if (document.activeElement === document.body) return true; enterPlayer(); return false; }, 'focus back from the player after a click', 3000);
  key('1');
  await waitFor(() => q('.viewer-controls output').textContent.trim() === '100%' && aligned(placement()), 'player aligned at 1:1');
  const actual = placement();
  if (actual.box[0] !== 1200) throw new Error('1:1 box: ' + JSON.stringify(actual));
  key('0');
  await waitFor(() => fits(placement()), 'player back in fit');

  // Paging: the image Pin has no player, the landscape one gets its own.
  key('ArrowRight');
  await waitFor(() => /2 \\/ 3/.test(title()) && !frame() && getComputedStyle(image()).visibility === 'visible', 'the player leaves with its Pin');
  key('ArrowRight');
  await waitFor(() => /3 \\/ 3/.test(title()) && shown(), 'player over the landscape cover');
  const landscape = placement();
  if (!fits(landscape)) throw new Error('landscape player placement: ' + JSON.stringify(landscape));

  // Paging past a video Pin does not load its player: by the time the next one's answers, it never appeared.
  key('ArrowLeft');
  await waitFor(() => /2 \\/ 3/.test(title()) && !frame(), 'image Pin again');
  const mounted = [];
  const observer = new MutationObserver(() => { const src = q('.image-viewer iframe')?.getAttribute('src'); if (src && mounted.at(-1) !== src) mounted.push(src); });
  observer.observe(document.body, { childList: true, subtree: true });
  const before = players.length;
  key('ArrowLeft');
  await sleep(100);
  if (!/1 \\/ 3/.test(title())) throw new Error('did not pass the portrait Pin: ' + title());
  key('ArrowRight');
  await waitFor(() => /2 \\/ 3/.test(title()), 'back on the image Pin');
  key('ArrowRight');
  await waitFor(() => /3 \\/ 3/.test(title()) && shown() && players.length > before, 'player of the Pin stopped at');
  observer.disconnect();
  if (mounted.length !== 1 || !mounted[0].endsWith('9000000000003') || players.length !== before + 1) throw new Error('paging past loaded a player: ' + JSON.stringify(mounted) + ' / ' + (players.length - before));

  key('Escape');
  await waitFor(() => !q('.image-viewer') && !q('iframe'), 'viewer closed');
  q('.toolbar-left button[aria-label="后退"]').click();
  await waitFor(() => qa('.pinterest-board-card').length === 2, 'board list again');
  qa('.pinterest-board-card')[1].click();
  await waitFor(() => qa('.pinterest-pin-card').length === 1, 'private board Pin');
  q('.pinterest-pin-card').dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true }));
  await waitFor(() => shown() && players.at(-1).search === '?id=9000000000005', 'a private board plays the Pin this one was saved from');
  if (q('.viewer-notice')) throw new Error('the private board Pin shows the Pinterest-only note over its player');

  window.fetch = realFetch;
  return { portrait, actual, landscape, players: players.length };
})()`;
