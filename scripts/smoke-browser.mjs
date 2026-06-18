import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { createServer } from "node:net";

const LIVE_VIEW_ORIGIN = "https://live.browser.run/";

const chromePath = findChrome();
const workerPort = await getFreePort();
const chromePort = await getFreePort();
const profileDir = await mkdtemp(join(tmpdir(), "iframe-live-view-chrome-"));

const worker = spawn("wrangler", ["dev", "--local", "--port", String(workerPort)], {
  stdio: ["ignore", "pipe", "pipe"],
});

const chrome = spawn(chromePath, [
  "--headless=new",
  "--disable-gpu",
  "--no-first-run",
  "--no-default-browser-check",
  `--remote-debugging-port=${chromePort}`,
  `--user-data-dir=${profileDir}`,
  "about:blank",
], {
  stdio: ["ignore", "pipe", "pipe"],
});

try {
  worker.stderr.on("data", forwardProcessOutput("wrangler"));
  chrome.stderr.on("data", forwardProcessOutput("chrome"));

  await waitForHttp(`http://127.0.0.1:${workerPort}/health`, "ok");
  await waitForHttp(`http://127.0.0.1:${chromePort}/json/version`);

  const target = await createChromeTarget(chromePort);
  const page = await connectCdp(target.webSocketDebuggerUrl);
  const liveViewRequests = new Map();
  const liveViewResponses = [];
  const liveViewFailures = [];

  await page.send("Page.enable");
  await page.send("Network.enable");
  await page.send("Runtime.enable");

  page.on("Network.requestWillBeSent", ({ requestId, request }) => {
    if (request.url.startsWith(LIVE_VIEW_ORIGIN)) {
      liveViewRequests.set(requestId, request.url);
    }
  });

  page.on("Network.responseReceived", ({ requestId, response }) => {
    if (response.url.startsWith(LIVE_VIEW_ORIGIN)) {
      liveViewResponses.push({ requestId, response });
    }
  });

  page.on("Network.loadingFailed", ({ requestId, errorText, blockedReason }) => {
    const url = liveViewRequests.get(requestId);
    if (url) {
      liveViewFailures.push({ url, errorText, blockedReason });
    }
  });

  const liveViewUrl = "https://live.browser.run/ui/view?mode=tab&wss=live.browser.run/api/devtools/browser/test/page/target?jwt=test";
  await page.send("Page.navigate", { url: `http://127.0.0.1:${workerPort}/?src=${encodeURIComponent(liveViewUrl)}` });

  await waitForCondition(() => liveViewResponses.length > 0 || liveViewFailures.length > 0);

  if (liveViewFailures.length > 0) {
    throw new Error(`Live View iframe request failed: ${JSON.stringify(liveViewFailures, null, 2)}`);
  }

  const iframeSrc = await evaluate(page, "document.querySelector('#live-view-frame')?.src");
  if (!iframeSrc?.startsWith(LIVE_VIEW_ORIGIN)) {
    throw new Error(`Live View iframe src was not present in the DOM: ${iframeSrc}`);
  }

  const response = liveViewResponses.find((candidate) => candidate.response.status < 400)?.response;
  if (!response) {
    throw new Error(`Live View iframe did not receive a successful response: ${JSON.stringify(liveViewResponses, null, 2)}`);
  }

  page.close();

  console.log(`browser iframe smoke test passed: ${response.status} ${response.url}`);
} finally {
  worker.kill("SIGTERM");
  chrome.kill("SIGTERM");
  await Promise.allSettled([
    waitForExit(worker),
    waitForExit(chrome),
    rm(profileDir, { recursive: true, force: true }),
  ]);
}

function findChrome() {
  const candidates = [
    process.env.CHROME_BIN,
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
  ].filter(Boolean);

  const match = candidates.find((candidate) => existsSync(candidate));
  if (!match) {
    throw new Error("Chrome/Chromium not found. Set CHROME_BIN to run the browser smoke test.");
  }

  return match;
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.unref();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close(() => resolve(address.port));
    });
  });
}

async function waitForHttp(url, expectedText) {
  let lastError;

  for (let attempt = 0; attempt < 60; attempt += 1) {
    try {
      const response = await fetch(url);
      if (response.ok) {
        if (expectedText === undefined || (await response.text()) === expectedText) {
          return response;
        }
      }
    } catch (error) {
      lastError = error;
    }

    await delay(250);
  }

  throw lastError ?? new Error(`Timed out waiting for ${url}`);
}

async function createChromeTarget(port) {
  const response = await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, {
    method: "PUT",
  });

  if (!response.ok) {
    throw new Error(`Could not create Chrome target: ${response.status}`);
  }

  return response.json();
}

async function connectCdp(webSocketUrl) {
  const socket = new WebSocket(webSocketUrl);
  const pending = new Map();
  const listeners = new Map();
  let nextId = 1;

  await new Promise((resolve, reject) => {
    socket.addEventListener("open", resolve, { once: true });
    socket.addEventListener("error", reject, { once: true });
  });

  socket.addEventListener("message", (event) => {
    const message = JSON.parse(typeof event.data === "string" ? event.data : Buffer.from(event.data).toString("utf8"));
    const waiter = pending.get(message.id);

    if (!waiter) {
      for (const listener of listeners.get(message.method) ?? []) {
        listener(message.params);
      }

      return;
    }

    pending.delete(message.id);
    if (message.error) {
      waiter.reject(new Error(message.error.message));
      return;
    }

    waiter.resolve(message.result);
  });

  return {
    send(method, params = {}) {
      const id = nextId;
      nextId += 1;
      socket.send(JSON.stringify({ id, method, params }));

      return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject });
      });
    },
    on(method, listener) {
      const methodListeners = listeners.get(method) ?? [];
      methodListeners.push(listener);
      listeners.set(method, methodListeners);
    },
    close() {
      socket.close();
    },
  };
}

async function evaluate(page, expression) {
  const result = await page.send("Runtime.evaluate", {
    expression,
    returnByValue: true,
  });

  return result.result.value;
}

async function waitForCondition(predicate) {
  for (let attempt = 0; attempt < 60; attempt += 1) {
    if (predicate()) {
      return;
    }

    await delay(250);
  }

  throw new Error("Timed out waiting for browser condition");
}

function waitForExit(process) {
  if (process.exitCode !== null || process.signalCode !== null) {
    return Promise.resolve();
  }

  return new Promise((resolve) => process.once("exit", resolve));
}

function forwardProcessOutput(label) {
  return (chunk) => {
    const output = chunk.toString();
    if (/error|exception|address already in use/i.test(output)) {
      process.stderr.write(`[${label}] ${output}`);
    }
  };
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
