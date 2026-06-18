const BROWSER_API_ORIGIN = "https://fake.host";

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === "/health") {
      return new Response("ok", {
        headers: { "content-type": "text/plain; charset=utf-8" },
      });
    }

    if (url.pathname === "/api/session" && request.method === "POST") {
      return createSession(request, env);
    }

    if (url.pathname === "/api/devtools-url" && request.method === "POST") {
      return refreshDevtoolsUrl(request, env);
    }

    if (url.pathname !== "/") {
      return new Response("Not found", { status: 404 });
    }

    const initialSrc = normalizeLiveViewUrl(url.searchParams.get("src"));
    const initialDevtoolsUrl = getNativeDevtoolsUrl(initialSrc);

    return new Response(renderPage(initialSrc, initialDevtoolsUrl), {
      headers: {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
      },
    });
  },
};

async function createSession(request, env) {
  if (!env.MYBROWSER) {
    return Response.json({ error: "Browser binding MYBROWSER is not configured." }, { status: 500 });
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: "Expected JSON body." }, { status: 400 });
  }

  const targetUrl = normalizeTargetUrl(body?.url);
  if (!targetUrl) {
    return Response.json({ error: "Enter a valid http:// or https:// URL." }, { status: 400 });
  }

  const acquireUrl = `${BROWSER_API_ORIGIN}/v1/devtools/browser?keep_alive=600000&targets=true`;
  const acquireResponse = await env.MYBROWSER.fetch(acquireUrl, { method: "POST" });
  if (!acquireResponse.ok) {
    return Response.json({ error: await acquireResponse.text() }, { status: acquireResponse.status });
  }

  const acquire = await acquireResponse.json();
  const sessionId = acquire.sessionId;
  let targetId;

  const createTargetResponse = await env.MYBROWSER.fetch(`${BROWSER_API_ORIGIN}/v1/devtools/browser/${sessionId}/json/new?${targetUrl}`, {
    method: "PUT",
  });

  if (!createTargetResponse.ok) {
    return Response.json({ error: await createTargetResponse.text(), sessionId }, { status: createTargetResponse.status });
  }

  const createdTarget = await createTargetResponse.json();
  targetId = createdTarget.id;

  const createdTargetWebSocketUrl = createdTarget.webSocketDebuggerUrl;
  if (!createdTargetWebSocketUrl) {
    return Response.json({ error: "Browser Run did not return a target WebSocket URL.", sessionId, createdTarget }, { status: 502 });
  }

  let pageCdp;
  try {
    pageCdp = await connectPublicCdp(createdTargetWebSocketUrl);
    await pageCdp.send("Page.enable");
    await pageCdp.send("Page.navigate", { url: targetUrl });
  } finally {
    pageCdp?.close();
  }

  const targets = await waitForTargetList(env.MYBROWSER, sessionId, targetId, targetUrl);
  const target = targets.find((candidate) => candidate.id === targetId) ?? targets.find((candidate) => candidate.type === "page") ?? targets[0] ?? acquire.targets?.[0];
  const liveViewUrl = normalizeLiveViewUrl(target?.devtoolsFrontendUrl);

  if (!liveViewUrl) {
    return Response.json({ error: "Browser Run did not return a Live View URL.", sessionId, targets }, { status: 502 });
  }

  return Response.json({
    sessionId,
    targetUrl,
    liveViewUrl,
    nativeDevtoolsUrl: getNativeDevtoolsUrl(liveViewUrl),
    target,
  });
}

async function refreshDevtoolsUrl(request, env) {
  if (!env.MYBROWSER) {
    return Response.json({ error: "Browser binding MYBROWSER is not configured." }, { status: 500 });
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: "Expected JSON body." }, { status: 400 });
  }

  const sessionId = typeof body?.sessionId === "string" ? body.sessionId.trim() : "";
  const targetId = typeof body?.targetId === "string" ? body.targetId.trim() : "";

  if (!/^[0-9a-f-]{36}$/i.test(sessionId) || !/^[a-z0-9]+$/i.test(targetId)) {
    return Response.json({ error: "Expected a valid Browser Run session ID and target ID." }, { status: 400 });
  }

  const targetsResponse = await env.MYBROWSER.fetch(`${BROWSER_API_ORIGIN}/v1/devtools/browser/${sessionId}/json/list`);
  if (!targetsResponse.ok) {
    return Response.json({ error: await targetsResponse.text(), sessionId }, { status: targetsResponse.status });
  }

  const targets = await targetsResponse.json();
  const target = targets.find((candidate) => candidate.id === targetId);
  const liveViewUrl = normalizeLiveViewUrl(target?.devtoolsFrontendUrl);

  if (!target || !liveViewUrl) {
    return Response.json({ error: "Could not find a fresh Live View URL for that target.", sessionId, targetId }, { status: 404 });
  }

  return Response.json({
    sessionId,
    targetId,
    liveViewUrl,
    nativeDevtoolsUrl: getNativeDevtoolsUrl(liveViewUrl),
    target,
  });
}

async function connectPublicCdp(webSocketDebuggerUrl) {
  const url = new URL(webSocketDebuggerUrl);
  url.protocol = "https:";

  const response = await fetch(url, {
    headers: { Upgrade: "websocket" },
  });

  if (!response.webSocket) {
    throw new Error(`Could not connect to page CDP websocket: ${response.status} ${await response.text()}`);
  }

  const socket = response.webSocket;
  const pending = new Map();
  let nextId = 1;
  socket.accept();

  socket.addEventListener("message", (event) => {
    const message = JSON.parse(event.data);
    const waiter = pending.get(message.id);
    if (!waiter) {
      return;
    }

    pending.delete(message.id);
    if (message.error) {
      waiter.reject(new Error(message.error.message));
      return;
    }

    waiter.resolve(message.result);
  });

  socket.addEventListener("close", () => {
    for (const waiter of pending.values()) {
      waiter.reject(new Error("Page CDP websocket closed."));
    }
    pending.clear();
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
    close() {
      socket.close();
    },
  };
}

async function waitForTargetList(browserBinding, sessionId, targetId, expectedUrl) {
  let lastTargets = [];

  for (let attempt = 0; attempt < 40; attempt += 1) {
    const targetsResponse = await browserBinding.fetch(`${BROWSER_API_ORIGIN}/v1/devtools/browser/${sessionId}/json/list`);
    if (!targetsResponse.ok) {
      throw new Error(await targetsResponse.text());
    }

    lastTargets = await targetsResponse.json();
    if (!targetId) {
      return lastTargets;
    }

    const target = lastTargets.find((candidate) => candidate.id === targetId);
    if (target?.devtoolsFrontendUrl && (!expectedUrl || target.url !== "about:blank")) {
      return lastTargets;
    }

    await new Promise((resolve) => setTimeout(resolve, 250));
  }

  return lastTargets;
}

function normalizeTargetUrl(value) {
  if (!value || typeof value !== "string") {
    return null;
  }

  const trimmed = value.trim();
  const withProtocol = /^[a-z][a-z0-9+.-]*:/i.test(trimmed) ? trimmed : `https://${trimmed}`;

  try {
    const url = new URL(withProtocol);
    if (!["http:", "https:"].includes(url.protocol)) {
      return null;
    }

    return url.toString();
  } catch {
    return null;
  }
}

function normalizeLiveViewUrl(value) {
  const wssTarget = getWssTarget(value);
  return wssTarget ? getTabLiveViewUrl(wssTarget) : null;
}

function getTabLiveViewUrl(wssTarget) {
  return `https://live.browser.run/ui/view?mode=tab&wss=${encodeURIComponent(wssTarget)}`;
}

function getNativeDevtoolsUrl(value) {
  const wssTarget = getWssTarget(value);
  if (!wssTarget) {
    return null;
  }

  return `devtools://devtools/bundled/inspector.html?ws=${encodeURIComponent(wssTarget)}`;
}

function getWssTarget(value) {
  if (!value) {
    return null;
  }

  const trimmed = value.trim();

  try {
    if (trimmed.startsWith("wss://")) {
      const wssUrl = new URL(trimmed);
      if (wssUrl.hostname !== "live.browser.run") {
        return null;
      }

      return `${wssUrl.host}${wssUrl.pathname}${wssUrl.search}`;
    }

    const liveViewUrl = new URL(trimmed);
    if (liveViewUrl.hostname !== "live.browser.run" || !liveViewUrl.pathname.startsWith("/ui/")) {
      return null;
    }

    const wssTarget = liveViewUrl.searchParams.get("wss");
    if (!wssTarget) {
      return null;
    }

    const wssUrl = new URL(`wss://${wssTarget}`);
    if (wssUrl.hostname !== "live.browser.run") {
      return null;
    }

    return `${wssUrl.host}${wssUrl.pathname}${wssUrl.search}`;
  } catch {
    return null;
  }
}

function renderPage(initialSrc, initialDevtoolsUrl) {
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <title>Browser Run Live View iframe</title>
    <style>
      :root {
        color-scheme: dark;
        font-family: Inter, ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
        background: #070b16;
        color: #eef4ff;
      }

      * {
        box-sizing: border-box;
      }

      body {
        min-height: 100vh;
        margin: 0;
        background:
          radial-gradient(circle at top left, rgba(42, 121, 255, 0.35), transparent 34rem),
          radial-gradient(circle at 80% 10%, rgba(246, 130, 31, 0.2), transparent 28rem),
          #070b16;
      }

      main {
        display: grid;
        grid-template-rows: auto 1fr;
        min-height: 100vh;
        gap: 1rem;
        padding: clamp(1rem, 2.5vw, 2rem);
      }

      .panel {
        border: 1px solid rgba(255, 255, 255, 0.12);
        border-radius: 1.25rem;
        background: rgba(11, 18, 33, 0.82);
        box-shadow: 0 24px 90px rgba(0, 0, 0, 0.34);
        overflow: hidden;
      }

      .controls {
        display: grid;
        gap: 1rem;
        padding: 1rem;
      }

      h1 {
        margin: 0;
        font-size: clamp(1.35rem, 2.8vw, 2.6rem);
        letter-spacing: -0.04em;
      }

      p {
        margin: 0;
        color: #bac8df;
        line-height: 1.55;
      }

      form {
        display: grid;
        grid-template-columns: 1fr auto;
        gap: 0.75rem;
      }

      input,
      button {
        border: 0;
        border-radius: 0.8rem;
        font: inherit;
      }

      input {
        width: 100%;
        padding: 0.9rem 1rem;
        background: #111a2d;
        color: #eef4ff;
        outline: 1px solid rgba(255, 255, 255, 0.14);
      }

      input:focus {
        outline: 2px solid #f6821f;
      }

      button {
        padding: 0.9rem 1.15rem;
        background: #f6821f;
        color: #111;
        font-weight: 800;
        cursor: pointer;
      }

      .status {
        min-height: 1.5rem;
        color: #91dfa9;
      }

      .status.error {
        color: #ff9b9b;
      }

      .viewer {
        position: relative;
        min-height: 36rem;
      }

      .empty-state {
        display: none;
        min-height: 36rem;
        align-items: center;
        justify-content: center;
        padding: 2rem;
        text-align: center;
        background: rgba(255, 255, 255, 0.03);
      }

      .viewer.empty .empty-state {
        display: flex;
      }

      .viewer.empty iframe {
        display: none;
      }

      .native-devtools {
        display: grid;
        gap: 0.75rem;
        padding-top: 0.25rem;
      }

      .actions {
        display: flex;
        flex-wrap: wrap;
        gap: 0.75rem;
        align-items: center;
      }

      .devtools-link {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        min-height: 2.85rem;
        padding: 0.8rem 1rem;
        border-radius: 0.8rem;
        background: #78a8ff;
        color: #061021;
        font-weight: 800;
        text-decoration: none;
      }

      .devtools-url {
        display: block;
        max-width: 100%;
        overflow-wrap: anywhere;
        padding: 0.8rem 1rem;
        border-radius: 0.8rem;
        background: rgba(120, 168, 255, 0.1);
      }

      iframe {
        display: block;
        width: 100%;
        height: 100%;
        min-height: 36rem;
        border: 0;
        background: #fff;
      }

      code {
        color: #ffd4a8;
      }

      @media (max-width: 720px) {
        form {
          grid-template-columns: 1fr;
        }

        .viewer,
        iframe {
          min-height: 70vh;
        }
      }
    </style>
  </head>
  <body>
    <main>
      <section class="panel controls">
        <h1>Browser Run Live View iframe</h1>
        <p>Enter a website URL to open in a new Browser Run session, or paste an existing <code>devtoolsFrontendUrl</code> / <code>wss://live.browser.run/...</code> URL.</p>
        <form id="live-view-form">
          <input id="live-view-src" name="src" value="${escapeHtml(initialSrc ?? "")}" placeholder="https://example.com" autocomplete="off" spellcheck="false" aria-label="Website URL or Live View URL">
          <button type="submit">Load Live View</button>
        </form>
        <p id="status" class="status">${initialSrc ? `Loaded iframe source: <code>${escapeHtml(initialSrc)}</code>` : "Enter a website URL to create a Browser Run session."}</p>
        <div class="native-devtools">
          <p>Native Chrome DevTools can connect directly to the same Browser Run tab. Opening or copying the DevTools URL pauses the iframe because the remote target connection is exclusive.</p>
          <div class="actions">
            <a id="native-devtools-link" class="devtools-link" href="${escapeHtml(initialDevtoolsUrl ?? "#")}">Open Native DevTools</a>
            <button id="copy-native-devtools" type="button">Copy Fresh DevTools URL</button>
          </div>
          <code id="native-devtools-url" class="devtools-url">${escapeHtml(initialDevtoolsUrl ?? "No valid Live View URL loaded.")}</code>
        </div>
      </section>

      <section id="viewer" class="panel viewer${initialSrc ? "" : " empty"}" aria-label="Live View iframe container">
        <div class="empty-state">
          <p id="empty-state-message">Waiting for a Browser Run session. Enter a site like <code>example.com</code>, or paste a real Browser Run <code>devtoolsFrontendUrl</code>.</p>
        </div>
        <iframe id="live-view-frame"${initialSrc ? ` src="${escapeHtml(initialSrc)}"` : ""} allow="clipboard-read; clipboard-write; fullscreen" referrerpolicy="no-referrer"></iframe>
      </section>
    </main>

    <script>
      const form = document.querySelector("#live-view-form");
      const input = document.querySelector("#live-view-src");
      const submit = form.querySelector("button[type='submit']");
      const viewer = document.querySelector("#viewer");
      const frame = document.querySelector("#live-view-frame");
      const emptyStateMessage = document.querySelector("#empty-state-message");
      const status = document.querySelector("#status");
      const nativeDevtoolsLink = document.querySelector("#native-devtools-link");
      const nativeDevtoolsUrl = document.querySelector("#native-devtools-url");
      const copyNativeDevtools = document.querySelector("#copy-native-devtools");
      let currentSessionId = null;
      let currentTargetId = null;
      let currentLiveViewUrl = frame.src || null;

      function normalizeLiveViewUrl(value) {
        const wssTarget = getWssTarget(value);
        return wssTarget ? getTabLiveViewUrl(wssTarget) : null;
      }

      function getTabLiveViewUrl(wssTarget) {
        return "https://live.browser.run/ui/view?mode=tab&wss=" + encodeURIComponent(wssTarget);
      }

      function getNativeDevtoolsUrl(value) {
        const wssTarget = getWssTarget(value);
        return wssTarget ? "devtools://devtools/bundled/inspector.html?ws=" + encodeURIComponent(wssTarget) : null;
      }

      function getWssTarget(value) {
        const trimmed = value.trim();

        try {
          if (trimmed.startsWith("wss://")) {
            const wssUrl = new URL(trimmed);
            if (wssUrl.hostname !== "live.browser.run") {
              return null;
            }

            return wssUrl.host + wssUrl.pathname + wssUrl.search;
          }

          const liveViewUrl = new URL(trimmed);
          if (liveViewUrl.hostname !== "live.browser.run" || !liveViewUrl.pathname.startsWith("/ui/")) {
            return null;
          }

          const wssTarget = liveViewUrl.searchParams.get("wss");
          if (!wssTarget) {
            return null;
          }

          const wssUrl = new URL("wss://" + wssTarget);
          if (wssUrl.hostname !== "live.browser.run") {
            return null;
          }

          return wssUrl.host + wssUrl.pathname + wssUrl.search;
        } catch {
          return null;
        }
      }

      function updateNativeDevtools(nextSrc) {
        const nextDevtoolsUrl = getNativeDevtoolsUrl(nextSrc);
        if (!nextDevtoolsUrl) {
          nativeDevtoolsLink.href = "#";
          nativeDevtoolsUrl.textContent = "No valid Live View URL loaded.";
          return;
        }

        nativeDevtoolsLink.href = nextDevtoolsUrl;
        nativeDevtoolsUrl.textContent = nextDevtoolsUrl;
      }

      function getTargetInfo(value) {
        const wssTarget = getWssTarget(value);
        const prefix = "live.browser.run/api/devtools/browser/";
        if (!wssTarget?.startsWith(prefix)) {
          return null;
        }

        const parts = wssTarget.slice(prefix.length).split("/");
        const sessionId = parts[0];
        const targetId = parts[2]?.split("?")[0];
        if (!sessionId || parts[1] !== "page" || !targetId) {
          return null;
        }

        return { sessionId, targetId };
      }

      function setCurrentTarget(nextSrc, targetInfo) {
        const nextTargetInfo = targetInfo || getTargetInfo(nextSrc);
        currentSessionId = nextTargetInfo?.sessionId || null;
        currentTargetId = nextTargetInfo?.targetId || null;
      }

      async function refreshNativeDevtoolsUrl() {
        if (!currentSessionId || !currentTargetId) {
          const existing = nativeDevtoolsUrl.textContent;
          return existing.startsWith("devtools://") ? existing : null;
        }

        const response = await fetch("/api/devtools-url", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ sessionId: currentSessionId, targetId: currentTargetId }),
        });
        const result = await response.json();

        if (!response.ok) {
          throw new Error(result.error || "Could not refresh the DevTools URL.");
        }

        updateNativeDevtools(result.liveViewUrl);
        setCurrentTarget(result.liveViewUrl, { sessionId: result.sessionId, targetId: result.targetId });
        return result.nativeDevtoolsUrl;
      }

      function setLoadedLiveView(nextSrc, label, inputValue = nextSrc, targetInfo = null) {
        currentLiveViewUrl = nextSrc;
        frame.src = nextSrc;
        viewer.classList.remove("empty");
        emptyStateMessage.innerHTML = "Waiting for a Browser Run session. Enter a site like <code>example.com</code>, or paste a real Browser Run <code>devtoolsFrontendUrl</code>.";
        input.value = inputValue;
        status.classList.remove("error");
        status.innerHTML = label + ": <code></code>";
        status.querySelector("code").textContent = nextSrc;
        updateNativeDevtools(nextSrc);
        setCurrentTarget(nextSrc, targetInfo);

        const pageUrl = new URL(location.href);
        pageUrl.searchParams.set("src", nextSrc);
        history.replaceState(null, "", pageUrl);
      }

      function pauseLiveViewForNativeDevtools() {
        if (!currentLiveViewUrl) {
          return;
        }

        frame.removeAttribute("src");
        viewer.classList.add("empty");
        emptyStateMessage.textContent = "Live View iframe paused so native Chrome DevTools can keep the remote Browser Run connection. Reload Live View to watch in the iframe again.";
      }

      form.addEventListener("submit", async (event) => {
        event.preventDefault();

        const nextSrc = normalizeLiveViewUrl(input.value);
        if (nextSrc) {
          setLoadedLiveView(nextSrc, "Loaded iframe source");
          return;
        }

        submit.disabled = true;
        submit.textContent = "Starting...";
        status.classList.remove("error");
        status.textContent = "Creating Browser Run session and navigating remote Chrome...";

        try {
          const response = await fetch("/api/session", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ url: input.value }),
          });
          const result = await response.json();

          if (!response.ok) {
            throw new Error(result.error || "Could not create Browser Run session.");
          }

          setLoadedLiveView(result.liveViewUrl, "Created Browser Run session " + result.sessionId, result.targetUrl, {
            sessionId: result.sessionId,
            targetId: result.target.id,
          });
        } catch (error) {
          status.classList.add("error");
          status.textContent = error.message;
        } finally {
          submit.disabled = false;
          submit.textContent = "Load Live View";
        }
      });

      copyNativeDevtools.addEventListener("click", async () => {
        copyNativeDevtools.disabled = true;
        copyNativeDevtools.textContent = "Refreshing...";

        try {
          const value = await refreshNativeDevtoolsUrl();
          if (!value?.startsWith("devtools://")) {
            return;
          }

          pauseLiveViewForNativeDevtools();
          await navigator.clipboard.writeText(value);
          copyNativeDevtools.textContent = "Copied fresh URL";
          setTimeout(() => {
            copyNativeDevtools.textContent = "Copy Fresh DevTools URL";
          }, 1400);
        } catch (error) {
          status.classList.add("error");
          status.textContent = error.message;
          copyNativeDevtools.textContent = "Copy Fresh DevTools URL";
        } finally {
          copyNativeDevtools.disabled = false;
        }
      });

      nativeDevtoolsLink.addEventListener("click", async (event) => {
        if (!currentSessionId || !currentTargetId) {
          return;
        }

        event.preventDefault();
        try {
          const value = await refreshNativeDevtoolsUrl();
          if (value?.startsWith("devtools://")) {
            pauseLiveViewForNativeDevtools();
            location.href = value;
          }
        } catch (error) {
          status.classList.add("error");
          status.textContent = error.message;
        }
      });

      setCurrentTarget(input.value || frame.src);
    </script>
  </body>
</html>`;
}

function escapeHtml(value) {
  return value.replace(/[&<>"]/g, (character) => {
    return {
      "&": "&amp;",
      "<": "&lt;",
      ">": "&gt;",
      "\"": "&quot;",
    }[character];
  });
}
