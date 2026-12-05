import type { ChatMessage } from "./chatProvider.ts";

/**
 * Anti-spam, rate limiting, and input validation guard for /api/chat.
 * Protects upstream AI provider quotas (Groq / Gemini / OpenAI) from
 * rapid-fire spam, gibberish/single-letter floods, duplicate replays,
 * token-stuffing payloads, and automated bot submissions.
 */

export const CHAT_LIMITS = {
  MAX_BODY_BYTES: 20_000,
  MIN_MESSAGE_LENGTH: 2,
  MAX_MESSAGE_LENGTH: 1_000,
  MAX_HISTORY_MESSAGES: 20,
  MAX_TOTAL_CHARS: 8_000,
  COOLDOWN_MS: 3_000, // Minimum 3s between requests per IP
  WINDOW_SHORT_MS: 60_000, // 1 minute
  MAX_REQUESTS_SHORT: 8, // Max 8 messages / minute / IP
  WINDOW_LONG_MS: 60 * 60_000, // 1 hour
  MAX_REQUESTS_LONG: 40, // Max 40 messages / hour / IP
  GLOBAL_WINDOW_MS: 60_000, // 1 minute global
  GLOBAL_MAX_REQUESTS: 120, // Max 120 requests / minute across all IPs
  DUPLICATE_WINDOW_MS: 60_000, // 1 minute duplicate check window
  MAX_DUPLICATES: 2, // Block on 3rd identical message in window (or back-to-back repeat)
  STRIKE_WINDOW_MS: 5 * 60_000, // 5 minutes
  MAX_STRIKES_BEFORE_BAN: 5, // 5 violations -> temporary ban
  BAN_DURATION_MS: 10 * 60_000, // 10 minute temporary ban
  MAX_TRACKED_CLIENTS: 5_000, // Cap in-memory map size
} as const;

export interface GuardSuccess {
  ok: true;
  messages: ChatMessage[];
}

export interface GuardFailure {
  ok: false;
  status: 400 | 413 | 429;
  error: string;
  retryAfterSeconds?: number;
}

export type GuardResult = GuardSuccess | GuardFailure;

interface ClientRecord {
  lastRequestAt: number;
  shortWindowTimestamps: number[];
  longWindowTimestamps: number[];
  recentMessages: Array<{ normalized: string; at: number }>;
  strikes: number[];
  bannedUntil: number;
}

const clientStore = new Map<string, ClientRecord>();
let globalTimestamps: number[] = [];

/**
 * Reset all in-memory rate-limit state. Intended for unit tests.
 */
export function resetChatGuardState(): void {
  clientStore.clear();
  globalTimestamps = [];
}

/**
 * Extract best-effort client identifier from request headers.
 */
export function getClientIdentifier(req: Request): string {
  const cfIp = req.headers.get("cf-connecting-ip")?.trim();
  if (cfIp) return cfIp;

  const forwardedFor = req.headers.get("x-forwarded-for");
  if (forwardedFor) {
    const firstIp = forwardedFor.split(",")[0]?.trim();
    if (firstIp) return firstIp;
  }

  const realIp = req.headers.get("x-real-ip")?.trim();
  if (realIp) return realIp;

  return "unknown";
}

function getOrCreateClient(clientId: string, now: number): ClientRecord {
  let record = clientStore.get(clientId);
  if (!record) {
    // Evict stale entries if map grows too large
    if (clientStore.size >= CHAT_LIMITS.MAX_TRACKED_CLIENTS) {
      pruneStaleClients(now);
      if (clientStore.size >= CHAT_LIMITS.MAX_TRACKED_CLIENTS) {
        const oldestKey = clientStore.keys().next().value;
        if (oldestKey !== undefined) {
          clientStore.delete(oldestKey);
        }
      }
    }
    record = {
      lastRequestAt: 0,
      shortWindowTimestamps: [],
      longWindowTimestamps: [],
      recentMessages: [],
      strikes: [],
      bannedUntil: 0,
    };
    clientStore.set(clientId, record);
  }
  return record;
}

function pruneStaleClients(now: number): void {
  for (const [key, rec] of clientStore.entries()) {
    const isExpired =
      rec.bannedUntil <= now &&
      now - rec.lastRequestAt > CHAT_LIMITS.WINDOW_LONG_MS;
    if (isExpired) {
      clientStore.delete(key);
    }
  }
}

function recordStrike(record: ClientRecord, now: number): number | null {
  record.strikes = record.strikes.filter(
    (ts) => now - ts < CHAT_LIMITS.STRIKE_WINDOW_MS
  );
  record.strikes.push(now);

  if (record.strikes.length >= CHAT_LIMITS.MAX_STRIKES_BEFORE_BAN) {
    record.bannedUntil = now + CHAT_LIMITS.BAN_DURATION_MS;
    record.strikes = [];
    return Math.ceil(CHAT_LIMITS.BAN_DURATION_MS / 1000);
  }
  return null;
}

/**
 * Normalize message text for duplicate comparison.
 */
export function normalizeMessage(text: string): string {
  return text.toLowerCase().replace(/\s+/g, " ").trim();
}

/**
 * Detect low-effort spam / gibberish messages:
 * - Shorter than MIN_MESSAGE_LENGTH (e.g., single letter "a", "x")
 * - Contains no letters or digits (e.g., "???", "...")
 * - Excessive character repetition (e.g., "aaaaaaaa", "hahahaha" -> wait, "hahahaha" has alternating chars,
 *   so we specifically check 6+ identical consecutive chars or >75% single-char dominance for length >= 5)
 */
export function detectSpamContent(text: string): string | null {
  const trimmed = text.trim();

  if (trimmed.length < CHAT_LIMITS.MIN_MESSAGE_LENGTH) {
    return `Message is too short. Please enter at least ${CHAT_LIMITS.MIN_MESSAGE_LENGTH} characters.`;
  }

  if (trimmed.length > CHAT_LIMITS.MAX_MESSAGE_LENGTH) {
    return `Message is too long. Maximum allowed length is ${CHAT_LIMITS.MAX_MESSAGE_LENGTH} characters.`;
  }

  // Must contain at least one letter or number (Unicode-aware)
  if (!/[\p{L}\p{N}]/u.test(trimmed)) {
    return "Please enter a valid question or message.";
  }

  // Reject 6 or more identical consecutive characters (e.g. "aaaaaa", "111111", "!!!!!!")
  if (/(.)\1{5,}/u.test(trimmed)) {
    return "Message appears to contain repeated spam characters. Please write a clear export inquiry.";
  }

  // For messages of 5+ non-space chars, reject if a single character makes up >75% of the message
  const compact = trimmed.replace(/\s+/g, "").toLowerCase();
  if (compact.length >= 5) {
    const counts = new Map<string, number>();
    let maxCount = 0;
    for (const ch of compact) {
      const next = (counts.get(ch) ?? 0) + 1;
      counts.set(ch, next);
      if (next > maxCount) maxCount = next;
    }
    if (maxCount / compact.length > 0.75) {
      return "Message appears to be repetitive spam. Please ask a genuine question about our products or export services.";
    }
  }

  return null;
}

/**
 * Check per-IP and global rate limits, cooldowns, and temporary bans.
 */
export function checkRateLimit(
  clientId: string,
  now: number = Date.now()
): GuardFailure | null {
  const record = getOrCreateClient(clientId, now);

  // 1. Check active temporary ban
  if (record.bannedUntil > now) {
    const retryAfterSeconds = Math.max(
      1,
      Math.ceil((record.bannedUntil - now) / 1000)
    );
    return {
      ok: false,
      status: 429,
      error: `Too many rapid or spam requests detected. Please wait ${retryAfterSeconds} seconds before trying again, or contact us directly on WhatsApp.`,
      retryAfterSeconds,
    };
  }

  // 2. Check global circuit breaker
  globalTimestamps = globalTimestamps.filter(
    (ts) => now - ts < CHAT_LIMITS.GLOBAL_WINDOW_MS
  );
  if (globalTimestamps.length >= CHAT_LIMITS.GLOBAL_MAX_REQUESTS) {
    const oldest = globalTimestamps[0];
    const retryAfterSeconds = Math.max(
      1,
      Math.ceil((CHAT_LIMITS.GLOBAL_WINDOW_MS - (now - oldest)) / 1000)
    );
    return {
      ok: false,
      status: 429,
      error:
        "Our AI Export Desk is currently experiencing high traffic. Please try again shortly or reach us on WhatsApp.",
      retryAfterSeconds,
    };
  }

  // 3. Check per-IP minimum cooldown
  if (record.lastRequestAt > 0) {
    const elapsed = now - record.lastRequestAt;
    if (elapsed < CHAT_LIMITS.COOLDOWN_MS) {
      const retryAfterSeconds = Math.max(
        1,
        Math.ceil((CHAT_LIMITS.COOLDOWN_MS - elapsed) / 1000)
      );
      const banSeconds = recordStrike(record, now);
      if (banSeconds) {
        return {
          ok: false,
          status: 429,
          error: `Repeated rapid-fire requests detected. Chat is temporarily paused for ${Math.ceil(banSeconds / 60)} minutes. You can still reach us on WhatsApp.`,
          retryAfterSeconds: banSeconds,
        };
      }
      return {
        ok: false,
        status: 429,
        error: `Please wait ${retryAfterSeconds} seconds before sending another message.`,
        retryAfterSeconds,
      };
    }
  }

  // 4. Check short-term sliding window (per minute)
  record.shortWindowTimestamps = record.shortWindowTimestamps.filter(
    (ts) => now - ts < CHAT_LIMITS.WINDOW_SHORT_MS
  );
  if (record.shortWindowTimestamps.length >= CHAT_LIMITS.MAX_REQUESTS_SHORT) {
    const oldest = record.shortWindowTimestamps[0];
    const retryAfterSeconds = Math.max(
      1,
      Math.ceil((CHAT_LIMITS.WINDOW_SHORT_MS - (now - oldest)) / 1000)
    );
    const banSeconds = recordStrike(record, now);
    if (banSeconds) {
      return {
        ok: false,
        status: 429,
        error: `Too many requests in a short period. Chat is temporarily paused for ${Math.ceil(banSeconds / 60)} minutes.`,
        retryAfterSeconds: banSeconds,
      };
    }
    return {
      ok: false,
      status: 429,
      error: `Rate limit reached. Please wait ${retryAfterSeconds} seconds before sending more messages.`,
      retryAfterSeconds,
    };
  }

  // 5. Check long-term sliding window (per hour)
  record.longWindowTimestamps = record.longWindowTimestamps.filter(
    (ts) => now - ts < CHAT_LIMITS.WINDOW_LONG_MS
  );
  if (record.longWindowTimestamps.length >= CHAT_LIMITS.MAX_REQUESTS_LONG) {
    const oldest = record.longWindowTimestamps[0];
    const retryAfterSeconds = Math.max(
      1,
      Math.ceil((CHAT_LIMITS.WINDOW_LONG_MS - (now - oldest)) / 1000)
    );
    return {
      ok: false,
      status: 429,
      error:
        "Hourly chat limit reached. Please try again later or contact our export team directly on WhatsApp.",
      retryAfterSeconds,
    };
  }

  return null;
}

/**
 * Validate and guard an incoming chat request payload + rate limits.
 * Records the request timestamp only after validation passes (except spam strikes).
 */
export function validateAndGuardChatRequest(
  clientId: string,
  body: unknown,
  now: number = Date.now()
): GuardResult {
  // 1. Rate-limit & ban check first (cheapest check before processing)
  const rateLimitFailure = checkRateLimit(clientId, now);
  if (rateLimitFailure) {
    return rateLimitFailure;
  }

  if (!body || typeof body !== "object") {
    return {
      ok: false,
      status: 400,
      error: "Invalid request payload. Expected JSON object with 'messages'.",
    };
  }

  const { messages, honeypot } = body as {
    messages?: unknown;
    honeypot?: unknown;
  };

  // 2. Honeypot check (silent bot trap)
  if (typeof honeypot === "string" && honeypot.trim().length > 0) {
    const record = getOrCreateClient(clientId, now);
    recordStrike(record, now);
    return {
      ok: false,
      status: 400,
      error: "Invalid request.",
    };
  }

  // 3. Messages array structure
  if (!Array.isArray(messages) || messages.length === 0) {
    return {
      ok: false,
      status: 400,
      error: "Invalid messages array provided. Must be a non-empty array.",
    };
  }

  if (messages.length > CHAT_LIMITS.MAX_HISTORY_MESSAGES) {
    return {
      ok: false,
      status: 400,
      error: `Conversation history exceeds the maximum of ${CHAT_LIMITS.MAX_HISTORY_MESSAGES} messages. Please reset the chat to continue.`,
    };
  }

  const validMessages: ChatMessage[] = [];
  let totalChars = 0;

  for (const msg of messages) {
    if (
      !msg ||
      typeof msg !== "object" ||
      (msg.role !== "user" && msg.role !== "assistant") ||
      typeof msg.content !== "string"
    ) {
      return {
        ok: false,
        status: 400,
        error:
          "Invalid message item. Each message must have role ('user' | 'assistant') and string content.",
      };
    }

    const trimmed = msg.content.trim();
    if (!trimmed) {
      return {
        ok: false,
        status: 400,
        error: "Message content cannot be empty.",
      };
    }

    if (trimmed.length > CHAT_LIMITS.MAX_MESSAGE_LENGTH) {
      return {
        ok: false,
        status: 400,
        error: `Message is too long. Maximum allowed length is ${CHAT_LIMITS.MAX_MESSAGE_LENGTH} characters.`,
      };
    }

    totalChars += trimmed.length;
    if (totalChars > CHAT_LIMITS.MAX_TOTAL_CHARS) {
      return {
        ok: false,
        status: 400,
        error:
          "Conversation payload is too large. Please reset the chat to start a fresh conversation.",
      };
    }

    validMessages.push({
      role: msg.role,
      content: trimmed,
    });
  }

  // 4. Last message must be from the user
  const latestMessage = validMessages[validMessages.length - 1];
  if (latestMessage.role !== "user") {
    return {
      ok: false,
      status: 400,
      error: "The latest message must be from the user.",
    };
  }

  // 5. Spam / gibberish content check on the latest user message
  const spamError = detectSpamContent(latestMessage.content);
  if (spamError) {
    const record = getOrCreateClient(clientId, now);
    const banSeconds = recordStrike(record, now);
    if (banSeconds) {
      return {
        ok: false,
        status: 429,
        error: `Repeated invalid or spam messages detected. Chat is temporarily paused for ${Math.ceil(banSeconds / 60)} minutes.`,
        retryAfterSeconds: banSeconds,
      };
    }
    return {
      ok: false,
      status: 400,
      error: spamError,
    };
  }

  // 6. Duplicate message flood detection
  const record = getOrCreateClient(clientId, now);
  record.recentMessages = record.recentMessages.filter(
    (entry) => now - entry.at < CHAT_LIMITS.DUPLICATE_WINDOW_MS
  );

  const normalized = normalizeMessage(latestMessage.content);
  const duplicateCount = record.recentMessages.filter(
    (entry) => entry.normalized === normalized
  ).length;

  if (duplicateCount >= CHAT_LIMITS.MAX_DUPLICATES) {
    const banSeconds = recordStrike(record, now);
    if (banSeconds) {
      return {
        ok: false,
        status: 429,
        error: `Repeated duplicate messages detected. Chat is temporarily paused for ${Math.ceil(banSeconds / 60)} minutes.`,
        retryAfterSeconds: banSeconds,
      };
    }
    return {
      ok: false,
      status: 429,
      error:
        "You already sent this message recently. Please ask a different question or wait a moment.",
      retryAfterSeconds: 10,
    };
  }

  // All checks passed — record request
  record.lastRequestAt = now;
  record.shortWindowTimestamps.push(now);
  record.longWindowTimestamps.push(now);
  record.recentMessages.push({ normalized, at: now });
  globalTimestamps.push(now);

  return {
    ok: true,
    messages: validMessages,
  };
}
