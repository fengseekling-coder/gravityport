import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createServer as createNetServer } from "node:net";
import test from "node:test";
import { fetchLocalHealth, probeMosaOwner } from "../desktop/web-capture-supervisor.mjs";

// 2026-12 memory audit: the background agent's owner probe uses node:http
// instead of the global fetch (undici), which kept the always-on agent about
// 10 MB larger. These checks run the default probe against real loopback
// listeners on ephemeral ports.

const LIBRARY_DIR = "/tmp/mosa-health-probe-library";
const noLease = async () => ({ state: "unavailable" });
const noHandoff = async () => ({ state: "unavailable" });

async function listen(t, handler) {
  const server = createServer(handler);
  await new Promise((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  t.after(() => new Promise((resolveClose) => {
    server.closeAllConnections?.();
    server.close(() => resolveClose());
  }));
  return server.address().port;
}

async function closedPort() {
  const server = createNetServer();
  await new Promise((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  const { port } = server.address();
  await new Promise((resolveClose) => server.close(resolveClose));
  return port;
}

function probe(port, extra = {}) {
  return probeMosaOwner({ port, libraryDir: LIBRARY_DIR, leaseProbe: noLease, handoffProbe: noHandoff, ...extra });
}

test("the default owner probe attaches over node:http without touching the global fetch", async (t) => {
  const port = await listen(t, (request, response) => {
    assert.equal(request.url, "/api/health");
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify({ product: "mosa", libraryDir: LIBRARY_DIR }));
  });
  const originalFetch = Object.getOwnPropertyDescriptor(globalThis, "fetch");
  Object.defineProperty(globalThis, "fetch", {
    configurable: true,
    get() {
      throw new Error("the owner probe must not load the global fetch");
    },
  });
  try {
    const status = await probe(port);
    assert.equal(status.state, "attached");
    assert.equal(status.health.product, "mosa");
  } finally {
    Object.defineProperty(globalThis, "fetch", originalFetch);
  }
});

test("the default owner probe keeps its outcomes for refused, failing and foreign listeners", async (t) => {
  assert.deepEqual(await probe(await closedPort()), { state: "unavailable" });

  const failing = await listen(t, (_request, response) => {
    response.statusCode = 503;
    response.end("{}");
  });
  assert.deepEqual(await probe(failing), { state: "conflict", reason: "HTTP 503" });

  const foreign = await listen(t, (_request, response) => {
    response.end(JSON.stringify({ product: "other" }));
  });
  assert.deepEqual(await probe(foreign), { state: "conflict", reason: "non-mosa-listener" });

  const otherLibrary = await listen(t, (_request, response) => {
    response.end(JSON.stringify({ product: "mosa", libraryDir: "/tmp/mosa-health-probe-other" }));
  });
  assert.deepEqual(await probe(otherLibrary), { state: "conflict", reason: "different-library" });
});

test("the default owner probe reports a silent listener as a timeout", async (t) => {
  const port = await listen(t, () => {
    // Accept the request and never answer.
  });
  const started = Date.now();
  assert.deepEqual(await probe(port, { timeoutMs: 150 }), { state: "conflict", reason: "timeout" });
  assert.ok(Date.now() - started < 5000, "the probe gives up at its timeout");
});

test("fetchLocalHealth rejects with the signal's AbortError and on a cut-off response", async (t) => {
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(fetchLocalHealth("http://127.0.0.1:9/api/health", { signal: controller.signal }), { name: "AbortError" });

  const port = await listen(t, (_request, response) => {
    response.writeHead(200, { "content-length": "100" });
    response.write("{\"product\":");
    setTimeout(() => response.socket.destroy(), 20);
  });
  await assert.rejects(fetchLocalHealth(`http://127.0.0.1:${port}/api/health`));
});
