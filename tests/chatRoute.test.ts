import test from "node:test";
import assert from "node:assert";
import { POST } from "../app/api/chat/route.ts";
import { resetChatGuardState } from "../lib/chatGuard.ts";

test("POST /api/chat returns 400 when request body is empty or invalid", async () => {
  resetChatGuardState();
  const req = new Request("http://localhost:3000/api/chat", {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-forwarded-for": "1.1.1.1" },
    body: JSON.stringify({}),
  });

  const res = await POST(req);
  assert.strictEqual(res.status, 400);
  const data = await res.json();
  assert.ok(data.error.includes("Invalid messages"));
});

test("POST /api/chat returns 400 when messages array is empty", async () => {
  resetChatGuardState();
  const req = new Request("http://localhost:3000/api/chat", {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-forwarded-for": "1.1.1.2" },
    body: JSON.stringify({ messages: [] }),
  });

  const res = await POST(req);
  assert.strictEqual(res.status, 400);
  const data = await res.json();
  assert.ok(data.error.includes("Invalid messages"));
});

test("POST /api/chat rejects single-letter spam with 400", async () => {
  resetChatGuardState();
  const req = new Request("http://localhost:3000/api/chat", {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-forwarded-for": "1.1.1.3" },
    body: JSON.stringify({ messages: [{ role: "user", content: "a" }] }),
  });

  const res = await POST(req);
  assert.strictEqual(res.status, 400);
  const data = await res.json();
  assert.ok(data.error.includes("too short"));
});

test("POST /api/chat rejects oversized payload with 413", async () => {
  resetChatGuardState();
  const hugeContent = "a".repeat(25_000);
  const req = new Request("http://localhost:3000/api/chat", {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-forwarded-for": "1.1.1.4" },
    body: JSON.stringify({ messages: [{ role: "user", content: hugeContent }] }),
  });

  const res = await POST(req);
  assert.strictEqual(res.status, 413);
});

test("POST /api/chat returns 429 with Retry-After on rapid-fire requests", async () => {
  resetChatGuardState();
  const originalKey = process.env.GEMINI_API_KEY;
  delete process.env.GEMINI_API_KEY;

  try {
    // First request passes guard (fails at missing API key with 500)
    const req1 = new Request("http://localhost:3000/api/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-forwarded-for": "2.2.2.2" },
      body: JSON.stringify({
        messages: [{ role: "user", content: "What is your MOQ?" }],
      }),
    });
    const res1 = await POST(req1);
    assert.strictEqual(res1.status, 500);

    // Immediate second request from same IP is rate limited
    const req2 = new Request("http://localhost:3000/api/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-forwarded-for": "2.2.2.2" },
      body: JSON.stringify({
        messages: [{ role: "user", content: "What is your pricing?" }],
      }),
    });
    const res2 = await POST(req2);
    assert.strictEqual(res2.status, 429);
    assert.ok(res2.headers.get("Retry-After"));
  } finally {
    if (originalKey) {
      process.env.GEMINI_API_KEY = originalKey;
    }
  }
});

test("POST /api/chat returns 500 when GEMINI_API_KEY is missing", async () => {
  resetChatGuardState();
  const originalKey = process.env.GEMINI_API_KEY;
  const originalProvider = process.env.AI_PROVIDER;
  delete process.env.GEMINI_API_KEY;
  delete process.env.AI_PROVIDER;

  try {
    const req = new Request("http://localhost:3000/api/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-forwarded-for": "3.3.3.3" },
      body: JSON.stringify({
        messages: [{ role: "user", content: "What is your MOQ?" }],
      }),
    });

    const res = await POST(req);
    assert.strictEqual(res.status, 500);
    const data = await res.json();
    assert.ok(data.error.includes("GEMINI_API_KEY is not configured"));
  } finally {
    if (originalKey) {
      process.env.GEMINI_API_KEY = originalKey;
    }
    if (originalProvider) {
      process.env.AI_PROVIDER = originalProvider;
    }
  }
});
