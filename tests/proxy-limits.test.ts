import { afterAll, beforeAll, expect, test } from "bun:test";
import { startProxy, stopProxy } from "../src/proxy";

const user = { role: "user", content: "hello" };
const tool = (description: string) => ({
  type: "function",
  function: { name: "example", description },
});
let port: number;
let accessTokenCalls = 0;

beforeAll(async () => {
  port = await startProxy(async () => {
    accessTokenCalls++;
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
