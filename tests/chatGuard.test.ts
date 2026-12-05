import test from "node:test";
import assert from "node:assert";
import {
  CHAT_LIMITS,
  detectSpamContent,
  resetChatGuardState,
  validateAndGuardChatRequest,
} from "../lib/chatGuard.ts";

test("detectSpamContent rejects single-letter and ultra-short messages", () => {
  assert.ok(detectSpamContent("a"));
  assert.ok(detectSpamContent("  x  "));
  assert.strictEqual(detectSpamContent("hi"), null);
  assert.strictEqual(detectSpamContent("MOQ?"), null);
});

test("detectSpamContent rejects punctuation-only and repeated-character spam", () => {
  assert.ok(detectSpamContent("???"));
  assert.ok(detectSpamContent("......"));
  assert.ok(detectSpamContent("aaaaaaaa"));
  assert.ok(detectSpamContent("a a a a a a b"));
  assert.strictEqual(
    detectSpamContent("What is your MOQ for 40ft reefer container?"),
    null
  );
});

test("validateAndGuardChatRequest enforces per-IP cooldown", () => {
  resetChatGuardState();
  const baseTime = 1_700_000_000_000;

  const first = validateAndGuardChatRequest(
    "1.2.3.4",
    { messages: [{ role: "user", content: "What is your MOQ?" }] },
    baseTime
  );
  assert.strictEqual(first.ok, true);

  // Immediately send another request 500ms later
  const second = validateAndGuardChatRequest(
    "1.2.3.4",
    { messages: [{ role: "user", content: "What is your pricing?" }] },
    baseTime + 500
  );
  assert.strictEqual(second.ok, false);
  if (!second.ok) {
    assert.strictEqual(second.status, 429);
    assert.ok(second.retryAfterSeconds && second.retryAfterSeconds >= 1);
  }

  // After cooldown passes, it succeeds
  const third = validateAndGuardChatRequest(
    "1.2.3.4",
    { messages: [{ role: "user", content: "What is your pricing?" }] },
    baseTime + CHAT_LIMITS.COOLDOWN_MS + 100
  );
  assert.strictEqual(third.ok, true);
});

test("validateAndGuardChatRequest enforces short-window rate limit", () => {
  resetChatGuardState();
  let now = 1_700_000_000_000;

  for (let i = 0; i < CHAT_LIMITS.MAX_REQUESTS_SHORT; i++) {
    const res = validateAndGuardChatRequest(
      "5.6.7.8",
      { messages: [{ role: "user", content: `Export question number ${i}` }] },
      now
    );
    assert.strictEqual(res.ok, true);
    now += CHAT_LIMITS.COOLDOWN_MS + 100;
  }

  const blocked = validateAndGuardChatRequest(
    "5.6.7.8",
    { messages: [{ role: "user", content: "One more question" }] },
    now
  );
  assert.strictEqual(blocked.ok, false);
  if (!blocked.ok) {
    assert.strictEqual(blocked.status, 429);
  }
});

test("validateAndGuardChatRequest blocks duplicate message floods", () => {
  resetChatGuardState();
  let now = 1_700_000_000_000;

  for (let i = 0; i < CHAT_LIMITS.MAX_DUPLICATES; i++) {
    const res = validateAndGuardChatRequest(
      "9.9.9.9",
      { messages: [{ role: "user", content: "Same question?" }] },
      now
    );
    assert.strictEqual(res.ok, true);
    now += CHAT_LIMITS.COOLDOWN_MS + 500;
  }

  const dup = validateAndGuardChatRequest(
    "9.9.9.9",
    { messages: [{ role: "user", content: "  same   question? " }] },
    now
  );
  assert.strictEqual(dup.ok, false);
  if (!dup.ok) {
    assert.strictEqual(dup.status, 429);
  }
});

test("validateAndGuardChatRequest temporarily bans repeat offenders after max strikes", () => {
  resetChatGuardState();
  let now = 1_700_000_000_000;

  // Send repeated single-letter spam until ban triggers
  let lastResult = validateAndGuardChatRequest(
    "10.0.0.1",
    { messages: [{ role: "user", content: "a" }] },
    now
  );
  for (let i = 1; i < CHAT_LIMITS.MAX_STRIKES_BEFORE_BAN; i++) {
    now += 1000;
    lastResult = validateAndGuardChatRequest(
      "10.0.0.1",
      { messages: [{ role: "user", content: "b" }] },
      now
    );
  }

  assert.strictEqual(lastResult.ok, false);
  if (!lastResult.ok) {
    assert.strictEqual(lastResult.status, 429);
    assert.ok(
      lastResult.retryAfterSeconds &&
        lastResult.retryAfterSeconds >= CHAT_LIMITS.BAN_DURATION_MS / 1000
    );
  }

  // Even a valid message is blocked while banned
  const whileBanned = validateAndGuardChatRequest(
    "10.0.0.1",
    { messages: [{ role: "user", content: "Now I have a real question" }] },
    now + 5000
  );
  assert.strictEqual(whileBanned.ok, false);
  if (!whileBanned.ok) {
    assert.strictEqual(whileBanned.status, 429);
  }
});

test("validateAndGuardChatRequest rejects honeypot submissions and oversized history", () => {
  resetChatGuardState();
  const now = 1_700_000_000_000;

  const bot = validateAndGuardChatRequest(
    "11.11.11.11",
    {
      messages: [{ role: "user", content: "Hello export desk" }],
      honeypot: "http://spam.example",
    },
    now
  );
  assert.strictEqual(bot.ok, false);
  if (!bot.ok) {
    assert.strictEqual(bot.status, 400);
  }

  const tooManyMessages = Array.from(
    { length: CHAT_LIMITS.MAX_HISTORY_MESSAGES + 1 },
    (_, i) => ({
      role: i % 2 === 0 ? "user" : "assistant",
      content: `Message ${i}`,
    })
  );
  const historyRes = validateAndGuardChatRequest(
    "12.12.12.12",
    { messages: tooManyMessages },
    now
  );
  assert.strictEqual(historyRes.ok, false);
  if (!historyRes.ok) {
    assert.strictEqual(historyRes.status, 400);
  }
});
