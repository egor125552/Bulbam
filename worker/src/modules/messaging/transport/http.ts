import { json, methodNotAllowed, readJsonObject } from "../../../core/http";
import type { MessagingService } from "../application/messaging-service";
import type { MessagingActor } from "../domain/models";

export type AuthenticateMessagingRequest = (request: Request) => Promise<MessagingActor>;

export async function handleMessagingHttp(
  request: Request,
  url: URL,
  service: MessagingService,
  authenticate: AuthenticateMessagingRequest
): Promise<Response | null> {
  if (url.pathname === "/api/v1/favorites") {
    if (request.method !== "GET") return methodNotAllowed(["GET"]);
    const actor = await authenticate(request);
    const favorites = await service.listFavorites(actor);
    return json({ ok: true, favorites });
  }

  if (url.pathname === "/api/v1/chats") {
    if (request.method !== "GET") return methodNotAllowed(["GET"]);
    const actor = await authenticate(request);
    const chats = await service.listChats(actor);
    return json({ ok: true, chats });
  }

  if (url.pathname === "/api/v1/chats/direct") {
    if (request.method !== "POST") return methodNotAllowed(["POST"]);
    const actor = await authenticate(request);
    const body = await readJsonObject(request);
    const chat = await service.openDirectChat(actor, body.userId);
    return json({ ok: true, chat });
  }

  if (url.pathname === "/api/v1/chats/groups") {
    if (request.method !== "POST") return methodNotAllowed(["POST"]);
    const actor = await authenticate(request);
    const chat = await service.createGroup(actor, await readJsonObject(request));
    return json({ ok: true, chat }, { status: 201 });
  }

  const groupMembersMatch = url.pathname.match(/^\/api\/v1\/chats\/([0-9a-f-]{36})\/members$/i);
  if (groupMembersMatch) {
    const actor = await authenticate(request);
    if (request.method === "GET") return json({ ok: true, ...await service.groupMembers(actor, groupMembersMatch[1]) });
    if (request.method === "POST") return json({ ok: true, ...await service.addGroupMembers(actor, groupMembersMatch[1], await readJsonObject(request)) });
    return methodNotAllowed(["GET", "POST"]);
  }

  const groupMemberMatch = url.pathname.match(/^\/api\/v1\/chats\/([0-9a-f-]{36})\/members\/([0-9a-f-]{36})$/i);
  if (groupMemberMatch) {
    if (request.method !== "DELETE") return methodNotAllowed(["DELETE"]);
    const actor = await authenticate(request);
    const result = await service.removeGroupMember(actor, groupMemberMatch[1], groupMemberMatch[2]);
    return json({ ok: true, ...result });
  }

  const deliveredMatch = url.pathname.match(/^\/api\/v1\/chats\/([0-9a-f-]{36})\/receipts\/delivered$/i);
  if (deliveredMatch) {
    if (request.method !== "POST") return methodNotAllowed(["POST"]);
    const actor = await authenticate(request);
    const result = await service.markDelivered(actor, deliveredMatch[1], await readJsonObject(request));
    return json({ ok: true, ...result });
  }

  const readMatch = url.pathname.match(/^\/api\/v1\/chats\/([0-9a-f-]{36})\/receipts\/read$/i);
  if (readMatch) {
    if (request.method !== "POST") return methodNotAllowed(["POST"]);
    const actor = await authenticate(request);
    const result = await service.markRead(actor, readMatch[1], await readJsonObject(request));
    return json({ ok: true, ...result });
  }

  const forwardMatch = url.pathname.match(/^\/api\/v1\/chats\/([0-9a-f-]{36})\/messages\/forward$/i);
  if (forwardMatch) {
    if (request.method !== "POST") return methodNotAllowed(["POST"]);
    const actor = await authenticate(request);
    const result = await service.forwardMessage(actor, forwardMatch[1], await readJsonObject(request));
    return json(
      { ok: true, ...result },
      { status: result.duplicate ? 200 : 201 }
    );
  }

  const reactionMatch = url.pathname.match(/^\/api\/v1\/chats\/([0-9a-f-]{36})\/messages\/([0-9a-f-]{36})\/reactions$/i);
  if (reactionMatch) {
    if (request.method !== "POST") return methodNotAllowed(["POST"]);
    const actor = await authenticate(request);
    const result = await service.toggleReaction(actor, reactionMatch[1], reactionMatch[2], await readJsonObject(request));
    return json({ ok: true, ...result });
  }

  const favoriteMatch = url.pathname.match(/^\/api\/v1\/chats\/([0-9a-f-]{36})\/messages\/([0-9a-f-]{36})\/favorite$/i);
  if (favoriteMatch) {
    const actor = await authenticate(request);
    if (request.method === "POST") {
      const result = await service.addFavorite(actor, favoriteMatch[1], favoriteMatch[2]);
      return json({ ok: true, ...result });
    }
    if (request.method === "DELETE") {
      const result = await service.removeFavorite(actor, favoriteMatch[1], favoriteMatch[2]);
      return json({ ok: true, ...result });
    }
    return methodNotAllowed(["POST", "DELETE"]);
  }

  const messageItemMatch = url.pathname.match(/^\/api\/v1\/chats\/([0-9a-f-]{36})\/messages\/([0-9a-f-]{36})$/i);
  if (messageItemMatch) {
    const actor = await authenticate(request);
    if (request.method === "PATCH") {
      const result = await service.editMessage(
        actor,
        messageItemMatch[1],
        messageItemMatch[2],
        await readJsonObject(request)
      );
      return json({ ok: true, ...result });
    }
    if (request.method === "DELETE") {
      const queryScope = url.searchParams.get("scope");
      let scope: unknown = queryScope;
      if (!scope) {
        try {
          const body = await readJsonObject(request);
          scope = body.scope;
        } catch {
          scope = null;
        }
      }
      const result = await service.deleteMessage(actor, messageItemMatch[1], messageItemMatch[2], scope);
      return json({ ok: true, ...result });
    }
    return methodNotAllowed(["PATCH", "DELETE"]);
  }

  const messagesMatch = url.pathname.match(/^\/api\/v1\/chats\/([0-9a-f-]{36})\/messages$/i);
  if (messagesMatch) {
    const actor = await authenticate(request);
    if (request.method === "GET") {
      const limitParam = url.searchParams.get("limit");
      const beforeCreatedAtParam = url.searchParams.get("beforeCreatedAt");
      const beforeMessageIdParam = url.searchParams.get("beforeMessageId");
      const page = await service.listMessagesPage(actor, messagesMatch[1], {
        limit: limitParam ? Number(limitParam) : null,
        beforeCreatedAt: beforeCreatedAtParam ? Number(beforeCreatedAtParam) : null,
        beforeMessageId: beforeMessageIdParam
      });
      return json({ ok: true, messages: page.messages, hasMore: page.hasMore });
    }
    if (request.method === "POST") {
      const result = await service.sendMessage(actor, messagesMatch[1], await readJsonObject(request));
      return json(
        { ok: true, ...result },
        { status: result.duplicate ? 200 : 201 }
      );
    }
    return methodNotAllowed(["GET", "POST"]);
  }

  return null;
}
