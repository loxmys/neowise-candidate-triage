import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { classify } from "./mock-ai.mjs";

/**
 * @typedef {"delivery" | "pricing" | "other"} TriageTopic
 * @typedef {{ status: "ready", topic: TriageTopic, draft: string }} ReadyResponse
 * @typedef {{ status: "manual_review", topic: null, draft: null }} ManualReviewResponse
 * @typedef {{ status: "invalid_input" }} InvalidInputResponse
 */

const html = await readFile(new URL("./index.html", import.meta.url));

export const ALLOWED_TOPICS = new Set(["delivery", "pricing", "other"]);
export const DEFAULT_AI_TIMEOUT_MS = 300;
const MAX_BODY_BYTES = 1_048_576; // 1 MiB

const MANUAL_REVIEW_BODY = Object.freeze({
  status: "manual_review",
  topic: null,
  draft: null,
});

/**
 * @param {import("node:http").ServerResponse} response
 * @param {number} status
 * @param {unknown} body
 */
function json(response, status, body) {
  response.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  response.end(JSON.stringify(body));
}

/**
 * Reads UTF-8 request body with a size limit.
 * @param {import("node:http").IncomingMessage} request
 * @returns {Promise<string | null>}
 */
async function readRequestBody(request) {
  const chunks = [];
  let totalBytes = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    totalBytes += buffer.length;
    if (totalBytes > MAX_BODY_BYTES) {
      return null;
    }
    chunks.push(buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/**
 * Validates incoming JSON body and extracts non-empty text.
 * @param {string | null} rawBody
 * @returns {string | null}
 */
export function parseInputPayload(rawBody) {
  if (typeof rawBody !== "string" || rawBody.length === 0) {
    return null;
  }
  let payload;
  try {
    payload = JSON.parse(rawBody);
  } catch {
    return null;
  }
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) {
    return null;
  }
  if (typeof payload.text !== "string" || payload.text.trim().length === 0) {
    return null;
  }
  return payload.text;
}

/**
 * Validates raw AI output string against the allowed schema.
 * @param {unknown} rawOutput
 * @returns {ReadyResponse | null}
 */
export function parseModelOutput(rawOutput) {
  if (typeof rawOutput !== "string") {
    return null;
  }
  let parsed;
  try {
    parsed = JSON.parse(rawOutput);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return null;
  }
  if (typeof parsed.topic !== "string" || !ALLOWED_TOPICS.has(parsed.topic)) {
    return null;
  }
  if (typeof parsed.draft !== "string" || parsed.draft.trim().length === 0) {
    return null;
  }
  return {
    status: "ready",
    topic: /** @type {TriageTopic} */ (parsed.topic),
    draft: parsed.draft.trim(),
  };
}

/**
 * Calls the AI classifier with a hard timeout and AbortSignal cancellation.
 * @param {(text: string, options?: { signal?: AbortSignal }) => Promise<string>} classifyFn
 * @param {string} text
 * @param {number} timeoutMs
 * @returns {Promise<string>}
 */
async function classifyWithTimeout(classifyFn, text, timeoutMs) {
  const controller = new AbortController();
  let timer;
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const timeoutError = new Error(`AI timeout after ${timeoutMs}ms`);
      controller.abort(timeoutError);
      reject(timeoutError);
    }, timeoutMs);
  });

  const classifyPromise = Promise.resolve().then(() =>
    classifyFn(text, { signal: controller.signal })
  );
  classifyPromise.catch(() => {});

  try {
    return await Promise.race([classifyPromise, timeoutPromise]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Creates the HTTP server instance (exported for automated tests).
 * @param {{
 *   classifyFn?: (text: string, options?: { signal?: AbortSignal }) => Promise<string>,
 *   timeoutMs?: number
 * }} [options]
 */
export function createTriageServer({
  classifyFn = classify,
  timeoutMs = DEFAULT_AI_TIMEOUT_MS,
} = {}) {
  return createServer(async (request, response) => {
    const pathname = new URL(request.url ?? "/", "http://127.0.0.1").pathname;

    if (request.method === "GET" && pathname === "/") {
      response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      response.end(html);
      return;
    }

    if (request.method !== "POST" || pathname !== "/api/triage") {
      return json(response, 404, { status: "not_found" });
    }

    try {
      const rawBody = await readRequestBody(request);
      const text = parseInputPayload(rawBody);
      if (text === null) {
        return json(response, 400, { status: "invalid_input" });
      }

      try {
        const rawAiOutput = await classifyWithTimeout(classifyFn, text, timeoutMs);
        const validated = parseModelOutput(rawAiOutput);
        if (!validated) {
          return json(response, 200, MANUAL_REVIEW_BODY);
        }
        return json(response, 200, validated);
      } catch {
        return json(response, 200, MANUAL_REVIEW_BODY);
      }
    } catch {
      return json(response, 500, { status: "server_error" });
    }
  });
}

function isExecutedDirectly() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isExecutedDirectly()) {
  const port = Number(process.env.PORT || 3000);
  createTriageServer().listen(port, "127.0.0.1", () => {
    console.log(`Server listening on http://127.0.0.1:${port}`);
  });
}
