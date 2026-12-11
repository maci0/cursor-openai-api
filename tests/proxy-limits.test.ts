import { afterAll, beforeAll, expect, test } from "bun:test";
import { modelWithReasoningEffort, normalizeMessageContent, startProxy, stopProxy } from "../src/proxy";

const user = { role: "user", content: "hello" };
const tool = (description: string) => ({
  type: "function",
  function: { name: "example", description },
});
let port: number;
let accessTokenCalls = 0;
let useFixtureToken = false;

beforeAll(async () => {
  port = await startProxy(async () => {
    accessTokenCalls++;
    if (useFixtureToken) return "local-fixture-token";
    throw new Error("Local test stops before upstream");
  });
});
afterAll(stopProxy);

function request(body: object) {
  return fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ model: "auto", messages: [user], ...body }),
  });
}

const system = (content: string) => [{ role: "system", content }, user];

test.each([
  [{ tools: Array.from({ length: 9 }, () => tool("fixture")) }, "eight tools"],
  [{ tools: [tool("é".repeat(101))] }, "200 UTF-8 bytes"],
  [{ messages: system("é".repeat(1501)) }, "3000 UTF-8 bytes"],
] as const)("reports a local size limit before accessing Cursor", async (body, message) => {
  const callsBefore = accessTokenCalls;
  const response = await request(body);
  expect(response.status).toBe(413);
  expect(await response.json()).toMatchObject({
    error: { type: "invalid_request_error", message: expect.stringContaining(message) },
  });
  expect(accessTokenCalls).toBe(callsBefore);
});

test("accepts inputs at the exact local limits", async () => {
  const response = await request({
    tools: Array.from({ length: 8 }, () => tool("é".repeat(100))),
    messages: system("é".repeat(1500)),
  });
  expect(response.status).toBe(500);
  expect(await response.json()).toMatchObject({
    error: { message: "Local test stops before upstream" },
  });
  expect(accessTokenCalls).toBe(1);
});


test("preserves model IDs unless reasoning effort is explicit", () => {
  expect(modelWithReasoningEffort("claude-4-sonnet", undefined)).toBe("claude-4-sonnet");
  expect(modelWithReasoningEffort("gpt-4o", null)).toBe("gpt-4o");
  expect(modelWithReasoningEffort("claude-sonnet-5", "high")).toBe("claude-sonnet-5-high");
  expect(modelWithReasoningEffort("claude-sonnet-5-high", "low")).toBe("claude-sonnet-5-high");
  expect(modelWithReasoningEffort("somehigh", "low")).toBe("somehigh-low");
  expect(modelWithReasoningEffort("auto", "high")).toBe("auto");
});

test("preserves structured text and rejects unsupported content", async () => {
  expect(normalizeMessageContent([{ type: "text", text: "hello " }, { type: "text", text: "world" }]))
    .toBe("hello world");
  const callsBefore = accessTokenCalls;
  const response = await request({
    messages: [user, { role: "user", content: [{ type: "image_url", image_url: {} }] }],
  });
  expect(response.status).toBe(400);
  expect(await response.json()).toMatchObject({
    error: { message: "Only text message content is supported" },
  });
  expect(accessTokenCalls).toBe(callsBefore);
});

test("checks byte limits after normalizing structured text", async () => {
  const response = await request({
    messages: [
      { role: "system", content: [{ type: "text", text: "é".repeat(1501) }] },
      user,
    ],
  });
  expect(response.status).toBe(413);
});

test("rejects invalid reasoning effort locally", async () => {
  const callsBefore = accessTokenCalls;
  const response = await request({ reasoning_effort: "unsupported" });
  expect(response.status).toBe(400);
  expect(await response.json()).toMatchObject({ error: { message: "Invalid reasoning_effort" } });
  expect(accessTokenCalls).toBe(callsBefore);
});

test("returns the JSON error envelope for an asynchronous chat failure", async () => {
  useFixtureToken = true;
  try {
    const response = await request({ messages: null });
    expect(response.status).toBe(500);
    expect(await response.json()).toMatchObject({
      error: { type: "server_error", code: "internal_error" },
    });
  } finally {
    useFixtureToken = false;
  }
});
