import { SYSTEM_INSTRUCTION } from "../../../lib/companyKnowledge.ts";
import { getChatProvider } from "../../../lib/chatProvider.ts";
import {
  CHAT_LIMITS,
  getClientIdentifier,
  validateAndGuardChatRequest,
} from "../../../lib/chatGuard.ts";

export async function POST(req: Request) {
  try {
    // Reject oversized payloads before reading/parsing JSON
    const contentLengthHeader = req.headers.get("content-length");
    if (contentLengthHeader) {
      const contentLength = Number(contentLengthHeader);
      if (!Number.isNaN(contentLength) && contentLength > CHAT_LIMITS.MAX_BODY_BYTES) {
        return Response.json(
          { error: "Request payload is too large." },
          { status: 413 }
        );
      }
    }

    let rawText: string;
    try {
      rawText = await req.text();
    } catch {
      return Response.json(
        { error: "Unable to read request body." },
        { status: 400 }
      );
    }

    if (new TextEncoder().encode(rawText).byteLength > CHAT_LIMITS.MAX_BODY_BYTES) {
      return Response.json(
        { error: "Request payload is too large." },
        { status: 413 }
      );
    }

    let body: unknown;
    try {
      body = JSON.parse(rawText);
    } catch {
      return Response.json(
        { error: "Invalid JSON in request body." },
        { status: 400 }
      );
    }

    const clientId = getClientIdentifier(req);
    const guard = validateAndGuardChatRequest(clientId, body);

    if (!guard.ok) {
      const headers = new Headers();
      if (guard.retryAfterSeconds !== undefined) {
        headers.set("Retry-After", String(guard.retryAfterSeconds));
      }
      return Response.json(
        {
          error: guard.error,
          ...(guard.retryAfterSeconds !== undefined
            ? { retryAfter: guard.retryAfterSeconds }
            : {}),
        },
        { status: guard.status, headers }
      );
    }

    const provider = getChatProvider();
    const reply = await provider.sendMessage(guard.messages, SYSTEM_INSTRUCTION);

    return Response.json({ reply }, { status: 200 });
  } catch (error: unknown) {
    const message =
      error instanceof Error ? error.message : "Internal server error occurred.";
    return Response.json({ error: message }, { status: 500 });
  }
}
