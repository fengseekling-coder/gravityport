// Pinterest API tests — mock-fetch unit tests.
//
// Module compilation follows gravityport-library-actions.test.mjs pattern.

import { execFileSync } from "node:child_process";
import { rm, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";

const repositoryRoot = resolve(import.meta.dirname, "..");
const uiRoot = join(repositoryRoot, "web", "gravityport");

// Save the true native fetch once before any test can touch it.
const ORIGINAL_FETCH = globalThis.fetch;
const ORIGINAL_WINDOW = globalThis.window;

// ---------------------------------------------------------------------------
// TypeScript compilation (shared across all tests)
// ---------------------------------------------------------------------------
let pinterestApi; // pinterest-api exports

before(async () => {
  const compileRoot = await mkdtemp(join(tmpdir(), "mosa-gp-pin-"));
  const sources = [
    join(uiRoot, "src", "mosa-api.ts"),
    join(uiRoot, "src", "desktop.ts"),
    join(uiRoot, "src", "pinterest-api.ts"),
  ];
  execFileSync(
    join(repositoryRoot, "node_modules", ".bin", "tsc"),
    [
      ...sources,
      "--outDir", compileRoot,
      "--module", "esnext",
      "--target", "es2022",
      "--moduleResolution", "bundler",
      "--skipLibCheck",
    ],
    { stdio: "pipe" }
  );
  pinterestApi = await import(join(compileRoot, "pinterest-api.js"));
  after(async () => {
    await rm(compileRoot, { recursive: true, force: true });
  });
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function mockWindow(overrides = {}) {
  return { open: null, ...overrides };
}

function restoreGlobals() {
  globalThis.fetch = ORIGINAL_FETCH;
  globalThis.window = ORIGINAL_WINDOW;
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("fetchPinterestStatus — request method and address", () => {
  it("uses GET on /api/pinterest/status", async () => {
    const calls = [];
    globalThis.fetch = function (url, opts) {
      calls.push({ url, method: opts?.method || "GET" });
      return Promise.resolve(new Response(JSON.stringify({ connected: false }), { status: 200 }));
    };
    try {
      await pinterestApi.fetchPinterestStatus();
      assert.equal(calls.length, 1);
      assert.equal(calls[0].url, "/api/pinterest/status");
      assert.equal(calls[0].method, "GET");
    } finally {
      restoreGlobals();
    }
  });
});

describe("disconnectPinterest — POST method", () => {
  it("uses POST on /api/pinterest/disconnect", async () => {
    const calls = [];
    globalThis.fetch = function (url, opts) {
      calls.push({ url, method: opts?.method });
      return Promise.resolve(new Response(JSON.stringify({ ok: true }), { status: 200 }));
    };
    try {
      await pinterestApi.disconnectPinterest();
      assert.equal(calls.length, 1);
      assert.equal(calls[0].url, "/api/pinterest/disconnect");
      assert.equal(calls[0].method, "POST");
    } finally {
      restoreGlobals();
    }
  });
});

describe("listPinterestBoards — request format", () => {
  it("omits bookmark param when empty", async () => {
    const calls = [];
    globalThis.fetch = function (url, opts) {
      calls.push({ url, method: opts?.method || "GET" });
      return Promise.resolve(new Response(JSON.stringify({ items: [], bookmark: "" }), { status: 200 }));
    };
    try {
      await pinterestApi.listPinterestBoards("");
      assert.equal(calls.length, 1);
      assert.equal(calls[0].url, "/api/pinterest/boards");
    } finally {
      restoreGlobals();
    }
  });

  it("includes encoded bookmark when present", async () => {
    const calls = [];
    globalThis.fetch = function (url, opts) {
      calls.push({ url, method: opts?.method || "GET" });
      return Promise.resolve(new Response(JSON.stringify({ items: [], bookmark: "" }), { status: 200 }));
    };
    try {
      await pinterestApi.listPinterestBoards("abc/123&xyz");
      assert.equal(calls.length, 1);
      assert.equal(calls[0].url, "/api/pinterest/boards?bookmark=abc%2F123%26xyz");
    } finally {
      restoreGlobals();
    }
  });
});

describe("listPinterestBoardPins — request format", () => {
  it("builds correct URL with board ID and bookmark", async () => {
    const calls = [];
    globalThis.fetch = function (url, opts) {
      calls.push({ url, method: opts?.method || "GET" });
      return Promise.resolve(new Response(JSON.stringify({ items: [], bookmark: "" }), { status: 200 }));
    };
    try {
      await pinterestApi.listPinterestBoardPins("12345", "bookmark/data");
      assert.equal(calls.length, 1);
      assert.equal(calls[0].url, "/api/pinterest/boards/12345/pins?bookmark=bookmark%2Fdata");
    } finally {
      restoreGlobals();
    }
  });
});

describe("startPinterestConnect — POST method", () => {
  it("uses POST on /api/pinterest/connect", async () => {
    const calls = [];
    globalThis.fetch = function (url, opts) {
      calls.push({ url, method: opts?.method });
      return Promise.resolve(new Response(JSON.stringify({ authorizeUrl: "https://www.pinterest.com/oauth/" }), { status: 200 }));
    };
    globalThis.window = mockWindow({ open: () => ({}) });
    try {
      await pinterestApi.startPinterestConnect();
      assert.equal(calls.length, 1);
      assert.equal(calls[0].url, "/api/pinterest/connect");
      assert.equal(calls[0].method, "POST");
    } finally {
      restoreGlobals();
    }
  });
});

describe("listPinterestBoardPins — bad boardId validation", () => {
  it("rejects non-numeric boardId", async () => {
    let fetchCallCount = 0;
    globalThis.fetch = function () {
      fetchCallCount++;
      return Promise.resolve(new Response("{}", { status: 200 }));
    };
    try {
      await assert.rejects(
        () => pinterestApi.listPinterestBoardPins("abc"),
        (error) => error.code === "PINTEREST_BAD_ID"
      );
      assert.equal(fetchCallCount, 0);
    } finally {
      restoreGlobals();
    }
  });

  it("rejects boardId with slash", async () => {
    let fetchCallCount = 0;
    globalThis.fetch = function () {
      fetchCallCount++;
      return Promise.resolve(new Response("{}", { status: 200 }));
    };
    try {
      await assert.rejects(
        () => pinterestApi.listPinterestBoardPins("1/2"),
        (error) => error.code === "PINTEREST_BAD_ID"
      );
      assert.equal(fetchCallCount, 0);
    } finally {
      restoreGlobals();
    }
  });

  it("rejects empty boardId", async () => {
    let fetchCallCount = 0;
    globalThis.fetch = function () {
      fetchCallCount++;
      return Promise.resolve(new Response("{}", { status: 200 }));
    };
    try {
      await assert.rejects(
        () => pinterestApi.listPinterestBoardPins(""),
        (error) => error.code === "PINTEREST_BAD_ID"
      );
      assert.equal(fetchCallCount, 0);
    } finally {
      restoreGlobals();
    }
  });

  it("rejects 33-digit boardId", async () => {
    let fetchCallCount = 0;
    globalThis.fetch = function () {
      fetchCallCount++;
      return Promise.resolve(new Response("{}", { status: 200 }));
    };
    try {
      await assert.rejects(
        () => pinterestApi.listPinterestBoardPins("123456789012345678901234567890123"),
        (error) => error.code === "PINTEREST_BAD_ID"
      );
      assert.equal(fetchCallCount, 0);
    } finally {
      restoreGlobals();
    }
  });
});

describe("listPinterestBoards — defensive normalization", () => {
  it("treats non-array items as empty array", async () => {
    globalThis.fetch = function () {
      return Promise.resolve(new Response(JSON.stringify({ items: "not-array", bookmark: "next" }), { status: 200 }));
    };
    try {
      const result = await pinterestApi.listPinterestBoards();
      assert.deepEqual(result.items, []);
      assert.equal(result.bookmark, "next");
    } finally {
      restoreGlobals();
    }
  });

  it("fills missing fields with defaults", async () => {
    globalThis.fetch = function () {
      return Promise.resolve(new Response(JSON.stringify({ items: [{ id: "123" }], bookmark: "" }), { status: 200 }));
    };
    try {
      const result = await pinterestApi.listPinterestBoards();
      assert.equal(result.items.length, 1);
      assert.equal(result.items[0].id, "123");
      assert.equal(result.items[0].name, "");
      assert.equal(result.items[0].pin_count, 0);
    } finally {
      restoreGlobals();
    }
  });

  it("treats null bookmark as empty string", async () => {
    globalThis.fetch = function () {
      return Promise.resolve(new Response(JSON.stringify({ items: [], bookmark: null }), { status: 200 }));
    };
    try {
      const result = await pinterestApi.listPinterestBoards();
      assert.equal(result.bookmark, "");
    } finally {
      restoreGlobals();
    }
  });
});

describe("listPinterestBoardPins — defensive normalization for Pin", () => {
  it("normalizes Pin with missing image/thumbnail as null", async () => {
    globalThis.fetch = function () {
      return Promise.resolve(
        new Response(
          JSON.stringify({
            items: [{ id: "pin1", title: "Test" }],
            bookmark: "",
          }),
          { status: 200 }
        )
      );
    };
    try {
      const result = await pinterestApi.listPinterestBoardPins("12345");
      assert.equal(result.items.length, 1);
      assert.equal(result.items[0].image, null);
      assert.equal(result.items[0].thumbnail, null);
    } finally {
      restoreGlobals();
    }
  });
});

describe("listPinterestBoardPins — Pin video and lead type", () => {
  const pinsResponse = (items) => () => Promise.resolve(new Response(JSON.stringify({ items, bookmark: "" }), { status: 200 }));

  it("copies the server's video through with structural checks only", async () => {
    globalThis.fetch = pinsResponse([
      {
        id: "v1",
        media_type: "video",
        lead_media_type: "video",
        video: { url: "https://v1.pinimg.com/videos/a_720w.mp4", kind: "mp4", width: 720, height: 1280, duration_ms: 15400, extra: "dropped" },
      },
      // The renderer does not repeat the host allowlist: CSP media-src is the gate,
      // and the e2e plays a same-origin fixture through this path.
      { id: "v2", lead_media_type: "video", video: { url: "/library/default/images/clip", kind: "hls", width: "720", height: Number.NaN, duration_ms: -5 } },
    ]);
    try {
      const { items } = await pinterestApi.listPinterestBoardPins("12345");
      assert.deepEqual(items[0].video, { url: "https://v1.pinimg.com/videos/a_720w.mp4", kind: "mp4", width: 720, height: 1280, duration_ms: 15400 });
      assert.equal(items[0].lead_media_type, "video");
      assert.equal(pinterestApi.isPinterestVideoPin(items[0]), true);
      assert.deepEqual(items[1].video, { url: "/library/default/images/clip", kind: "hls", width: 0, height: 0, duration_ms: 0 });
    } finally {
      restoreGlobals();
    }
  });

  it("drops a video without a string address and defaults the lead type to image", async () => {
    globalThis.fetch = pinsResponse([
      { id: "a", lead_media_type: "video", video: { url: 42, kind: "mp4" } },
      { id: "b", video: "https://v1.pinimg.com/videos/a_720w.mp4" },
      { id: "c", lead_media_type: "VIDEO", video: { url: "", kind: "mp4" } },
      { id: "d", media_type: "video" },
    ]);
    try {
      const { items } = await pinterestApi.listPinterestBoardPins("12345");
      assert.deepEqual(items.map((pin) => [pin.video, pin.lead_media_type]), [
        [null, "video"],
        [null, "image"],
        [null, "image"],
        [null, "image"],
      ]);
      assert.equal(pinterestApi.isPinterestVideoPin(items[3]), false, "only the server's lead type marks a video Pin");
    } finally {
      restoreGlobals();
    }
  });
});

describe("canCopyPinterestImage — 复制图片 in the Pin menu", () => {
  const still = { url: "https://i.pinimg.com/1200x/a.jpg", width: 1200, height: 900 };
  const pin = (media_type, lead_media_type, overrides = {}) => ({
    id: media_type + "-" + lead_media_type, title: "", description: "", link: "", pin_url: "", board_id: "", created_at: "",
    media_type, lead_media_type, image: still, thumbnail: still, video: null, video_cover_url: "", source_pin_id: "", ...overrides,
  });

  it("offers it for Pins that show an image first, with the desktop clipboard", () => {
    for (const item of [pin("image", "image"), pin("multiple_images", "image"), pin("multiple_mixed", "image", { video_cover_url: "https://i.pinimg.com/c.jpg" })]) {
      assert.equal(pinterestApi.canCopyPinterestImage(item, true), true, item.id);
      assert.equal(pinterestApi.canCopyPinterestImage(item, false), false, item.id + " without the desktop clipboard");
    }
    // Either rendition is enough.
    assert.equal(pinterestApi.canCopyPinterestImage(pin("image", "image", { image: null }), true), true);
    assert.equal(pinterestApi.canCopyPinterestImage(pin("image", "image", { thumbnail: null }), true), true);
  });

  it("never offers it for Pins that show a video first, nor without a still", () => {
    for (const item of [pin("video", "video"), pin("multiple_videos", "video"), pin("multiple_mixed", "video")]) {
      assert.equal(pinterestApi.canCopyPinterestImage(item, true), false, item.id);
    }
    assert.equal(pinterestApi.canCopyPinterestImage(pin("image", "image", { image: null, thumbnail: null }), true), false);
    assert.equal(pinterestApi.canCopyPinterestImage(pin("image", "image", { image: { ...still, url: "" }, thumbnail: null }), true), false);
  });
});

describe("Error response handling", () => {
  it("throws error with code PINTEREST_NOT_CONNECTED", async () => {
    globalThis.fetch = function () {
      const error = new Error("Not connected");
      error.code = "PINTEREST_NOT_CONNECTED";
      return Promise.reject(error);
    };
    try {
      await assert.rejects(
        () => pinterestApi.listPinterestBoards(),
        (error) => error.code === "PINTEREST_NOT_CONNECTED"
      );
    } finally {
      restoreGlobals();
    }
  });
});

describe("pinterestErrorMessage — code mapping", () => {
  const testCases = [
    ["PINTEREST_NOT_CONNECTED", "尚未连接 Pinterest"],
    ["PINTEREST_RECONNECT_REQUIRED", "Pinterest 授权已失效。请重新连接。"],
    ["PINTEREST_ACCESS_DENIED", "Pinterest 未允许读取此账号。个人账号需先转为企业账号。"],
    ["PINTEREST_RATE_LIMITED", "Pinterest 请求过于频繁，请稍后重试。"],
    ["PINTEREST_PORT_MISMATCH", "无法连接 Pinterest。本机服务所用的端口已被占用。"],
    ["PINTEREST_UNAVAILABLE", "无法连接 Pinterest。连接服务暂不可用，请稍后重试。"],
    ["PINTEREST_UNREACHABLE", "无法连接 Pinterest。请检查网络连接。"],
    ["PINTEREST_BAD_ID", "无法打开画板。画板链接无效。"],
    ["PINTEREST_BAD_AUTHORIZE_URL", "无法打开 Pinterest 授权页面。"],
    ["PINTEREST_OPEN_FAILED", "无法打开 Pinterest 授权页面。"],
    ["PINTEREST_CONNECT_TIMEOUT", "Pinterest 授权超时，请重试。"],
  ];

  testCases.forEach(([code, expected]) => {
    it(`returns "${expected}" for ${code}`, () => {
      const error = new Error("test");
      error.code = code;
      assert.equal(pinterestApi.pinterestErrorMessage(error), expected);
    });
  });

  it("returns generic message for unknown code", () => {
    const error = new Error("test");
    error.code = "UNKNOWN_CODE";
    assert.equal(pinterestApi.pinterestErrorMessage(error), "无法加载 Pinterest 内容。");
  });

  it("returns generic message for non-Error", () => {
    assert.equal(pinterestApi.pinterestErrorMessage("not an error"), "无法加载 Pinterest 内容。");
  });

  it("returns empty string for AbortError", () => {
    const error = new DOMException("Aborted", "AbortError");
    assert.equal(pinterestApi.pinterestErrorMessage(error), "");
  });
});

describe("startPinterestConnect — authorize URL validation", () => {
  it("rejects http:// URL", async () => {
    globalThis.fetch = function () {
      return Promise.resolve(new Response(JSON.stringify({ authorizeUrl: "http://www.pinterest.com/oauth/" }), { status: 200 }));
    };
    globalThis.window = mockWindow();
    try {
      await assert.rejects(
        () => pinterestApi.startPinterestConnect(),
        (error) => error.code === "PINTEREST_BAD_AUTHORIZE_URL"
      );
    } finally {
      restoreGlobals();
    }
  });

  it("rejects evil.com host", async () => {
    globalThis.fetch = function () {
      return Promise.resolve(new Response(JSON.stringify({ authorizeUrl: "https://evil.com/oauth/" }), { status: 200 }));
    };
    globalThis.window = mockWindow();
    try {
      await assert.rejects(
        () => pinterestApi.startPinterestConnect(),
        (error) => error.code === "PINTEREST_BAD_AUTHORIZE_URL"
      );
    } finally {
      restoreGlobals();
    }
  });

  it("rejects www.pinterest.com.evil.com host", async () => {
    globalThis.fetch = function () {
      return Promise.resolve(new Response(JSON.stringify({ authorizeUrl: "https://www.pinterest.com.evil.com/oauth/" }), { status: 200 }));
    };
    globalThis.window = mockWindow();
    try {
      await assert.rejects(
        () => pinterestApi.startPinterestConnect(),
        (error) => error.code === "PINTEREST_BAD_AUTHORIZE_URL"
      );
    } finally {
      restoreGlobals();
    }
  });

  it("rejects /oauth/x path", async () => {
    globalThis.fetch = function () {
      return Promise.resolve(new Response(JSON.stringify({ authorizeUrl: "https://www.pinterest.com/oauth/x" }), { status: 200 }));
    };
    globalThis.window = mockWindow();
    try {
      await assert.rejects(
        () => pinterestApi.startPinterestConnect(),
        (error) => error.code === "PINTEREST_BAD_AUTHORIZE_URL"
      );
    } finally {
      restoreGlobals();
    }
  });
});

describe("startPinterestConnect — desktop openPinterestAuthorize", () => {
  it("throws PINTEREST_OPEN_FAILED when desktop API returns ok: false", async () => {
    globalThis.fetch = function () {
      return Promise.resolve(new Response(JSON.stringify({ authorizeUrl: "https://www.pinterest.com/oauth/" }), { status: 200 }));
    };
    globalThis.window = mockWindow();
    globalThis.window.electronAPI = {
      openPinterestAuthorize: async () => ({ ok: false }),
    };
    try {
      await assert.rejects(
        () => pinterestApi.startPinterestConnect(),
        (error) => error.code === "PINTEREST_OPEN_FAILED"
      );
    } finally {
      delete globalThis.window?.electronAPI;
      restoreGlobals();
    }
  });
});

describe("startPinterestConnect — web window.open", () => {
  it("throws PINTEREST_OPEN_FAILED when window.open returns null", async () => {
    globalThis.fetch = function () {
      return Promise.resolve(new Response(JSON.stringify({ authorizeUrl: "https://www.pinterest.com/oauth/" }), { status: 200 }));
    };
    globalThis.window = mockWindow({ open: () => null });
    try {
      await assert.rejects(
        () => pinterestApi.startPinterestConnect(),
        (error) => error.code === "PINTEREST_OPEN_FAILED"
      );
    } finally {
      restoreGlobals();
    }
  });
});

describe("waitForPinterestConnection — third poll connects", () => {
  it("returns status after third poll", async () => {
    let callCount = 0;
    const fakeFetchStatus = async () => {
      callCount++;
      if (callCount === 3) return { connected: true, username: "testuser" };
      return { connected: false };
    };
    const fakeSleep = async () => {};
    const result = await pinterestApi.waitForPinterestConnection({
      fetchStatus: fakeFetchStatus,
      sleep: fakeSleep,
    });
    assert.equal(callCount, 3);
    assert.equal(result.connected, true);
  });
});

describe("waitForPinterestConnection — expired authorization", () => {
  it("keeps polling while the stale token still reports connected with needsReconnect", async () => {
    let callCount = 0;
    const fakeFetchStatus = async () => {
      callCount++;
      if (callCount < 3) return { connected: true, username: "old", needsReconnect: true };
      return { connected: true, username: "old", needsReconnect: false };
    };
    const result = await pinterestApi.waitForPinterestConnection({
      fetchStatus: fakeFetchStatus,
      sleep: async () => {},
    });
    assert.equal(callCount, 3);
    assert.equal(result.needsReconnect, false);
  });
});

describe("waitForPinterestConnection — timeout", () => {
  it("throws PINTEREST_CONNECT_TIMEOUT when timeout reached", async () => {
    const fakeFetchStatus = async () => ({ connected: false });
    const fakeSleep = async () => {};
    await assert.rejects(
      () =>
        pinterestApi.waitForPinterestConnection({
          fetchStatus: fakeFetchStatus,
          sleep: fakeSleep,
          timeoutMs: 100,
          intervalMs: 50,
        }),
      (error) => error.code === "PINTEREST_CONNECT_TIMEOUT"
    );
  });
});

describe("waitForPinterestConnection — abort signal", () => {
  it("stops immediately when aborted and does not call fetchStatus again", async () => {
    let callCount = 0;
    const fakeFetchStatus = async () => {
      callCount++;
      return { connected: false };
    };
    const controller = new AbortController();
    const promise = pinterestApi.waitForPinterestConnection({
      fetchStatus: fakeFetchStatus,
      sleep: async () => {
        controller.abort();
        throw new DOMException("Aborted", "AbortError");
      },
      signal: controller.signal,
    });
    await assert.rejects(promise, (error) => error.name === "AbortError");
    const countAfter = callCount;
    // No more fetchStatus calls after abort
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(callCount, countAfter);
  });
});

describe("waitForPinterestConnection — poll error continues", () => {
  it("continues to next round when single poll throws", async () => {
    let callCount = 0;
    const fakeFetchStatus = async () => {
      callCount++;
      if (callCount === 1) throw new Error("poll error");
      if (callCount === 2) return { connected: true };
      return { connected: false };
    };
    const fakeSleep = async () => {};
    const result = await pinterestApi.waitForPinterestConnection({
      fetchStatus: fakeFetchStatus,
      sleep: fakeSleep,
    });
    assert.equal(callCount, 2);
    assert.equal(result.connected, true);
  });
});

describe("createPinterestPager — three pages to done", () => {
  it("loads three pages and stops when done", async () => {
    let pageIndex = 0;
    const fakeFetch = async (bookmark) => {
      pageIndex++;
      if (pageIndex === 1) return { items: [{ id: "a1" }], bookmark: "b1" };
      if (pageIndex === 2) return { items: [{ id: "a2" }], bookmark: "b2" };
      if (pageIndex === 3) return { items: [{ id: "a3" }], bookmark: "" };
      return { items: [], bookmark: "" };
    };

    const pager = pinterestApi.createPinterestPager(fakeFetch);
    await pager.loadMore();
    await pager.loadMore();
    await pager.loadMore();

    const state = pager.state();
    assert.equal(state.items.length, 3);
    assert.equal(state.done, true);
  });
});

describe("createPinterestPager — no request after done", () => {
  it("does not fetch again when already done", async () => {
    let fetchCount = 0;
    const fakeFetch = async () => {
      fetchCount++;
      return { items: [{ id: "a1" }], bookmark: "" };
    };

    const pager = pinterestApi.createPinterestPager(fakeFetch);
    await pager.loadMore();
    await pager.loadMore();

    assert.equal(fetchCount, 1);
  });
});

describe("createPinterestPager — single request when loading", () => {
  it("returns same promise when called twice while loading", async () => {
    const fakeFetch = async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
      return { items: [{ id: "a1" }], bookmark: "next" };
    };

    const pager = pinterestApi.createPinterestPager(fakeFetch);
    const promise1 = pager.loadMore();
    const promise2 = pager.loadMore();
    assert.equal(promise1, promise2);
    await promise1;
  });
});

describe("createPinterestPager — dedup across pages", () => {
  it("removes duplicate ids across pages", async () => {
    let pageIndex = 0;
    const fakeFetch = async () => {
      pageIndex++;
      if (pageIndex === 1) return { items: [{ id: "a1" }, { id: "a2" }], bookmark: "b1" };
      if (pageIndex === 2) return { items: [{ id: "a2" }, { id: "a3" }], bookmark: "" };
      return { items: [], bookmark: "" };
    };

    const pager = pinterestApi.createPinterestPager(fakeFetch);
    await pager.loadMore();
    await pager.loadMore();

    const state = pager.state();
    assert.equal(state.items.length, 3);
    assert.deepEqual(
      state.items.map((i) => i.id),
      ["a1", "a2", "a3"]
    );
  });
});

describe("createPinterestPager — stale response protection", () => {
  it("ignores stale response after loadFirst()", async () => {
    let resolveFirst;
    const firstPromise = new Promise((resolve) => {
      resolveFirst = resolve;
    });
    let pageIndex = 0;

    const fakeFetch = async () => {
      pageIndex++;
      if (pageIndex === 1) {
        await firstPromise; // Block first request
        return { items: [{ id: "stale" }], bookmark: "" };
      }
      return { items: [{ id: "fresh" }], bookmark: "" };
    };

    const pager = pinterestApi.createPinterestPager(fakeFetch);
    const firstLoad = pager.loadMore(); // Start first request
    await new Promise((resolve) => setTimeout(resolve, 10));
    pager.loadFirst(); // Reset and start fresh
    await pager.loadMore();
    resolveFirst(); // Let stale request finish
    await firstLoad.catch(() => {}); // Consume rejection

    const state = pager.state();
    assert.equal(state.items.length, 1);
    assert.equal(state.items[0].id, "fresh");
  });
});

describe("createPinterestPager — error handling", () => {
  it("sets error and resets loading; only retry() fetches again", async () => {
    let attemptCount = 0;
    const fakeFetch = async () => {
      attemptCount++;
      if (attemptCount === 1) throw new Error("network error");
      return { items: [{ id: "a1" }], bookmark: "" };
    };

    const pager = pinterestApi.createPinterestPager(fakeFetch);
    await pager.loadMore().catch(() => {});

    let state = pager.state();
    assert.equal(state.error?.message, "network error");
    assert.equal(state.loading, false);

    await pager.loadMore();
    assert.equal(attemptCount, 1, "loadMore does not fetch a failed page again");
    assert.equal(pager.state().error?.message, "network error");

    await pager.retry();
    state = pager.state();
    assert.equal(attemptCount, 2);
    assert.equal(state.error, null);
    assert.equal(state.items.length, 1);
  });

  // 2026-12-09: Pinterest refused the board list (403). Every state change
  // re-observed the scroll sentinel, which fired at once and called
  // loadMore(), so the refused request repeated without end and the message
  // flickered between loading and error.
  it("a sentinel that loads more on every state change does not repeat a refused request", async () => {
    let calls = 0;
    const pager = pinterestApi.createPinterestPager(async () => {
      calls++;
      // A cap so a pager that does loop ends the list and fails the count
      // below instead of spinning until the process runs out of memory.
      if (calls > 50) return { items: [], bookmark: "" };
      throw Object.assign(new Error("Pinterest access denied"), { code: "PINTEREST_ACCESS_DENIED" });
    });
    const settled = [];
    pager.subscribe((state) => {
      if (!state.loading) settled.push(state.error?.code ?? null);
      void pager.loadMore();
    });
    await pager.loadFirst();
    for (let turn = 0; turn < 20; turn++) await new Promise((resolve) => setImmediate(resolve));
    assert.equal(calls, 1);
    assert.deepEqual(settled, ["PINTEREST_ACCESS_DENIED"]);
    assert.equal(pager.state().loading, false);
  });

  it("retry() after a later page fails continues from that page and keeps the loaded items", async () => {
    const bookmarks = [];
    let failSecond = true;
    const pager = pinterestApi.createPinterestPager(async (bookmark) => {
      bookmarks.push(bookmark);
      if (bookmark === "") return { items: [{ id: "p1" }], bookmark: "b2" };
      if (failSecond) {
        failSecond = false;
        throw new Error("network error");
      }
      return { items: [{ id: "p2" }], bookmark: "" };
    });
    await pager.loadFirst();
    await pager.loadMore();
    assert.equal(pager.state().error?.message, "network error");
    await pager.loadMore();
    await pager.retry();
    assert.deepEqual(bookmarks, ["", "b2", "b2"]);
    assert.deepEqual(pager.state().items.map((item) => item.id), ["p1", "p2"]);
    assert.equal(pager.state().done, true);
    assert.equal(pager.state().error, null);
  });

  it("retry() while a request is in flight does not start a second one", async () => {
    let calls = 0;
    let release;
    const pager = pinterestApi.createPinterestPager(async () => {
      calls++;
      await new Promise((resolve) => { release = resolve; });
      return { items: [{ id: "a1" }], bookmark: "" };
    });
    const first = pager.loadFirst();
    const second = pager.retry();
    release();
    await Promise.all([first, second]);
    assert.equal(calls, 1);
  });

  it("a disposed pager does not fetch on retry()", async () => {
    let calls = 0;
    const pager = pinterestApi.createPinterestPager(async () => {
      calls++;
      throw new Error("network error");
    });
    await pager.loadFirst();
    pager.dispose();
    await pager.retry();
    assert.equal(calls, 1);
  });
});

// 2026-12-09: PinterestView memoizes the visible boards on the items array it
// was handed. The pager appended pages into that same array, so once a real
// request finished after the loading render the memo never saw the boards and
// the list said there were none.
describe("createPinterestPager — subscribers get a new array for every change", () => {
  it("never changes an items array it has already handed out", async () => {
    const pages = { "": { items: [{ id: "b1" }], bookmark: "next" }, next: { items: [{ id: "b2" }], bookmark: "" } };
    const pager = pinterestApi.createPinterestPager(async (bookmark) => pages[bookmark]);
    const handed = [];
    pager.subscribe((state) => handed.push({ items: state.items, ids: state.items.map((item) => item.id).join(",") }));
    await pager.loadFirst();
    await pager.loadMore();
    for (const { items, ids } of handed) {
      assert.equal(items.map((item) => item.id).join(","), ids, "an array handed to a subscriber changed afterwards");
    }
    const loadedFirst = handed.find(({ ids }) => ids === "b1");
    const loadedBoth = handed.find(({ ids }) => ids === "b1,b2");
    assert.ok(loadedFirst && loadedBoth);
    assert.notEqual(loadedFirst.items, loadedBoth.items);
  });

  it("retry() after a refused first page hands out the loaded items in a new array", async () => {
    let refuse = true;
    const pager = pinterestApi.createPinterestPager(async () => {
      if (refuse) throw new Error("Pinterest access denied");
      return { items: [{ id: "b1" }], bookmark: "" };
    });
    await pager.loadFirst();
    const refusedItems = pager.state().items;
    refuse = false;
    await pager.retry();
    assert.equal(refusedItems.length, 0);
    assert.notEqual(pager.state().items, refusedItems);
    assert.deepEqual(pager.state().items.map((item) => item.id), ["b1"]);
  });
});

describe("createPinterestPager — loadFirst fetches page one", () => {
  it("loadFirst() loads the first page from an empty bookmark", async () => {
    const bookmarks = [];
    const pager = pinterestApi.createPinterestPager(async (bookmark) => {
      bookmarks.push(bookmark);
      return { items: [{ id: "p1" }], bookmark: "next" };
    });
    await pager.loadFirst();
    assert.deepEqual(bookmarks, [""]);
    assert.deepEqual(pager.state().items.map((item) => item.id), ["p1"]);
    assert.equal(pager.state().done, false);
  });

  it("a superseded request that fails does not set error on the new list", async () => {
    let rejectFirst;
    let call = 0;
    const pager = pinterestApi.createPinterestPager(async () => {
      call++;
      if (call === 1) return new Promise((_, reject) => { rejectFirst = reject; });
      return { items: [{ id: "fresh" }], bookmark: "" };
    });
    const first = pager.loadMore();
    await pager.loadFirst();
    rejectFirst(new Error("old network error"));
    await first;
    assert.equal(pager.state().error, null);
    assert.deepEqual(pager.state().items.map((item) => item.id), ["fresh"]);
  });
});

describe("pinterestErrorMessage — non-Error inputs", () => {
  it("falls back instead of throwing for null, undefined and strings", () => {
    for (const value of [null, undefined, "boom", 42]) {
      assert.equal(pinterestApi.pinterestErrorMessage(value), "无法加载 Pinterest 内容。");
    }
  });

  it("ignores inherited object keys as codes", () => {
    assert.equal(pinterestApi.pinterestErrorMessage({ code: "toString" }), "无法加载 Pinterest 内容。");
  });
});

describe("createPinterestPager — dispose", () => {
  it("aborts the in-flight request when disposed", async () => {
    let seenSignal;
    const pager = pinterestApi.createPinterestPager(
      (_bookmark, signal) =>
        new Promise((resolve, reject) => {
          seenSignal = signal;
          signal.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
        })
    );
    const first = pager.loadMore();
    await new Promise((resolve) => setTimeout(resolve, 10));
    pager.dispose();
    await first.catch(() => {});
    assert.equal(seenSignal?.aborted, true);
  });

  it("a response arriving after dispose never lands and notifies nobody", async () => {
    let resolveFirst;
    let call = 0;
    const pager = pinterestApi.createPinterestPager(async () => {
      call++;
      if (call === 1) {
        return new Promise((resolve) => {
          resolveFirst = resolve;
        });
      }
      return { items: [{ id: "never" }], bookmark: "" };
    });
    const first = pager.loadMore();
    await new Promise((resolve) => setTimeout(resolve, 10));

    const updates = [];
    const unsubscribe = pager.subscribe((state) => updates.push(state.items.length));
    pager.dispose();
    resolveFirst({ items: [{ id: "late" }], bookmark: "more" });
    await first.catch(() => {});
    await new Promise((resolve) => setTimeout(resolve, 20));

    const state = pager.state();
    assert.deepEqual(state.items, []);
    assert.deepEqual(updates, []);
    unsubscribe();
  });

  it("never fetches again after dispose", async () => {
    let fetchCount = 0;
    const pager = pinterestApi.createPinterestPager(async () => {
      fetchCount++;
      return { items: [{ id: "a1" }], bookmark: "next" };
    });
    await pager.loadMore();
    pager.dispose();
    await pager.loadMore();
    await pager.loadFirst();
    assert.equal(fetchCount, 1);
  });

  it("clears existing items and starts empty for state() readers", async () => {
    const pager = pinterestApi.createPinterestPager(async () => ({
      items: [{ id: "a1" }],
      bookmark: "",
    }));
    await pager.loadMore();
    assert.equal(pager.state().items.length, 1);
    pager.dispose();
    assert.deepEqual(pager.state().items, []);
    assert.equal(pager.state().done, true);
    assert.equal(pager.state().loading, false);
  });
});
