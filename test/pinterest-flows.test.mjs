import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdir, mkdtemp, writeFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createPinterestClient } from "../lib/pinterest/client.mjs";

async function startServer(server) {
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve(server.address().port));
  });
}

function stopServer(server) {
  return new Promise((resolve) => server.close(() => resolve()));
}

// 7. 速率限制：没有本机按天计数；只按响应头 x-ratelimit-remaining / reset 暂停
function seedToken(userDataDir) {
  return writeFile(join(userDataDir, "pinterest-auth.json"), JSON.stringify({
    access_token: "token123",
    refresh_token: "refresh123",
    access_expires_at: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString(),
    refresh_expires_at: new Date(Date.now() + 60 * 24 * 60 * 60 * 1000).toISOString(),
    scope: "test",
    username: "user1",
  }));
}

function fakeFetch(responses, calls) {
  return async (url) => {
    calls.push(url);
    const next = typeof responses === "function" ? responses(calls.length) : responses.shift();
    const headers = new Map(Object.entries(next.headers || {}).map(([k, v]) => [k.toLowerCase(), v]));
    return {
      status: next.status ?? 200,
      ok: (next.status ?? 200) >= 200 && (next.status ?? 200) < 300,
      headers: { get: (name) => headers.get(name.toLowerCase()) ?? null },
      json: async () => {
        if (next.badJson) throw new Error("bad json");
        return next.body ?? { items: [], bookmark: "" };
      },
    };
  };
}

async function makeClient(options = {}) {
  const userDataDir = await mkdtemp(join(tmpdir(), "pinterest-rate-"));
  await seedToken(userDataDir);
  return { userDataDir, client: createPinterestClient({ userDataDir, ...options }) };
}

test("a thousand-plus requests are never stopped by the local machine", async () => {
  const calls = [];
  const { userDataDir, client } = await makeClient({
    fetchImpl: fakeFetch(() => ({ headers: { "x-ratelimit-remaining": "99", "x-ratelimit-reset": "1" } }), calls),
  });
  for (let i = 0; i < 1100; i++) {
    await client.listBoards({ bookmark: `page_${i}` });
  }
  assert.equal(calls.length, 1100);
  assert.equal("quota" in (await client.status()), false);
  await rm(userDataDir, { recursive: true, force: true });
});

test("remaining 0 with a short reset waits that long before the next request", async () => {
  const calls = [];
  const sleeps = [];
  let clock = 1_000_000;
  const responses = [
    { headers: { "x-ratelimit-limit": "100, 100;w=1, 1000;w=60", "x-ratelimit-remaining": "0", "x-ratelimit-reset": "3" } },
    { headers: { "x-ratelimit-remaining": "99", "x-ratelimit-reset": "1" } },
    { headers: { "x-ratelimit-remaining": "98", "x-ratelimit-reset": "1" } },
  ];
  const { userDataDir, client } = await makeClient({
    fetchImpl: fakeFetch(responses, calls),
    now: () => clock,
    sleep: async (ms) => { sleeps.push(ms); clock += ms; },
  });
  await client.listBoards({ bookmark: "a" });
  assert.deepEqual(sleeps, []);
  await client.listBoards({ bookmark: "b" });
  assert.deepEqual(sleeps, [3000]);
  assert.equal(calls.length, 2);
  // The hold is spent once waited out.
  await client.listBoards({ bookmark: "c" });
  assert.deepEqual(sleeps, [3000]);
  await rm(userDataDir, { recursive: true, force: true });
});

test("a reset that reads like an epoch holds requests for one minute at most", async () => {
  const calls = [];
  let clock = 1_000_000;
  const { userDataDir, client } = await makeClient({
    fetchImpl: fakeFetch([{ headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "1796400000" } }, {}], calls),
    now: () => clock,
    sleep: async () => {},
  });
  await client.listBoards({ bookmark: "a" });
  await assert.rejects(() => client.listBoards({ bookmark: "b" }), (err) => err.code === "PINTEREST_RATE_LIMITED");
  clock += 60_000;
  await client.listBoards({ bookmark: "b" });
  assert.equal(calls.length, 2);
  await rm(userDataDir, { recursive: true, force: true });
});

test("remaining 0 with a reset beyond the wait limit throws without sending", async () => {
  const calls = [];
  const sleeps = [];
  const clock = 1_000_000;
  const { userDataDir, client } = await makeClient({
    fetchImpl: fakeFetch([{ headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "45" } }], calls),
    now: () => clock,
    sleep: async (ms) => { sleeps.push(ms); },
  });
  await client.listBoards({ bookmark: "a" });
  await assert.rejects(() => client.listBoards({ bookmark: "b" }), (err) => err.code === "PINTEREST_RATE_LIMITED");
  assert.equal(calls.length, 1);
  assert.deepEqual(sleeps, []);
  // Disconnecting clears the hold.
  await client.disconnect();
  await seedToken(userDataDir);
  const second = createPinterestClient({ userDataDir, fetchImpl: fakeFetch([{}], calls), now: () => clock });
  await second.listBoards({ bookmark: "c" });
  assert.equal(calls.length, 2);
  await rm(userDataDir, { recursive: true, force: true });
});

test("disconnect clears a pending rate-limit hold", async () => {
  const calls = [];
  const clock = 1_000_000;
  const { userDataDir, client } = await makeClient({
    fetchImpl: fakeFetch([
      { headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "45" } },
      {},
    ], calls),
    now: () => clock,
  });
  await client.listBoards({ bookmark: "a" });
  await client.disconnect();
  await seedToken(userDataDir);
  await client.listBoards({ bookmark: "b" });
  assert.equal(calls.length, 2);
  await rm(userDataDir, { recursive: true, force: true });
});

test("missing or garbled rate-limit headers never block", async () => {
  const calls = [];
  const sleeps = [];
  const garbled = [
    {},
    { headers: { "x-ratelimit-remaining": "0" } },
    { headers: { "x-ratelimit-reset": "30" } },
    { headers: { "x-ratelimit-remaining": "abc", "x-ratelimit-reset": "xyz" } },
    { headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "soon" } },
  ];
  const { userDataDir, client } = await makeClient({
    fetchImpl: fakeFetch([...garbled, {}], calls),
    now: () => 1_000_000,
    sleep: async (ms) => { sleeps.push(ms); },
  });
  for (let i = 0; i < garbled.length + 1; i++) {
    await client.listBoards({ bookmark: `p${i}` });
  }
  assert.equal(calls.length, garbled.length + 1);
  assert.deepEqual(sleeps, []);
  await rm(userDataDir, { recursive: true, force: true });
});

test("403 throws PINTEREST_ACCESS_DENIED with the numeric Pinterest code and a clean log line", async () => {
  const warnings = [];
  const originalWarn = console.warn;
  console.warn = (...args) => warnings.push(args.join(" "));
  try {
    const cases = [
      { call: (c) => c.listBoards({ bookmark: "" }), kind: "boards" },
      { call: (c) => c.listBoardPins("1234567890"), kind: "pins" },
    ];
    for (const { call, kind } of cases) {
      const calls = [];
      const { userDataDir, client } = await makeClient({
        fetchImpl: fakeFetch([{ status: 403, body: { code: 29, message: "secret board text @someone" } }], calls),
      });
      await assert.rejects(() => call(client), (err) => err.code === "PINTEREST_ACCESS_DENIED" && err.pinterestCode === 29);
      const line = warnings.at(-1);
      assert.match(line, /403/);
      assert.match(line, /29/);
      assert.match(line, new RegExp(kind));
      assert.doesNotMatch(line, /1234567890|token123|user1|secret|someone/);
      await rm(userDataDir, { recursive: true, force: true });
    }

    // Unreadable body or non-numeric code: still denied, no code.
    for (const next of [{ status: 403, badJson: true }, { status: 403, body: { code: "29" } }]) {
      const { userDataDir, client } = await makeClient({ fetchImpl: fakeFetch([next], []) });
      await assert.rejects(() => client.listBoards(), (err) => err.code === "PINTEREST_ACCESS_DENIED" && err.pinterestCode === undefined);
      await rm(userDataDir, { recursive: true, force: true });
    }

    // 403 on the retry after a 401 (token refresh in between) and after a 429.
    for (const sequence of [
      [{ status: 401 }, { body: { access_token: "n", expires_in: 3600, refresh_token: "r" } }, { status: 403, body: { code: 7 } }],
      [{ status: 429 }, { status: 403, body: { code: 7 } }],
    ]) {
      const { userDataDir, client } = await makeClient({
        fetchImpl: fakeFetch(sequence, []),
        sleep: async () => {},
      });
      await assert.rejects(() => client.listBoards(), (err) => err.code === "PINTEREST_ACCESS_DENIED" && err.pinterestCode === 7);
      await rm(userDataDir, { recursive: true, force: true });
    }
  } finally {
    console.warn = originalWarn;
  }
});

// 8. 429 测试：Retry-After: 1 重试成功；连续两次 429 失败；日期字符串按 2 秒
test("429 with numeric Retry-After retries once", async (t) => {
  const userDataDir = await mkdtemp(join(tmpdir(), "pinterest-429-"));

  await mkdir(userDataDir, { recursive: true });
  await writeFile(join(userDataDir, "pinterest-auth.json"), JSON.stringify({
    access_token: "token123",
    refresh_token: "refresh123",
    access_expires_at: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString(),
    refresh_expires_at: new Date(Date.now() + 60 * 24 * 60 * 60 * 1000).toISOString(),
    scope: "test",
    username: "user1",
  }));

  let requestCount = 0;
  const pinterest = createServer((req, res) => {
    requestCount++;
    const auth = req.headers.authorization;
    if (!auth?.includes("token")) {
      res.writeHead(401);
      res.end();
      return;
    }

    if (requestCount === 1) {
      res.writeHead(429, { "Retry-After": "1", "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "rate_limited" }));
    } else {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ items: [], bookmark: "" }));
    }
  });

  let sleepTime = 0;
  const mockSleep = (ms) => {
    sleepTime = ms;
    return Promise.resolve();
  };

  const pinterestPort = await startServer(pinterest);
  process.env.MOSA_PINTEREST_API_BASE = `http://127.0.0.1:${pinterestPort}`;

  const client = createPinterestClient({ userDataDir, sleep: mockSleep });
  const result = await client.listBoards();

  assert(result.items !== undefined);
  assert.equal(sleepTime, 1000, "Should sleep for 1 second");

  delete process.env.MOSA_PINTEREST_API_BASE;
  await stopServer(pinterest);
  await rm(userDataDir, { recursive: true, force: true });
});

test("consecutive 429 responses throw PINTEREST_RATE_LIMITED", async (t) => {
  const userDataDir = await mkdtemp(join(tmpdir(), "pinterest-429-limit-"));

  await mkdir(userDataDir, { recursive: true });
  await writeFile(join(userDataDir, "pinterest-auth.json"), JSON.stringify({
    access_token: "token123",
    refresh_token: "refresh123",
    access_expires_at: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString(),
    refresh_expires_at: new Date(Date.now() + 60 * 24 * 60 * 60 * 1000).toISOString(),
    scope: "test",
    username: "user1",
  }));

  const pinterest = createServer((req, res) => {
    const auth = req.headers.authorization;
    if (!auth?.includes("token")) {
      res.writeHead(401);
      res.end();
      return;
    }
    res.writeHead(429, { "Retry-After": "1", "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "rate_limited" }));
  });

  const mockSleep = () => Promise.resolve();

  const pinterestPort = await startServer(pinterest);
  process.env.MOSA_PINTEREST_API_BASE = `http://127.0.0.1:${pinterestPort}`;

  const client = createPinterestClient({ userDataDir, sleep: mockSleep });

  await assert.rejects(
    () => client.listBoards(),
    (err) => err.code === "PINTEREST_RATE_LIMITED"
  );

  delete process.env.MOSA_PINTEREST_API_BASE;
  await stopServer(pinterest);
  await rm(userDataDir, { recursive: true, force: true });
});

test("429 with date string Retry-After defaults to 2 seconds", async (t) => {
  const userDataDir = await mkdtemp(join(tmpdir(), "pinterest-429-date-"));

  await mkdir(userDataDir, { recursive: true });
  await writeFile(join(userDataDir, "pinterest-auth.json"), JSON.stringify({
    access_token: "token123",
    refresh_token: "refresh123",
    access_expires_at: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString(),
    refresh_expires_at: new Date(Date.now() + 60 * 24 * 60 * 60 * 1000).toISOString(),
    scope: "test",
    username: "user1",
  }));

  let requestCount = 0;
  const pinterest = createServer((req, res) => {
    requestCount++;
    const auth = req.headers.authorization;
    if (!auth?.includes("token")) {
      res.writeHead(401);
      res.end();
      return;
    }

    if (requestCount === 1) {
      res.writeHead(429, { "Retry-After": "Wed, 21 Oct 2026 07:28:00 GMT", "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "rate_limited" }));
    } else {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ items: [], bookmark: "" }));
    }
  });

  let sleepTime = 0;
  const mockSleep = (ms) => {
    sleepTime = ms;
    return Promise.resolve();
  };

  const pinterestPort = await startServer(pinterest);
  process.env.MOSA_PINTEREST_API_BASE = `http://127.0.0.1:${pinterestPort}`;

  const client = createPinterestClient({ userDataDir, sleep: mockSleep });
  const result = await client.listBoards();

  assert(result.items !== undefined);
  assert.equal(sleepTime, 2000, "Should default to 2 seconds for date string");

  delete process.env.MOSA_PINTEREST_API_BASE;
  await stopServer(pinterest);
  await rm(userDataDir, { recursive: true, force: true });
});

// 9. state 过期与重复使用
test("expired state rejects completeConnect", async (t) => {
  const userDataDir = await mkdtemp(join(tmpdir(), "pinterest-state-exp-"));

  await mkdir(userDataDir, { recursive: true });

  const tokenServer = createServer((req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({
      access_token: "token123",
      refresh_token: "refresh123",
      expires_in: 2592000,
      refresh_token_expires_in: 5184000,
      scope: "test",
    }));
  });

  const pinterestApi = createServer((req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ username: "user1" }));
  });

  const tokenPort = await startServer(tokenServer);
  const apiPort = await startServer(pinterestApi);

  process.env.MOSA_PINTEREST_TOKEN_URL = `http://127.0.0.1:${tokenPort}`;
  process.env.MOSA_PINTEREST_API_BASE = `http://127.0.0.1:${apiPort}`;

  // Use now that's 11+ minutes in the future
  const nowBase = Date.now();
  const client = createPinterestClient({ userDataDir, now: () => nowBase });
  const { authorizeUrl } = client.beginConnect({ port: 43517 });
  const stateMatch = authorizeUrl.match(/state=([^&]+)/);
  const state = stateMatch[1];

  // Try with state after expiry (10 minute validity, simulate 11 minutes)
  const clientExpired = createPinterestClient({ userDataDir, now: () => nowBase + 11 * 60 * 1000 });

  await assert.rejects(
    () => clientExpired.completeConnect({ code: "valid_code", state }),
    (err) => err.code === "PINTEREST_STATE_INVALID"
  );

  // Token file should not exist
  await assert.rejects(() => readFile(join(userDataDir, "pinterest-auth.json")));

  delete process.env.MOSA_PINTEREST_TOKEN_URL;
  delete process.env.MOSA_PINTEREST_API_BASE;
  await stopServer(tokenServer);
  await stopServer(pinterestApi);
  await rm(userDataDir, { recursive: true, force: true });
});

test("reusing same state twice fails", async (t) => {
  const userDataDir = await mkdtemp(join(tmpdir(), "pinterest-state-reuse-"));

  await mkdir(userDataDir, { recursive: true });

  const tokenServer = createServer((req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({
      access_token: "token123",
      refresh_token: "refresh123",
      expires_in: 2592000,
      refresh_token_expires_in: 5184000,
      scope: "test",
    }));
  });

  const pinterestApi = createServer((req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ username: "user1" }));
  });

  const tokenPort = await startServer(tokenServer);
  const apiPort = await startServer(pinterestApi);

  process.env.MOSA_PINTEREST_TOKEN_URL = `http://127.0.0.1:${tokenPort}`;
  process.env.MOSA_PINTEREST_API_BASE = `http://127.0.0.1:${apiPort}`;

  const client = createPinterestClient({ userDataDir });
  const { authorizeUrl } = client.beginConnect({ port: 43517 });
  const stateMatch = authorizeUrl.match(/state=([^&]+)/);
  const state = stateMatch[1];

  // First use should succeed
  await client.completeConnect({ code: "valid_code", state });

  // Second use of same state should fail
  await assert.rejects(
    () => client.completeConnect({ code: "valid_code", state }),
    (err) => err.code === "PINTEREST_STATE_INVALID"
  );

  delete process.env.MOSA_PINTEREST_TOKEN_URL;
  delete process.env.MOSA_PINTEREST_API_BASE;
  await stopServer(tokenServer);
  await stopServer(pinterestApi);
  await rm(userDataDir, { recursive: true, force: true });
});

test("error=access_denied fails completeConnect", async (t) => {
  const userDataDir = await mkdtemp(join(tmpdir(), "pinterest-access-denied-"));

  await mkdir(userDataDir, { recursive: true });

  const client = createPinterestClient({ userDataDir });
  const { authorizeUrl } = client.beginConnect({ port: 43517 });
  const stateMatch = authorizeUrl.match(/state=([^&]+)/);
  const state = stateMatch[1];

  await assert.rejects(
    () => client.completeConnect({ error: "access_denied", state }),
    (err) => err.code === "PINTEREST_STATE_INVALID"
  );

  // Token file should not exist
  await assert.rejects(() => readFile(join(userDataDir, "pinterest-auth.json")));

  await rm(userDataDir, { recursive: true, force: true });
});

// 10. bookmark 透传
test("bookmark parameter is passed through in paginated requests", async (t) => {
  const userDataDir = await mkdtemp(join(tmpdir(), "pinterest-bookmark-"));

  await mkdir(userDataDir, { recursive: true });
  await writeFile(join(userDataDir, "pinterest-auth.json"), JSON.stringify({
    access_token: "token123",
    refresh_token: "refresh123",
    access_expires_at: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString(),
    refresh_expires_at: new Date(Date.now() + 60 * 24 * 60 * 60 * 1000).toISOString(),
    scope: "test",
    username: "user1",
  }));

  let receivedParams = null;
  const pinterest = createServer((req, res) => {
    const auth = req.headers.authorization;
    if (!auth?.includes("token")) {
      res.writeHead(401);
      res.end();
      return;
    }

    const url = new URL(req.url, `http://127.0.0.1`);
    receivedParams = Object.fromEntries(url.searchParams);

    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ items: [], bookmark: "" }));
  });

  const pinterestPort = await startServer(pinterest);
  process.env.MOSA_PINTEREST_API_BASE = `http://127.0.0.1:${pinterestPort}`;

  const client = createPinterestClient({ userDataDir });
  await client.listBoards({ bookmark: "test_bookmark_123" });

  assert.equal(receivedParams.bookmark, "test_bookmark_123");

  delete process.env.MOSA_PINTEREST_API_BASE;
  await stopServer(pinterest);
  await rm(userDataDir, { recursive: true, force: true });
});

// 11. media 为空的 Pin
test("pin with empty media returns null for image and thumbnail", async (t) => {
  const userDataDir = await mkdtemp(join(tmpdir(), "pinterest-empty-media-"));

  await mkdir(userDataDir, { recursive: true });
  await writeFile(join(userDataDir, "pinterest-auth.json"), JSON.stringify({
    access_token: "token123",
    refresh_token: "refresh123",
    access_expires_at: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString(),
    refresh_expires_at: new Date(Date.now() + 60 * 24 * 60 * 60 * 1000).toISOString(),
    scope: "test",
    username: "user1",
  }));

  const pinterest = createServer((req, res) => {
    const auth = req.headers.authorization;
    if (!auth?.includes("token")) {
      res.writeHead(401);
      res.end();
      return;
    }

    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({
      items: [{
        id: "noimg",
        title: "No Image",
        board_id: "123",
        media: {},
      }],
      bookmark: "",
    }));
  });

  const pinterestPort = await startServer(pinterest);
  process.env.MOSA_PINTEREST_API_BASE = `http://127.0.0.1:${pinterestPort}`;

  const client = createPinterestClient({ userDataDir });
  const result = await client.listBoardPins("123");

  assert.equal(result.items[0].image, null);
  assert.equal(result.items[0].thumbnail, null);

  delete process.env.MOSA_PINTEREST_API_BASE;
  await stopServer(pinterest);
  await rm(userDataDir, { recursive: true, force: true });
});

// 12. 坏的百分号编码 board id
test("bad percent-encoded board id returns PINTEREST_BAD_ID", async (t) => {
  const userDataDir = await mkdtemp(join(tmpdir(), "pinterest-bad-id-"));

  await mkdir(userDataDir, { recursive: true });
  await writeFile(join(userDataDir, "pinterest-auth.json"), JSON.stringify({
    access_token: "token123",
    refresh_token: "refresh123",
    access_expires_at: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString(),
    refresh_expires_at: new Date(Date.now() + 60 * 24 * 60 * 60 * 1000).toISOString(),
    scope: "test",
    username: "user1",
  }));

  let requestReceived = false;
  const pinterest = createServer((req, res) => {
    requestReceived = true;
    res.writeHead(404);
    res.end();
  });

  const pinterestPort = await startServer(pinterest);
  process.env.MOSA_PINTEREST_API_BASE = `http://127.0.0.1:${pinterestPort}`;

  const client = createPinterestClient({ userDataDir });

  // Try with malformed board ID (will fail decodeURIComponent)
  await assert.rejects(
    () => client.listBoardPins("%E0%A4%A"),
    (err) => err.code === "PINTEREST_BAD_ID"
  );

  // Verify Pinterest API was not called
  assert.equal(requestReceived, false);

  delete process.env.MOSA_PINTEREST_API_BASE;
  await stopServer(pinterest);
  await rm(userDataDir, { recursive: true, force: true });
});
