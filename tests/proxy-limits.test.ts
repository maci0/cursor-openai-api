import { afterAll, beforeAll, expect, test } from "bun:test";
import { create, toBinary } from "@bufbuild/protobuf";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { discoverCursorModels } from "../src/models";
import { GetUsableModelsResponseSchema } from "../src/proto/agent_pb";
import { normalizeMessageContent, resolveReasoningModel, startProxy, stopProxy } from "../src/proxy";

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


test("resolves only the requested tier while preserving catalog modifiers", () => {
  const catalog = [
    "gpt-5.3-codex-high-fast",
    "gpt-5.3-codex-high",
    "claude-4.6-opus-max-thinking",
    "gpt-5.4-mini-none",
    "gpt-5.4-mini-low",
    "gpt-5.4-mini-xhigh",
    "gpt-5.1-codex-max",
    "gpt-5.1-codex-max-fast",
    "gpt-5.1-codex-max-high",
  ];
  expect(resolveReasoningModel("gpt-5.3-codex-fast", "high", catalog)).toBe("gpt-5.3-codex-high-fast");
  expect(resolveReasoningModel("gpt-5.3-codex-high-fast", "high", catalog)).toBe("gpt-5.3-codex-high-fast");
  expect(resolveReasoningModel("gpt-5.3-codex-high-fast", "low", catalog)).toBeNull();
  expect(resolveReasoningModel("gpt-5.3-codex-low-fast", "low", catalog)).toBeNull();
  expect(resolveReasoningModel("claude-4.6-opus-thinking", "max", catalog)).toBe("claude-4.6-opus-max-thinking");
  expect(resolveReasoningModel("gpt-5.4-mini", "none", catalog)).toBe("gpt-5.4-mini-none");
  expect(resolveReasoningModel("gpt-5.4-mini", "max", catalog)).toBeNull();
  expect(resolveReasoningModel("gpt-5.4-mini-low", "none", catalog)).toBeNull();
  expect(resolveReasoningModel("gpt-5.1-codex-max", "high", catalog)).toBe("gpt-5.1-codex-max-high");
  expect(resolveReasoningModel("gpt-5.1-codex", "max", catalog)).toBeNull();
  expect(resolveReasoningModel("gpt-5.1-codex-fast", "max", catalog)).toBeNull();
  expect(resolveReasoningModel("gpt-5.1-codex-max", "max", catalog)).toBeNull();
  expect(resolveReasoningModel("gpt-5.1-codex-max-fast", "max", catalog)).toBeNull();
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

test("reports unsupported effort before looking up credentials", async () => {
  const callsBefore = accessTokenCalls;
  for (const model of ["auto", "default"]) {
    const response = await request({ model, reasoning_effort: "high" });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({
      error: { message: "Requested reasoning_effort is unsupported for this model" },
    });
  }
  expect(accessTokenCalls).toBe(callsBefore);
});

test("shares asynchronous discovery and reports unavailable efforts", async () => {
  const directory = await mkdtemp(join(tmpdir(), "cursor-test-"));
  const originalPath = process.env.PATH;
  try {
    const payload = toBinary(GetUsableModelsResponseSchema, create(GetUsableModelsResponseSchema, {
      models: [{ modelId: "fixture-high" }, { modelId: "fixture-max-fast" }],
    }));
    const responsePath = join(directory, "response.bin");
    const curlPath = join(directory, "curl");
    const releasePath = join(directory, "release");
    await writeFile(responsePath, payload);
    await writeFile(curlPath, `#!/bin/sh
fixture_dir=$(dirname "$0")
attempts=0
while [ ! -e "$fixture_dir/release" ] && [ "$attempts" -lt 100 ]; do
  sleep 0.02
  attempts=$((attempts + 1))
done
[ -e "$fixture_dir/release" ] || exit 1
while [ "$#" -gt 0 ]; do
  if [ "$1" = "-o" ]; then
    cp "$fixture_dir/response.bin" "$2"
    printf 200
    exit
  fi
  shift
done
exit 1
`, { mode: 0o700 });
    process.env.PATH = `${directory}:${originalPath}`;
    useFixtureToken = true;

    const pending = discoverCursorModels("local-fixture-token");
    expect(discoverCursorModels("local-fixture-token")).toBe(pending);
    let discovered = false;
    void pending.then(() => { discovered = true; });

    const unrelated = await request({ reasoning_effort: "invalid" });
    expect(unrelated.status).toBe(400);
    expect(discovered).toBe(false);
    await writeFile(releasePath, "");
    const unsupported = await request({ model: "fixture", reasoning_effort: "low" });
    expect(unsupported.status).toBe(400);
    expect(await unsupported.json()).toMatchObject({
      error: { message: "Requested reasoning_effort is unavailable for this model" },
    });
    for (const model of ["fixture-fast", "fixture-max-fast"]) {
      const supported = await request({ model, reasoning_effort: "max", messages: [] });
      expect(supported.status).toBe(400);
      expect(await supported.json()).toMatchObject({ error: { message: "No user message found" } });
    }

    await writeFile(curlPath, "#!/bin/sh\nexit 1\n");
    for (const model of ["fixture", "fixture-high"]) {
      const unavailable = await request({ model, reasoning_effort: "high" });
      expect(unavailable.status).toBe(503);
      expect(await unavailable.json()).toMatchObject({
        error: { message: "Could not verify a Cursor model for the requested reasoning_effort" },
      });
    }
  } finally {
    useFixtureToken = false;
    process.env.PATH = originalPath;
    await rm(directory, { recursive: true, force: true });
  }
});
