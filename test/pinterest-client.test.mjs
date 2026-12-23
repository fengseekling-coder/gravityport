import assert from "node:assert/strict";
import { createServer } from "node:http";
import { request } from "node:http";
import { mkdir, mkdtemp, readFile, stat, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createPinterestClient, normalizePinterestPin } from "../lib/pinterest/client.mjs";

// OpenAPI-shaped video fixtures (Pinterest API v5 PinMediaWithVideo /
// VideoMetadataWithItemType / ImageMetadata). The MP4 address is the one in
// Pinterest's own OpenAPI example; video_url and video_url_hls are limited
// fields most apps receive as null.
const VIDEO_MP4 = "https://v1.pinimg.com/videos/iht/expMp4/d5/22/21/d52221bda196fd4e95a4ea3da0a71672_720w.mp4";
const VIDEO_HLS = "https://v1.pinimg.com/videos/iht/hls/d5/22/21/d52221bda196fd4e95a4ea3da0a71672.m3u8";
const VIDEO_COVER = "https://i.pinimg.com/videos/thumbnails/originals/d5/22/21/d52221bda196fd4e95a4ea3da0a71672.0000000.jpg";

function videoMedia(overrides = {}) {
  return {
    media_type: "video",
    cover_image_url: VIDEO_COVER,
    duration: 15400,
    width: 720,
    height: 1280,
    video_url: VIDEO_MP4,
    video_url_hls: VIDEO_HLS,
    images: {
      "1200x": { url: "https://i.pinimg.com/1200x/d5/cover.jpg", width: 1200, height: 2133 },
      "600x": { url: "https://i.pinimg.com/600x/d5/cover.jpg", width: 600, height: 1067 },
    },
    ...overrides,
  };
}

function videoItem(overrides = {}) {
  return {
    item_type: "video",
    cover_image_url: VIDEO_COVER,
    duration: 9000,
    width: 1080,
    height: 1920,
    video_url: VIDEO_MP4,
    video_url_hls: VIDEO_HLS,
    ...overrides,
  };
}

function imageItem(name, width = 1200, height = 900) {
  return {
    item_type: "image",
    title: null,
    description: null,
    link: null,
    images: {
      "1200x": { url: `https://i.pinimg.com/1200x/${name}.jpg`, width, height },
      "600x": { url: `https://i.pinimg.com/600x/${name}.jpg`, width: width / 2, height: height / 2 },
    },
  };
}

function httpFetch(url, options = {}) {
  return new Promise((resolve, reject) => {
    const parsedUrl = new URL(url);
    const reqOptions = {
      hostname: parsedUrl.hostname,
      port: parsedUrl.port,
      path: parsedUrl.pathname + parsedUrl.search,
      method: options.method || "GET",
      headers: options.headers || {},
    };

    const req = request(reqOptions, (res) => {
      let data = "";
      res.on("data", (chunk) => { data += chunk; });
      res.on("end", () => {
        resolve({
          ok: res.statusCode >= 200 && res.statusCode < 300,
          status: res.statusCode,
          statusText: res.statusMessage,
          headers: new Map(Object.entries(res.headers)),
          json: async () => JSON.parse(data),
          text: async () => data,
        });
      });
    });

    req.on("error", reject);

    if (options.body) {
      req.write(options.body);
    }

    req.end();
  });
}

// Fake Pinterest API and token service.
function createFakeServices() {
  const requestLog = [];
  let pinterestRequestCount = 0;

  const fakeTokenServer = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => { body += chunk; });
    req.on("end", () => {
      try {
        const data = JSON.parse(body);

        if (data.grant === "authorization_code") {
          if (data.code === "valid_code") {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({
              access_token: "access_token_123",
              refresh_token: "refresh_token_123",
              expires_in: 2592000,
              refresh_token_expires_in: 5184000,
              scope: "user_accounts:read,boards:read",
            }));
          } else {
            res.writeHead(502, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "pinterest_rejected", status: 401 }));
          }
        } else if (data.grant === "refresh_token") {
          if (data.refresh_token.includes("rejected")) {
            res.writeHead(502, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "pinterest_rejected", status: 401 }));
          } else {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({
              access_token: "new_access_token",
              refresh_token: "new_refresh_token",
              expires_in: 2592000,
              refresh_token_expires_in: 5184000,
              scope: "user_accounts:read,boards:read",
            }));
          }
        }
      } catch {
        res.writeHead(400);
        res.end();
      }
    });
  });

  const fakePinterestApi = createServer((req, res) => {
    requestLog.push({ url: req.url });
    pinterestRequestCount++;

    const auth = req.headers.authorization;

    if (req.url === "/user_account") {
      if (auth?.includes("access_token") || auth?.includes("new_access_token")) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ username: "testuser" }));
      } else {
        res.writeHead(401);
        res.end();
      }
    } else if (req.url.startsWith("/boards")) {
      if (!auth?.includes("token")) {
        res.writeHead(401);
        res.end();
        return;
      }

      if (req.url.includes("/123/pins")) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          items: [{
            id: "pin1",
            title: "Pin 1",
            board_id: "123",
            media: {
              images: {
                "1200x": { url: "https://i.pinimg.com/1200x/a.jpg", width: 1200, height: 800 },
                "600x": { url: "https://i.pinimg.com/600x/a.jpg", width: 600, height: 400 },
              },
            },
          }],
          bookmark: "",
        }));
      } else if (req.url.includes("/999/pins")) {
        // Video pin
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          items: [{
            id: "vid1",
            title: "Video",
            board_id: "999",
            media: {
              media_type: "video",
              cover_image_url: "https://i.pinimg.com/cover.jpg",
              images: {
                "1200x": { url: "https://i.pinimg.com/1200x/v.jpg", width: 1200, height: 800 },
                "600x": { url: "https://i.pinimg.com/600x/v.jpg", width: 600, height: 400 },
              },
            },
          }],
          bookmark: "",
        }));
      } else if (req.url.includes("/888/pins")) {
        // Multiple images
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          items: [{
            id: "multi1",
            media: {
              media_type: "multiple_images",
              items: [{
                images: {
                  "1200x": { url: "https://i.pinimg.com/1200x/m.jpg", width: 1200, height: 1000 },
                  "600x": { url: "https://i.pinimg.com/600x/m.jpg", width: 600, height: 500 },
                },
              }],
            },
          }],
          bookmark: "",
        }));
      } else if (req.url.includes("/555/pins")) {
        // A page of video Pins: playable, limited field withheld, off-CDN address.
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          items: [
            { id: "vplay", media: videoMedia() },
            { id: "vnull", media: videoMedia({ video_url: null, video_url_hls: null }) },
            { id: "vevil", media: videoMedia({ video_url: "https://evil.example/v.mp4", video_url_hls: "https://v1.pinimg.com.evil.example/v.m3u8" }) },
            { id: "vmulti", media: { media_type: "multiple_videos", items: [videoItem({ video_url: null })] } },
            { id: "img1", media: { media_type: "image", images: imageItem("plain").images } },
          ],
          bookmark: "",
        }));
      } else if (req.url.includes("/556/pins")) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          items: [{ id: "img2", media: { media_type: "image", images: imageItem("only").images } }],
          bookmark: "",
        }));
      } else if (req.url.includes("/777/pins")) {
        // No images
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          items: [{ id: "noimg", media: {} }],
          bookmark: "",
        }));
      } else {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          items: [
            { id: "123", name: "Board 1", privacy: "PUBLIC", pin_count: 10, media: { image_cover_url: "https://i.pinimg.com/c.jpg" } },
          ],
          bookmark: "",
        }));
      }
    } else {
      res.writeHead(404);
      res.end();
    }
  });

  return { fakeTokenServer, fakePinterestApi, requestLog, getPinterestRequestCount: () => pinterestRequestCount };
}

async function startServer(server) {
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve(server.address().port));
  });
}

function stopServer(server) {
  return new Promise((resolve) => server.close(() => resolve()));
}

test("Pinterest: full connection flow", async (t) => {
  const userDataDir = await mkdtemp(join(tmpdir(), "pinterest-"));
  t.after(() => rm(userDataDir, { recursive: true, force: true }));

  const { fakeTokenServer, fakePinterestApi } = createFakeServices();
  const tokenPort = await startServer(fakeTokenServer);
  const apiPort = await startServer(fakePinterestApi);
  t.after(() => Promise.all([stopServer(fakeTokenServer), stopServer(fakePinterestApi)]));

  const fetchImpl = httpFetch;

  const originalTokenUrl = process.env.MOSA_PINTEREST_TOKEN_URL;
  const originalApiBase = process.env.MOSA_PINTEREST_API_BASE;
  process.env.MOSA_PINTEREST_TOKEN_URL = `http://127.0.0.1:${tokenPort}`;
  process.env.MOSA_PINTEREST_API_BASE = `http://127.0.0.1:${apiPort}`;
  t.after(() => {
    process.env.MOSA_PINTEREST_TOKEN_URL = originalTokenUrl;
    process.env.MOSA_PINTEREST_API_BASE = originalApiBase;
  });

  const client = createPinterestClient({ userDataDir, fetchImpl });

  let status = await client.status();
  assert.equal(status.connected, false);

  const { authorizeUrl } = client.beginConnect({ port: 43517 });
  assert.match(authorizeUrl, /pinterest\.com\/oauth/);
  const state = new URL(authorizeUrl).searchParams.get("state");

  await client.completeConnect({ code: "valid_code", state });

  const tokenPath = join(userDataDir, "pinterest-auth.json");
  const tokenStats = await stat(tokenPath);
  assert.ok(tokenStats.isFile());

  if (process.platform !== "win32") {
    assert.equal(tokenStats.mode & 0o777, 0o600);
  }

  status = await client.status();
  assert.equal(status.connected, true);
  assert.equal(status.username, "testuser");
  assert.doesNotMatch(JSON.stringify(status), /access_token|refresh_token/);

  const tokenContent = JSON.parse(await readFile(tokenPath, "utf-8"));
  assert.equal(tokenContent.access_token, "access_token_123");
  assert.equal(tokenContent.username, "testuser");
});

test("Pinterest: state validation", async (t) => {
  const userDataDir = await mkdtemp(join(tmpdir(), "pinterest-"));
  t.after(() => rm(userDataDir, { recursive: true, force: true }));

  const { fakeTokenServer, fakePinterestApi } = createFakeServices();
  const tokenPort = await startServer(fakeTokenServer);
  const apiPort = await startServer(fakePinterestApi);
  t.after(() => Promise.all([stopServer(fakeTokenServer), stopServer(fakePinterestApi)]));

  const fetchImpl = httpFetch;

  const originalTokenUrl = process.env.MOSA_PINTEREST_TOKEN_URL;
  const originalApiBase = process.env.MOSA_PINTEREST_API_BASE;
  process.env.MOSA_PINTEREST_TOKEN_URL = `http://127.0.0.1:${tokenPort}`;
  process.env.MOSA_PINTEREST_API_BASE = `http://127.0.0.1:${apiPort}`;
  t.after(() => {
    process.env.MOSA_PINTEREST_TOKEN_URL = originalTokenUrl;
    process.env.MOSA_PINTEREST_API_BASE = originalApiBase;
  });

  const client = createPinterestClient({ userDataDir, fetchImpl });

  await assert.rejects(
    client.completeConnect({ code: "valid_code", state: "invalid" }),
    { code: "PINTEREST_STATE_INVALID" }
  );

  const { authorizeUrl } = client.beginConnect({ port: 43517 });
  const state = new URL(authorizeUrl).searchParams.get("state");
  await client.completeConnect({ code: "valid_code", state });

  await assert.rejects(
    client.completeConnect({ code: "valid_code", state }),
    { code: "PINTEREST_STATE_INVALID" }
  );
});

test("Pinterest: port mismatch", async (t) => {
  const userDataDir = await mkdtemp(join(tmpdir(), "pinterest-"));
  t.after(() => rm(userDataDir, { recursive: true, force: true }));

  const client = createPinterestClient({ userDataDir });

  assert.throws(
    () => client.beginConnect({ port: 9999 }),
    { code: "PINTEREST_PORT_MISMATCH" }
  );
});

test("Pinterest: token refresh and field normalization", async (t) => {
  const userDataDir = await mkdtemp(join(tmpdir(), "pinterest-"));
  t.after(() => rm(userDataDir, { recursive: true, force: true }));

  const { fakeTokenServer, fakePinterestApi } = createFakeServices();
  const tokenPort = await startServer(fakeTokenServer);
  const apiPort = await startServer(fakePinterestApi);
  t.after(() => Promise.all([stopServer(fakeTokenServer), stopServer(fakePinterestApi)]));

  const fetchImpl = httpFetch;

  const originalTokenUrl = process.env.MOSA_PINTEREST_TOKEN_URL;
  const originalApiBase = process.env.MOSA_PINTEREST_API_BASE;
  process.env.MOSA_PINTEREST_TOKEN_URL = `http://127.0.0.1:${tokenPort}`;
  process.env.MOSA_PINTEREST_API_BASE = `http://127.0.0.1:${apiPort}`;
  t.after(() => {
    process.env.MOSA_PINTEREST_TOKEN_URL = originalTokenUrl;
    process.env.MOSA_PINTEREST_API_BASE = originalApiBase;
  });

  const client = createPinterestClient({ userDataDir, fetchImpl });

  const { authorizeUrl } = client.beginConnect({ port: 43517 });
  const state = new URL(authorizeUrl).searchParams.get("state");
  await client.completeConnect({ code: "valid_code", state });

  const boards = await client.listBoards();
  assert.equal(boards.items[0].id, "123");
  assert.equal(boards.items[0].cover_url, "https://i.pinimg.com/c.jpg");

  const pins = await client.listBoardPins("123");
  assert.equal(pins.items[0].id, "pin1");
  assert.equal(pins.items[0].image.url, "https://i.pinimg.com/1200x/a.jpg");
  assert.equal(pins.items[0].thumbnail.url, "https://i.pinimg.com/600x/a.jpg");
  assert.equal(pins.items[0].pin_url, "https://www.pinterest.com/pin/pin1/");

  const videoPins = await client.listBoardPins("999");
  assert.equal(videoPins.items[0].media_type, "video");
  assert.equal(videoPins.items[0].video_cover_url, "https://i.pinimg.com/cover.jpg");

  const multiPins = await client.listBoardPins("888");
  assert.equal(multiPins.items[0].image.url, "https://i.pinimg.com/1200x/m.jpg");

  const noimgPins = await client.listBoardPins("777");
  assert.equal(noimgPins.items[0].image, null);
});

test("Pinterest: caching and disconnect", async (t) => {
  const userDataDir = await mkdtemp(join(tmpdir(), "pinterest-"));
  t.after(() => rm(userDataDir, { recursive: true, force: true }));

  const { fakeTokenServer, fakePinterestApi, getPinterestRequestCount } = createFakeServices();
  const tokenPort = await startServer(fakeTokenServer);
  const apiPort = await startServer(fakePinterestApi);
  t.after(() => Promise.all([stopServer(fakeTokenServer), stopServer(fakePinterestApi)]));

  const fetchImpl = httpFetch;

  const originalTokenUrl = process.env.MOSA_PINTEREST_TOKEN_URL;
  const originalApiBase = process.env.MOSA_PINTEREST_API_BASE;
  process.env.MOSA_PINTEREST_TOKEN_URL = `http://127.0.0.1:${tokenPort}`;
  process.env.MOSA_PINTEREST_API_BASE = `http://127.0.0.1:${apiPort}`;
  t.after(() => {
    process.env.MOSA_PINTEREST_TOKEN_URL = originalTokenUrl;
    process.env.MOSA_PINTEREST_API_BASE = originalApiBase;
  });

  const client = createPinterestClient({ userDataDir, fetchImpl });

  const { authorizeUrl } = client.beginConnect({ port: 43517 });
  const state = new URL(authorizeUrl).searchParams.get("state");
  await client.completeConnect({ code: "valid_code", state });

  const countBefore = getPinterestRequestCount();
  await client.listBoards();
  const countAfter1 = getPinterestRequestCount();
  assert.equal(countAfter1 - countBefore, 1);

  await client.listBoards();
  const countAfter2 = getPinterestRequestCount();
  assert.equal(countAfter2 - countAfter1, 0);

  await client.disconnect();
  await assert.rejects(stat(join(userDataDir, "pinterest-auth.json")), { code: "ENOENT" });

  const status = await client.status();
  assert.equal(status.connected, false);
});

test("Pinterest: invalid board ID", async (t) => {
  const userDataDir = await mkdtemp(join(tmpdir(), "pinterest-"));
  t.after(() => rm(userDataDir, { recursive: true, force: true }));

  const { fakeTokenServer, fakePinterestApi, getPinterestRequestCount } = createFakeServices();
  const tokenPort = await startServer(fakeTokenServer);
  const apiPort = await startServer(fakePinterestApi);
  t.after(() => Promise.all([stopServer(fakeTokenServer), stopServer(fakePinterestApi)]));

  const fetchImpl = httpFetch;

  const originalTokenUrl = process.env.MOSA_PINTEREST_TOKEN_URL;
  const originalApiBase = process.env.MOSA_PINTEREST_API_BASE;
  process.env.MOSA_PINTEREST_TOKEN_URL = `http://127.0.0.1:${tokenPort}`;
  process.env.MOSA_PINTEREST_API_BASE = `http://127.0.0.1:${apiPort}`;
  t.after(() => {
    process.env.MOSA_PINTEREST_TOKEN_URL = originalTokenUrl;
    process.env.MOSA_PINTEREST_API_BASE = originalApiBase;
  });

  const client = createPinterestClient({ userDataDir, fetchImpl });

  const { authorizeUrl } = client.beginConnect({ port: 43517 });
  const state = new URL(authorizeUrl).searchParams.get("state");
  await client.completeConnect({ code: "valid_code", state });

  const countBefore = getPinterestRequestCount();

  await assert.rejects(
    client.listBoardPins("../etc/passwd"),
    { code: "PINTEREST_BAD_ID" }
  );

  assert.equal(getPinterestRequestCount(), countBefore);
});

test("Pinterest: no sensitive data in logs", async (t) => {
  const userDataDir = await mkdtemp(join(tmpdir(), "pinterest-"));
  t.after(() => rm(userDataDir, { recursive: true, force: true }));

  const { fakeTokenServer, fakePinterestApi } = createFakeServices();
  const tokenPort = await startServer(fakeTokenServer);
  const apiPort = await startServer(fakePinterestApi);
  t.after(() => Promise.all([stopServer(fakeTokenServer), stopServer(fakePinterestApi)]));

  const logs = [];
  const originalLog = console.log;
  const originalWarn = console.warn;
  const originalError = console.error;
  console.log = (...args) => logs.push(args.join(" "));
  console.warn = (...args) => logs.push(args.join(" "));
  console.error = (...args) => logs.push(args.join(" "));
  t.after(() => {
    console.log = originalLog;
    console.warn = originalWarn;
    console.error = originalError;
  });

  const fetchImpl = httpFetch;

  const originalTokenUrl = process.env.MOSA_PINTEREST_TOKEN_URL;
  const originalApiBase = process.env.MOSA_PINTEREST_API_BASE;
  process.env.MOSA_PINTEREST_TOKEN_URL = `http://127.0.0.1:${tokenPort}`;
  process.env.MOSA_PINTEREST_API_BASE = `http://127.0.0.1:${apiPort}`;
  t.after(() => {
    process.env.MOSA_PINTEREST_TOKEN_URL = originalTokenUrl;
    process.env.MOSA_PINTEREST_API_BASE = originalApiBase;
  });

  const client = createPinterestClient({ userDataDir, fetchImpl });

  const { authorizeUrl } = client.beginConnect({ port: 43517 });
  const state = new URL(authorizeUrl).searchParams.get("state");
  await client.completeConnect({ code: "valid_code", state });
  await client.listBoards();

  const allLogs = logs.join("\n");
  assert.doesNotMatch(allLogs, /valid_code/);
  assert.doesNotMatch(allLogs, /access_token_123/);
  assert.doesNotMatch(allLogs, /refresh_token_123/);
  assert.doesNotMatch(allLogs, new RegExp(state));
});

test("Pinterest: refresh without new refresh_token keeps original value", async (t) => {
  const userDataDir = await mkdtemp(join(tmpdir(), "pinterest-"));
  t.after(() => rm(userDataDir, { recursive: true, force: true }));

  const { fakeTokenServer, fakePinterestApi } = createFakeServices();
  const tokenPort = await startServer(fakeTokenServer);
  const apiPort = await startServer(fakePinterestApi);
  t.after(() => Promise.all([stopServer(fakeTokenServer), stopServer(fakePinterestApi)]));

  // Create a custom token server that doesn't return refresh_token on refresh
  const customTokenServer = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => { body += chunk; });
    req.on("end", () => {
      try {
        const data = JSON.parse(body);
        if (data.grant === "authorization_code") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({
            access_token: "access_token_123",
            refresh_token: "refresh_token_123",
            expires_in: 2592000,
            refresh_token_expires_in: 5184000,
            scope: "user_accounts:read,boards:read",
          }));
        } else if (data.grant === "refresh_token") {
          // Don't return new refresh_token or refresh_token_expires_in
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({
            access_token: "refreshed_access_token",
            expires_in: 2592000,
            scope: "user_accounts:read,boards:read",
          }));
        }
      } catch {
        res.writeHead(400);
        res.end();
      }
    });
  });

  const customTokenPort = await startServer(customTokenServer);
  t.after(() => Promise.all([stopServer(customTokenServer), stopServer(fakePinterestApi)]));

  const fetchImpl = httpFetch;

  const originalTokenUrl = process.env.MOSA_PINTEREST_TOKEN_URL;
  const originalApiBase = process.env.MOSA_PINTEREST_API_BASE;
  process.env.MOSA_PINTEREST_TOKEN_URL = `http://127.0.0.1:${customTokenPort}`;
  process.env.MOSA_PINTEREST_API_BASE = `http://127.0.0.1:${apiPort}`;
  t.after(() => {
    process.env.MOSA_PINTEREST_TOKEN_URL = originalTokenUrl;
    process.env.MOSA_PINTEREST_API_BASE = originalApiBase;
  });

  const client = createPinterestClient({ userDataDir, fetchImpl });
  const { authorizeUrl } = client.beginConnect({ port: 43517 });
  const state = new URL(authorizeUrl).searchParams.get("state");

  await client.completeConnect({ code: "valid_code", state });

  const tokenPath = join(userDataDir, "pinterest-auth.json");
  let tokenContent = JSON.parse(await readFile(tokenPath, "utf-8"));
  const originalRefreshToken = tokenContent.refresh_token;
  const originalRefreshExpires = tokenContent.refresh_expires_at;

  // Trigger refresh by simulating access token near expiry (but refresh token still valid)
  const futureTime = Date.now() + (29 * 24 * 60 * 60 * 1000); // 29 days later
  const clientWithFuture = createPinterestClient({
    userDataDir,
    fetchImpl,
    now: () => futureTime,
  });

  await clientWithFuture.listBoards();

  tokenContent = JSON.parse(await readFile(tokenPath, "utf-8"));
  assert.equal(tokenContent.refresh_token, originalRefreshToken);
  assert.equal(tokenContent.refresh_expires_at, originalRefreshExpires);
  assert.equal(tokenContent.access_token, "refreshed_access_token");
});

test("Pinterest: status when not connected has needsReconnect false", async (t) => {
  const userDataDir = await mkdtemp(join(tmpdir(), "pinterest-"));
  t.after(() => rm(userDataDir, { recursive: true, force: true }));

  const client = createPinterestClient({ userDataDir });

  const status = await client.status();
  assert.equal(status.connected, false);
  assert.equal(status.needsReconnect, false);
});

// ---------------------------------------------------------------------------
// Pin media normalization (all five media types) and video diagnostics
// ---------------------------------------------------------------------------

test("Pinterest pins: a video Pin keeps a playable MP4 address and its stills", () => {
  const pin = normalizePinterestPin({ id: "v1", media: videoMedia() });
  assert.equal(pin.media_type, "video");
  assert.equal(pin.lead_media_type, "video");
  assert.deepEqual(pin.video, { url: VIDEO_MP4, kind: "mp4", width: 720, height: 1280, duration_ms: 15400 });
  assert.equal(pin.image.url, "https://i.pinimg.com/1200x/d5/cover.jpg");
  assert.equal(pin.thumbnail.url, "https://i.pinimg.com/600x/d5/cover.jpg");
  assert.equal(pin.video_cover_url, VIDEO_COVER);
});

test("Pinterest pins: without video_url (the limited field) the cover stays and video is null", () => {
  const pin = normalizePinterestPin({ id: "v2", media: videoMedia({ video_url: null, video_url_hls: null }) });
  assert.equal(pin.video, null);
  assert.equal(pin.lead_media_type, "video");
  assert.equal(pin.video_cover_url, VIDEO_COVER);
  assert.equal(pin.image.url, "https://i.pinimg.com/1200x/d5/cover.jpg");
  assert.equal(pin.thumbnail.width, 600);
});

test("Pinterest pins: an HLS-only video is kind hls", () => {
  const pin = normalizePinterestPin({ id: "v3", media: videoMedia({ video_url: null }) });
  assert.deepEqual(pin.video, { url: VIDEO_HLS, kind: "hls", width: 720, height: 1280, duration_ms: 15400 });
});

test("Pinterest pins: video addresses off https://v1.pinimg.com are dropped", () => {
  const rejected = [
    "http://v1.pinimg.com/videos/a_720w.mp4",
    "https://v2.pinimg.com/videos/a_720w.mp4",
    "https://i.pinimg.com/videos/a_720w.mp4",
    "https://evil.example/videos/a_720w.mp4",
    "https://v1.pinimg.com.evil.example/videos/a_720w.mp4",
    "https://v1.pinimg.com:8443/videos/a_720w.mp4",
    "https://user:pass@v1.pinimg.com/videos/a_720w.mp4",
    `https://v1.pinimg.com/videos/${"a".repeat(2100)}.mp4`,
    "javascript:alert(1)",
    "not a url",
    42,
    { url: VIDEO_MP4 },
  ];
  for (const value of rejected) {
    const report = { total: 0, playable: 0, droppedHosts: [] };
    const pin = normalizePinterestPin({ id: "vx", media: videoMedia({ video_url: value, video_url_hls: null }) }, report);
    assert.equal(pin.video, null, String(typeof value === "string" ? value.slice(0, 60) : JSON.stringify(value)));
    assert.equal(pin.video_cover_url, VIDEO_COVER, "the cover survives a dropped address");
    assert.equal(report.total, 1);
    assert.equal(report.playable, 0);
    assert.equal(report.droppedHosts.length, 1);
  }
  // A rejected MP4 falls through to a valid HLS address.
  const fallback = normalizePinterestPin({ id: "vy", media: videoMedia({ video_url: "https://evil.example/a.mp4" }) });
  assert.equal(fallback.video.kind, "hls");
  assert.equal(fallback.video.url, VIDEO_HLS);
});

test("Pinterest pins: a cover-only video is sized by the video, not 0 x 0", () => {
  const pin = normalizePinterestPin({ id: "v4", media: videoMedia({ images: undefined, video_url: null, video_url_hls: null }) });
  assert.deepEqual(pin.image, { url: VIDEO_COVER, width: 720, height: 1280 });
  assert.deepEqual(pin.thumbnail, { url: VIDEO_COVER, width: 720, height: 1280 });
  // Pinterest sends null sizes while a video is still processing: 0 means unknown.
  const processing = normalizePinterestPin({ id: "v5", media: videoMedia({ images: undefined, width: null, height: null, duration: null }) });
  assert.deepEqual(processing.image, { url: VIDEO_COVER, width: 0, height: 0 });
  assert.deepEqual(processing.video, { url: VIDEO_MP4, kind: "mp4", width: 0, height: 0, duration_ms: 0 });
});

test("Pinterest pins: multiple_videos shows its first video's cover and video", () => {
  const pin = normalizePinterestPin({
    id: "mv",
    media: { media_type: "multiple_videos", items: [videoItem(), videoItem({ cover_image_url: "https://i.pinimg.com/second.jpg", video_url: "https://v1.pinimg.com/videos/second_720w.mp4" })] },
  });
  assert.equal(pin.lead_media_type, "video");
  assert.deepEqual(pin.image, { url: VIDEO_COVER, width: 1080, height: 1920 });
  assert.deepEqual(pin.thumbnail, { url: VIDEO_COVER, width: 1080, height: 1920 });
  assert.deepEqual(pin.video, { url: VIDEO_MP4, kind: "mp4", width: 1080, height: 1920, duration_ms: 9000 });
  assert.equal(pin.video_cover_url, VIDEO_COVER);
});

test("Pinterest pins: multiple_mixed opening on an image shows that image and keeps the first video", () => {
  const pin = normalizePinterestPin({
    id: "mx1",
    media: { media_type: "multiple_mixed", items: [imageItem("first"), videoItem({ video_url: null }), imageItem("second")] },
  });
  assert.equal(pin.lead_media_type, "image");
  assert.equal(pin.image.url, "https://i.pinimg.com/1200x/first.jpg");
  assert.equal(pin.thumbnail.url, "https://i.pinimg.com/600x/first.jpg");
  assert.deepEqual(pin.video, { url: VIDEO_HLS, kind: "hls", width: 1080, height: 1920, duration_ms: 9000 });
  assert.equal(pin.video_cover_url, VIDEO_COVER);
});

test("Pinterest pins: an image lead missing a rendition uses its other one, never a video cover", () => {
  const only = (name, size) => ({ item_type: "image", images: { [size]: { url: `https://i.pinimg.com/${size}/${name}.jpg`, width: 1200, height: 900 } } });
  // The reviewer's case: the first image has only 1200x, a video follows.
  const no600 = normalizePinterestPin({ id: "mx4", media: { media_type: "multiple_mixed", items: [only("first", "1200x"), videoItem({ width: 720, height: 1280 })] } });
  assert.equal(no600.lead_media_type, "image");
  assert.deepEqual(no600.image, { url: "https://i.pinimg.com/1200x/first.jpg", width: 1200, height: 900 });
  assert.deepEqual(no600.thumbnail, { url: "https://i.pinimg.com/1200x/first.jpg", width: 1200, height: 900 });
  assert.equal(no600.video.url, VIDEO_MP4, "the video is still carried");
  const no1200 = normalizePinterestPin({ id: "mx5", media: { media_type: "multiple_mixed", items: [only("first", "600x"), videoItem()] } });
  assert.deepEqual([no1200.image.url, no1200.thumbnail.url], ["https://i.pinimg.com/600x/first.jpg", "https://i.pinimg.com/600x/first.jpg"]);
  // An image lead with no renditions at all stays without a still rather than borrowing the video's cover.
  const bareImage = normalizePinterestPin({ id: "mx6", media: { media_type: "multiple_mixed", items: [{ item_type: "image", images: {} }, videoItem()] } });
  assert.deepEqual([bareImage.lead_media_type, bareImage.image, bareImage.thumbnail], ["image", null, null]);
  // The same rule holds for single images and multiple_images.
  const single = normalizePinterestPin({ id: "i5", media: { media_type: "image", images: only("solo", "1200x").images } });
  assert.equal(single.thumbnail.url, "https://i.pinimg.com/1200x/solo.jpg");
  const multi = normalizePinterestPin({ id: "i6", media: { media_type: "multiple_images", items: [only("a", "600x"), imageItem("b")] } });
  assert.equal(multi.image.url, "https://i.pinimg.com/600x/a.jpg");
  // A video lead still fills a missing rendition with its cover, sized by the video.
  const videoLead = normalizePinterestPin({ id: "v6", media: videoMedia({ images: { "600x": { url: "https://i.pinimg.com/600x/d5/cover.jpg", width: 600, height: 1067 } } }) });
  assert.deepEqual(videoLead.image, { url: VIDEO_COVER, width: 720, height: 1280 });
  assert.equal(videoLead.thumbnail.url, "https://i.pinimg.com/600x/d5/cover.jpg");
});

test("Pinterest pins: multiple_mixed opening on a video shows that video's cover", () => {
  const pin = normalizePinterestPin({
    id: "mx2",
    media: { media_type: "multiple_mixed", items: [videoItem({ video_url: null, video_url_hls: null }), imageItem("after")] },
  });
  assert.equal(pin.lead_media_type, "video");
  assert.equal(pin.video, null);
  assert.deepEqual(pin.image, { url: VIDEO_COVER, width: 1080, height: 1920 });
  assert.equal(pin.video_cover_url, VIDEO_COVER);
  // A lead video without any cover falls back to the Pin's first image.
  const noCover = normalizePinterestPin({
    id: "mx3",
    media: { media_type: "multiple_mixed", items: [videoItem({ cover_image_url: undefined }), imageItem("fallback")] },
  });
  assert.equal(noCover.lead_media_type, "video");
  assert.equal(noCover.image.url, "https://i.pinimg.com/1200x/fallback.jpg");
  assert.equal(noCover.video.url, VIDEO_MP4);
});

test("Pinterest pins: the Pin a Pin was saved from is kept as a digits-only id, and counted in the video diagnostics", () => {
  const report = { total: 0, playable: 0, sourced: 0, droppedHosts: [] };
  const source = (parent_pin_id) => normalizePinterestPin({ id: "1", parent_pin_id, media: videoMedia({ video_url: null, video_url_hls: null }) }, report).source_pin_id;
  assert.equal(source("9000000000002"), "9000000000002");
  for (const none of [undefined, null, "", "0x1", "12 ", "../x", {}]) assert.equal(source(none), "", String(none));
  assert.deepEqual([report.total, report.sourced], [8, 1]);
});

test("Pinterest pins: image, multiple_images and media-less Pins are unchanged and carry no video", () => {
  const image = normalizePinterestPin({ id: "i1", media: { media_type: "image", images: imageItem("one").images } });
  assert.equal(image.lead_media_type, "image");
  assert.equal(image.image.url, "https://i.pinimg.com/1200x/one.jpg");
  assert.equal(image.video, null);
  assert.equal(image.video_cover_url, "");
  const multi = normalizePinterestPin({ id: "i2", media: { media_type: "multiple_images", items: [imageItem("a"), imageItem("b")] } });
  assert.equal(multi.image_count, 2);
  assert.equal(image.image_count, undefined);
  assert.equal(multi.image.url, "https://i.pinimg.com/1200x/a.jpg");
  assert.equal(multi.video, null);
  const bare = normalizePinterestPin({ id: "i3" });
  assert.deepEqual([bare.image, bare.thumbnail, bare.video, bare.lead_media_type], [null, null, null, "image"]);
  // Empty multi-item Pins no longer leave a Pin without any picture or crash.
  const emptyVideos = normalizePinterestPin({ id: "i4", media: { media_type: "multiple_videos", items: [] } });
  assert.deepEqual([emptyVideos.image, emptyVideos.video, emptyVideos.lead_media_type], [null, null, "video"]);
});

test("Pinterest: one diagnostics line per fetched page with video Pins, no ids or addresses", async (t) => {
  const userDataDir = await mkdtemp(join(tmpdir(), "pinterest-"));
  t.after(() => rm(userDataDir, { recursive: true, force: true }));

  const { fakeTokenServer, fakePinterestApi } = createFakeServices();
  const tokenPort = await startServer(fakeTokenServer);
  const apiPort = await startServer(fakePinterestApi);
  t.after(() => Promise.all([stopServer(fakeTokenServer), stopServer(fakePinterestApi)]));

  const originalTokenUrl = process.env.MOSA_PINTEREST_TOKEN_URL;
  const originalApiBase = process.env.MOSA_PINTEREST_API_BASE;
  process.env.MOSA_PINTEREST_TOKEN_URL = `http://127.0.0.1:${tokenPort}`;
  process.env.MOSA_PINTEREST_API_BASE = `http://127.0.0.1:${apiPort}`;
  t.after(() => {
    process.env.MOSA_PINTEREST_TOKEN_URL = originalTokenUrl;
    process.env.MOSA_PINTEREST_API_BASE = originalApiBase;
  });

  const lines = [];
  t.mock.method(console, "info", (...args) => lines.push(args.join(" ")));

  const client = createPinterestClient({ userDataDir, fetchImpl: httpFetch });
  const { authorizeUrl } = client.beginConnect({ port: 43517 });
  await client.completeConnect({ code: "valid_code", state: new URL(authorizeUrl).searchParams.get("state") });

  const page = await client.listBoardPins("555");
  assert.deepEqual(page.items.map((pin) => [pin.id, pin.video?.url ?? null]), [
    ["vplay", VIDEO_MP4],
    ["vnull", null],
    ["vevil", null],
    ["vmulti", VIDEO_HLS],
    ["img1", null],
  ]);
  assert.deepEqual(lines, ["[MOSA] Pinterest video pins: total=4 playable=2 sourced=0 droppedHosts=evil.example,v1.pinimg.com.evil.example"]);
  for (const leak of ["vplay", "vnull", "vevil", "vmulti", "img1", "555", "/videos/", "http", "testuser"]) {
    assert.ok(!lines[0].includes(leak), `diagnostics line leaks ${leak}`);
  }

  // Served from the in-memory cache: no second line. An image-only page: none.
  await client.listBoardPins("555");
  await client.listBoardPins("556");
  assert.equal(lines.length, 1);
});
