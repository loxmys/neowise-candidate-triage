import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import vm from "node:vm";
import { createTriageServer } from "./server.mjs";

/**
 * Starts a test HTTP server on an ephemeral local port.
 * @param {Parameters<typeof createTriageServer>[0]} [options]
 */
async function startTestServer(options) {
  const server = createTriageServer(options);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert(address && typeof address === "object");
  const baseUrl = `http://127.0.0.1:${address.port}`;

  return {
    baseUrl,
    async close() {
      server.close();
      await once(server, "close");
    },
  };
}

test("POST /api/triage classifies valid delivery, pricing, and other requests", async (t) => {
  const app = await startTestServer();
  t.after(() => app.close());

  const cases = [
    { text: "Когда приедет доставка в Новосибирск?", expectedTopic: "delivery" },
    { text: "Подскажите цену и стоимость обслуживания", expectedTopic: "pricing" },
    { text: "Хочу поменять контактное лицо в договоре", expectedTopic: "other" },
  ];

  for (const { text, expectedTopic } of cases) {
    const response = await fetch(`${app.baseUrl}/api/triage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text }),
    });

    assert.equal(response.status, 200);
    const body = await response.json();
    assert.deepEqual(Object.keys(body).sort(), ["draft", "status", "topic"]);
    assert.equal(body.status, "ready");
    assert.equal(body.topic, expectedTopic);
    assert.equal(typeof body.draft, "string");
    assert.ok(body.draft.trim().length > 0);
  }
});

test("POST /api/triage rejects empty, missing, non-string input, and malformed JSON with 400 invalid_input", async (t) => {
  const app = await startTestServer();
  t.after(() => app.close());

  const invalidRawPayloads = [
    "",
    "{broken-json",
    "null",
    "true",
    "123",
    '"plain string"',
    '["array"]',
    JSON.stringify({}),
    JSON.stringify({ text: "" }),
    JSON.stringify({ text: "   \n\t  " }),
    JSON.stringify({ text: null }),
    JSON.stringify({ text: 42 }),
    JSON.stringify({ text: ["hello"] }),
    JSON.stringify({ text: { nested: "hello" } }),
  ];

  for (const rawBody of invalidRawPayloads) {
    const response = await fetch(`${app.baseUrl}/api/triage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: rawBody,
    });

    assert.equal(response.status, 400, `Expected 400 for payload: ${rawBody}`);
    const body = await response.json();
    assert.deepEqual(body, { status: "invalid_input" });
  }
});

test("POST /api/triage handles all mock AI failures ([error], [bad-json], [bad-topic], [empty-draft]) with manual_review", async (t) => {
  const app = await startTestServer();
  t.after(() => app.close());

  const failureInputs = [
    "Заявка со сбоем провайдера [error]",
    "Заявка с некорректным форматом [bad-json]",
    "Заявка с неизвестной темой [bad-topic]",
    "Заявка с пустым черновиком [empty-draft]",
  ];

  for (const text of failureInputs) {
    const response = await fetch(`${app.baseUrl}/api/triage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text }),
    });

    assert.equal(response.status, 200, `Expected 200 for failure input: ${text}`);
    const body = await response.json();
    assert.deepEqual(body, {
      status: "manual_review",
      topic: null,
      draft: null,
    });
  }
});

test("POST /api/triage enforces 300ms timeout on [timeout] and returns manual_review quickly", async (t) => {
  const app = await startTestServer();
  t.after(() => app.close());

  const startedAt = performance.now();
  const response = await fetch(`${app.baseUrl}/api/triage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ text: "Долгая заявка [timeout]" }),
  });
  const elapsedMs = performance.now() - startedAt;

  assert.equal(response.status, 200);
  assert.ok(
    elapsedMs >= 250 && elapsedMs < 800,
    `Expected timeout around 300ms (well below 1200ms mock delay), got ${Math.round(elapsedMs)}ms`
  );
  const body = await response.json();
  assert.deepEqual(body, {
    status: "manual_review",
    topic: null,
    draft: null,
  });
});

test("POST /api/triage strips unexpected AI fields and enforces timeout even if classifier ignores AbortSignal", async (t) => {
  const appStrip = await startTestServer({
    classifyFn: async () =>
      JSON.stringify({
        status: "overridden",
        topic: "pricing",
        draft: "  Черновик по стоимости.  ",
        unexpected: "leaked",
      }),
  });
  t.after(() => appStrip.close());

  const okRes = await fetch(`${appStrip.baseUrl}/api/triage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ text: "Сколько стоит?" }),
  });
  assert.equal(okRes.status, 200);
  assert.deepEqual(await okRes.json(), {
    status: "ready",
    topic: "pricing",
    draft: "Черновик по стоимости.",
  });

  const appHang = await startTestServer({
    timeoutMs: 80,
    classifyFn: () => new Promise(() => {}),
  });
  t.after(() => appHang.close());

  const startedAt = performance.now();
  const hangRes = await fetch(`${appHang.baseUrl}/api/triage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ text: "Зависший провайдер" }),
  });
  const elapsedMs = performance.now() - startedAt;

  assert.equal(hangRes.status, 200);
  assert.ok(elapsedMs < 400, `Expected fast fallback, got ${Math.round(elapsedMs)}ms`);
  assert.deepEqual(await hangRes.json(), {
    status: "manual_review",
    topic: null,
    draft: null,
  });
});

test("GET / serves HTML page and unknown routes return 404 not_found", async (t) => {
  const app = await startTestServer();
  t.after(() => app.close());

  const home = await fetch(`${app.baseUrl}/`);
  assert.equal(home.status, 200);
  assert.match(home.headers.get("content-type") ?? "", /text\/html/);
  const htmlText = await home.text();
  assert.match(htmlText, /Входящие заявки/);

  const notFound = await fetch(`${app.baseUrl}/unknown`);
  assert.equal(notFound.status, 404);
  assert.deepEqual(await notFound.json(), { status: "not_found" });
});

test("UI script clears previous draft when manual_review, invalid_input, or network failure follows a ready response", async () => {
  const html = await readFile(new URL("./index.html", import.meta.url), "utf8");
  const scriptMatch = html.match(/<script type="module">([\s\S]*?)<\/script>/);
  assert(scriptMatch, "Expected inline module script in index.html");

  /** @type {((event: { preventDefault: () => void }) => Promise<void>) | null} */
  let submitHandler = null;
  let focused = false;

  const elements = {
    "#triage-form": {
      addEventListener(type, handler) {
        if (type === "submit") submitHandler = handler;
      },
    },
    "#message": {
      value: "",
      focus() {
        focused = true;
      },
    },
    "#submit-btn": { disabled: false },
    "#status-message": { textContent: "", hidden: true, dataset: {} },
    "#triage-card": { hidden: true },
    "#topic-value": { textContent: "" },
    "#draft-value": { textContent: "" },
  };

  /** @type {() => Promise<Response>} */
  let nextFetchImpl = async () => new Response("{}", { status: 200 });

  const context = vm.createContext({
    Object,
    JSON,
    document: {
      querySelector(selector) {
        return elements[selector] ?? null;
      },
    },
    fetch: (...args) => nextFetchImpl(...args),
  });

  vm.runInContext(scriptMatch[1], context);
  assert(submitHandler, "Expected submit listener to be registered");

  const submitForm = async () => {
    await submitHandler({ preventDefault() {} });
  };

  // 1. Successful classification renders topic and draft
  elements["#message"].value = "Сколько стоит доставка?";
  nextFetchImpl = async () =>
    new Response(
      JSON.stringify({
        status: "ready",
        topic: "delivery",
        draft: "Черновик ответа по доставке.",
      }),
      { status: 200, headers: { "Content-Type": "application/json" } }
    );
  await submitForm();

  assert.equal(elements["#triage-card"].hidden, false);
  assert.match(elements["#topic-value"].textContent, /delivery/);
  assert.equal(elements["#draft-value"].textContent, "Черновик ответа по доставке.");
  assert.equal(elements["#status-message"].hidden, true);

  // 2. Fallback to manual_review clears the previous draft and displays manual review notice
  elements["#message"].value = "Заявка со сбоем [timeout]";
  nextFetchImpl = async () =>
    new Response(
      JSON.stringify({
        status: "manual_review",
        topic: null,
        draft: null,
      }),
      { status: 200, headers: { "Content-Type": "application/json" } }
    );
  await submitForm();

  assert.equal(elements["#triage-card"].hidden, true);
  assert.equal(elements["#draft-value"].textContent, "");
  assert.equal(elements["#topic-value"].textContent, "");
  assert.equal(elements["#status-message"].hidden, false);
  assert.match(elements["#status-message"].textContent, /ручной разбор/i);

  // 3. Another ready state followed by invalid_input (400) also clears stale draft
  elements["#message"].value = "Вопрос по цене";
  nextFetchImpl = async () =>
    new Response(
      JSON.stringify({
        status: "ready",
        topic: "pricing",
        draft: "Черновик ответа по цене.",
      }),
      { status: 200, headers: { "Content-Type": "application/json" } }
    );
  await submitForm();
  assert.equal(elements["#draft-value"].textContent, "Черновик ответа по цене.");

  focused = false;
  elements["#message"].value = "   ";
  nextFetchImpl = async () =>
    new Response(JSON.stringify({ status: "invalid_input" }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  await submitForm();

  assert.equal(elements["#triage-card"].hidden, true);
  assert.equal(elements["#draft-value"].textContent, "");
  assert.equal(elements["#topic-value"].textContent, "");
  assert.equal(focused, true);
  assert.equal(elements["#status-message"].dataset.tone, "error");
});
