import type { D1Database } from "../../../platform/cloudflare";
import type {
  DeliveryReceiptUpdate,
  DirectConversation,
  Conversation,
  FavoriteMessageEntry,
  GroupConversation,
  GroupMember,
  MessageReactionSummary,
  StoredMessage,
  VoiceListenUpdate
} from "../domain/models";
import type { InsertMessageResult, MessagingRepository } from "../ports/messaging-repository";
import { ensureMessagingSchema, resetMessagingSchemaCache } from "./schema";

type Row = Record<string, unknown>;

// Cloudflare D1 caps bound SQL parameters at 100 per statement.
// Keep IN(...) clauses bounded at 80 IDs so surrounding bindings always fit.
const MAX_IN_CLAUSE_IDS = 80;

function chunkArray<T>(items: T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let index = 0; index < items.length; index += size) {
    chunks.push(items.slice(index, index + size));
  }
  return chunks;
}

const MESSAGE_COLUMNS = `
  m.message_id,
  m.conversation_id,
  m.sender_user_id,
  m.client_message_id,
  m.message_type,
  m.body,
  m.created_at,
  (
    SELECT r.delivered_at
    FROM message_receipts r
    WHERE r.message_id = m.message_id
    ORDER BY r.delivered_at DESC
    LIMIT 1
  ) AS delivered_at,
  (
    SELECT r.read_at
    FROM message_receipts r
    WHERE r.message_id = m.message_id
    ORDER BY r.read_at DESC
    LIMIT 1
  ) AS read_at,
  v.object_key,
  v.duration_ms,
  v.mime_type,
  v.bitrate_bps,
  v.size_bytes,
  vl.listener_user_id,
  vl.listened_ms,
  vl.resume_ms,
  vl.heard_ranges,
  vl.completed_at,
  vl.updated_at AS voice_updated_at,
  COALESCE(vps.share_progress, 1) AS share_progress,
  f.object_key AS file_object_key,
  f.file_name AS file_name,
  f.mime_type AS file_mime_type,
  f.media_kind AS file_media_kind,
  f.size_bytes AS file_size_bytes,
  m.reply_to_message_id,
  m.forwarded_from_user_id,
  m.forwarded_from_display_name,
  m.edited_at
`;

const MESSAGE_JOINS = `
  LEFT JOIN voice_message_attachments v ON v.message_id = m.message_id
  LEFT JOIN voice_listen_receipts vl ON vl.message_id = m.message_id AND (
    vl.listener_user_id = ? OR (m.sender_user_id = ? AND EXISTS (
      SELECT 1 FROM conversations direct_chat WHERE direct_chat.conversation_id=m.conversation_id AND direct_chat.kind='direct'
    ))
  )
  LEFT JOIN voice_privacy_settings vps ON vps.user_id = vl.listener_user_id
  LEFT JOIN file_message_attachments f ON f.message_id = m.message_id
`;

export class D1MessagingRepository implements MessagingRepository {
  constructor(private readonly db: D1Database) {}

  initialize(): Promise<void> {
    return ensureMessagingSchema(this.db);
  }

  private async runWithSchemaRepair<T>(operation: () => Promise<T>): Promise<T> {
    await this.initialize();
    try {
      return await operation();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error ?? "");
      if (!/no such (?:table|column)/i.test(message)) throw error;
      resetMessagingSchemaCache();
      await this.initialize();
      return operation();
    }
  }

  async getOrCreateDirectConversation(userId: string, peerUserId: string, now: number): Promise<DirectConversation> {
    await this.initialize();
    const [participantAId, participantBId] = [userId, peerUserId].sort();
    const directKey = `${participantAId}:${participantBId}`;

    await this.db
      .prepare(`
        INSERT OR IGNORE INTO conversations (
          conversation_id, participant_a_id, participant_b_id, direct_key, created_at, last_message_at
        ) VALUES (?, ?, ?, ?, ?, NULL)
      `)
      .bind(crypto.randomUUID(), participantAId, participantBId, directKey, now)
      .run();

    const row = await this.db
      .prepare(`
        SELECT conversation_id, participant_a_id, participant_b_id, created_at, last_message_at
        FROM conversations
        WHERE direct_key = ? AND kind = 'direct'
        LIMIT 1
      `)
      .bind(directKey)
      .first<Row>();

    if (!row) throw new Error("Direct conversation was not created");
    return mapConversation(row);
  }

  async findConversationForUser(conversationId: string, userId: string): Promise<DirectConversation | null> {
    await this.initialize();
    const row = await this.db
      .prepare(`
        SELECT conversation_id, participant_a_id, participant_b_id, created_at, last_message_at
        FROM conversations
        WHERE conversation_id = ?
          AND kind = 'direct' AND (participant_a_id = ? OR participant_b_id = ?)
        LIMIT 1
      `)
      .bind(conversationId, userId, userId)
      .first<Row>();
    return row ? mapConversation(row) : null;
  }

  async listConversationsForUser(userId: string, limit: number): Promise<DirectConversation[]> {
    await this.initialize();
    const result = await this.db
      .prepare(`
        SELECT conversation_id, participant_a_id, participant_b_id, created_at, last_message_at
        FROM conversations
        WHERE kind = 'direct' AND (participant_a_id = ? OR participant_b_id = ?)
        ORDER BY COALESCE(last_message_at, created_at) DESC, conversation_id DESC
        LIMIT ?
      `)
      .bind(userId, userId, limit)
      .all<Row>();
    return (result.results ?? []).map(mapConversation);
  }

  async createGroup(title: string, avatarIcon: string, ownerUserId: string, members: string[], historyMode: "all" | "since_join", now: number): Promise<GroupConversation> {
    await this.initialize();
    const conversationId = crypto.randomUUID();
    // Compatibility fields are kept only for pre-v4 direct rows. Membership is
    // exclusively controlled by group_members, never participant_a/b.
    await this.db.batch([
      this.db.prepare(`INSERT INTO conversations
        (conversation_id,participant_a_id,participant_b_id,direct_key,created_at,last_message_at,kind,title,owner_user_id,history_mode,avatar_icon)
        VALUES (?,?,?,?,?,NULL,'group',?,?,?,?)`)
        .bind(conversationId,ownerUserId,ownerUserId,`group:${conversationId}`,now,title,ownerUserId,historyMode,avatarIcon),
      ...[ownerUserId,...members].map(userId=>this.db.prepare(`INSERT INTO group_members(conversation_id,user_id,joined_at)
        SELECT ?,?,? WHERE EXISTS(SELECT 1 FROM conversations WHERE conversation_id=? AND kind='group')`)
        .bind(conversationId,userId,now,conversationId))
    ]);
    return {kind:'group',conversationId,title,avatarIcon,ownerUserId,historyMode,createdAt:now,lastMessageAt:null};
  }

  async addGroupMembers(conversationId: string, userIds: string[], now: number): Promise<void> {
    await this.initialize();
    if (!userIds.length) return;
    const conversation=await this.db.prepare("SELECT last_message_at FROM conversations WHERE conversation_id=? AND kind='group'")
      .bind(conversationId).first<Row>();
    const joinedAt=Math.max(now,Number(conversation?.last_message_at??0)+1);
    await this.db.batch(userIds.map(userId=>this.db.prepare(`INSERT OR IGNORE INTO group_members(conversation_id,user_id,joined_at)
      SELECT ?,?,? WHERE EXISTS(SELECT 1 FROM conversations WHERE conversation_id=? AND kind='group')`)
      .bind(conversationId,userId,joinedAt,conversationId)));
  }

  async removeGroupMember(conversationId:string,userId:string):Promise<void> {
    await this.initialize();
    await this.db.prepare('DELETE FROM group_members WHERE conversation_id=? AND user_id=?')
      .bind(conversationId,userId).run();
  }

  async listGroupMembers(conversationId: string): Promise<GroupMember[]> {
    await this.initialize();
    const result=await this.db.prepare('SELECT user_id,joined_at FROM group_members WHERE conversation_id=? ORDER BY joined_at,user_id')
      .bind(conversationId).all<Row>();
    return (result.results??[]).map(row=>({userId:String(row.user_id),joinedAt:Number(row.joined_at)}));
  }

  async findAnyConversationForUser(conversationId: string, userId: string): Promise<Conversation|null> {
    await this.initialize();
    const result=await this.db.prepare(`SELECT c.* FROM conversations c
      LEFT JOIN group_members gm ON gm.conversation_id=c.conversation_id AND gm.user_id=?
      WHERE c.conversation_id=? AND ((c.kind='direct' AND (c.participant_a_id=? OR c.participant_b_id=?))
        OR (c.kind='group' AND gm.user_id IS NOT NULL)) LIMIT 1`)
      .bind(userId,conversationId,userId,userId).first<Row>();
    return result ? (result.kind==='group'?mapGroup(result):mapConversation(result)) : null;
  }

  async listAllConversationsForUser(userId: string, limit: number): Promise<Conversation[]> {
    await this.initialize();
    const result=await this.db.prepare(`SELECT c.* FROM conversations c
      LEFT JOIN group_members gm ON gm.conversation_id=c.conversation_id AND gm.user_id=?
      WHERE (c.kind='direct' AND (c.participant_a_id=? OR c.participant_b_id=?))
         OR (c.kind='group' AND gm.user_id IS NOT NULL)
      ORDER BY COALESCE(c.last_message_at,c.created_at) DESC,c.conversation_id DESC LIMIT ?`)
      .bind(userId,userId,userId,limit).all<Row>();
    return (result.results??[]).map(row=>row.kind==='group'?mapGroup(row):mapConversation(row));
  }

  async listConversationRecipients(conversation: Conversation): Promise<string[]> {
    if ('title' in conversation) return (await this.listGroupMembers(conversation.conversationId)).map(member=>member.userId);
    return [conversation.participantAId,conversation.participantBId];
  }

  async listMessageReaders(conversationId: string,messageIds: string[]):Promise<Map<string,Array<{userId:string;readAt:number}>>> {
    await this.initialize();
    const output=new Map<string,Array<{userId:string;readAt:number}>>();
    const uniqueIds = [...new Set(messageIds.filter(Boolean))];
    if(!uniqueIds.length)return output;
    for (const chunk of chunkArray(uniqueIds, MAX_IN_CLAUSE_IDS)) {
      const placeholders=chunk.map(()=>'?').join(',');
      const rows=await this.db.prepare(`SELECT message_id,recipient_user_id,read_at FROM message_receipts
        WHERE message_id IN (${placeholders}) AND read_at IS NOT NULL`).bind(...chunk).all<Row>();
      for(const row of rows.results??[]){const key=String(row.message_id);const current=output.get(key)??[];
        current.push({userId:String(row.recipient_user_id),readAt:Number(row.read_at)});output.set(key,current);}
    }
    return output;
  }

  async listMessages(
    conversationId: string,
    limit: number,
    viewerUserId: string,
    before?: { createdAt: number; messageId: string } | null
  ): Promise<StoredMessage[]> {
    return this.runWithSchemaRepair(async () => {
      const hasCursor = Boolean(
        before &&
        Number.isFinite(before.createdAt) &&
        typeof before.messageId === "string" &&
        before.messageId.length > 0
      );
      const cursorClause = hasCursor
        ? "AND (m.created_at < ? OR (m.created_at = ? AND m.message_id < ?))"
        : "";
      const bindings: Array<string | number> = [
        viewerUserId,
        viewerUserId,
        viewerUserId,
        viewerUserId,
        conversationId,
        viewerUserId
      ];
      if (hasCursor && before) {
        bindings.push(before.createdAt, before.createdAt, before.messageId);
      }
      bindings.push(limit);
      const result = await this.db
        .prepare(`
          SELECT ${MESSAGE_COLUMNS}, c.kind AS conversation_kind,
            own_rc.read_at AS own_read_at, own_rc.delivered_at AS own_delivered_at
          FROM messages m
          ${MESSAGE_JOINS}
          LEFT JOIN message_receipts own_rc ON own_rc.message_id=m.message_id AND own_rc.recipient_user_id=?
          JOIN conversations c ON c.conversation_id=m.conversation_id
          LEFT JOIN group_members gm ON gm.conversation_id=c.conversation_id AND gm.user_id=?
          WHERE m.conversation_id = ?
          AND NOT EXISTS (
            SELECT 1 FROM message_hidden_for_user mh
            WHERE mh.message_id = m.message_id AND mh.user_id = ?
          )
          AND (c.kind='direct' OR (gm.user_id IS NOT NULL AND
            (c.history_mode='all' OR m.created_at>=gm.joined_at)))
          ${cursorClause}
          ORDER BY m.created_at DESC, m.message_id DESC
          LIMIT ?
        `)
        .bind(...bindings)
        .all<Row>();
      return (result.results ?? []).map((row) => mapMessage(row, viewerUserId)).reverse();
    });
  }

  async listMessagesByIds(conversationId: string, messageIds: string[], viewerUserId: string): Promise<Map<string, StoredMessage>> {
    return this.runWithSchemaRepair(async () => {
      const output = new Map<string, StoredMessage>();
      const uniqueIds = [...new Set(messageIds.filter(Boolean))];
      if (!uniqueIds.length) return output;
      for (const chunk of chunkArray(uniqueIds, MAX_IN_CLAUSE_IDS)) {
        const placeholders = chunk.map(() => "?").join(", ");
        const result = await this.db
          .prepare(`
            SELECT ${MESSAGE_COLUMNS}, c.kind AS conversation_kind,
              own_rc.read_at AS own_read_at, own_rc.delivered_at AS own_delivered_at
            FROM messages m
            ${MESSAGE_JOINS}
            LEFT JOIN message_receipts own_rc ON own_rc.message_id=m.message_id AND own_rc.recipient_user_id=?
            JOIN conversations c ON c.conversation_id=m.conversation_id
            LEFT JOIN group_members gm ON gm.conversation_id=c.conversation_id AND gm.user_id=?
            WHERE m.conversation_id = ?
              AND m.message_id IN (${placeholders})
              AND NOT EXISTS (
                SELECT 1 FROM message_hidden_for_user mh
                WHERE mh.message_id = m.message_id AND mh.user_id = ?
              )
              AND (c.kind='direct' OR (gm.user_id IS NOT NULL AND
                (c.history_mode='all' OR m.created_at>=gm.joined_at)))
          `)
          .bind(viewerUserId, viewerUserId, viewerUserId, viewerUserId, conversationId, ...chunk, viewerUserId)
          .all<Row>();
        for (const row of result.results ?? []) {
          const message = mapMessage(row, viewerUserId);
          output.set(message.messageId, message);
        }
      }
      return output;
    });
  }

  async insertMessage(input: StoredMessage): Promise<InsertMessageResult> {
    return this.runWithSchemaRepair(async () => {
      const existing = await this.findByClientMessageId(input.senderUserId, input.clientMessageId);
      if (existing) return sameMessage(existing, input) ? { status: "duplicate", message: existing } : { status: "conflict" };

      const statements = [
        this.db
          .prepare(`
            INSERT OR IGNORE INTO messages (
              message_id, conversation_id, sender_user_id, client_message_id, message_type, body, created_at,
              reply_to_message_id, forwarded_from_user_id, forwarded_from_display_name
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `)
          .bind(
            input.messageId,
            input.conversationId,
            input.senderUserId,
            input.clientMessageId,
            input.kind === "voice" ? "voice" : "text",
            input.text,
            input.createdAt,
            input.replyToMessageId ?? null,
            input.forwardedFrom?.fromUserId ?? null,
            input.forwardedFrom?.fromDisplayName ?? null
          )
      ];

    if (input.kind === "voice" && input.voice) {
      statements.push(
        this.db
          .prepare(`
            INSERT OR IGNORE INTO voice_message_attachments (
              message_id, object_key, duration_ms, mime_type, bitrate_bps, size_bytes
            )
            SELECT ?, ?, ?, ?, ?, ?
            WHERE EXISTS (
              SELECT 1 FROM messages WHERE message_id = ? AND message_type = 'voice'
            )
          `)
          .bind(
            input.messageId,
            input.voice.objectKey,
            input.voice.durationMs,
            input.voice.mimeType,
            input.voice.bitrateBps,
            input.voice.sizeBytes,
            input.messageId
          )
      );
    }

    if (input.kind === "file" && input.file) {
      statements.push(
        this.db
          .prepare(`
            INSERT OR IGNORE INTO file_message_attachments (
              message_id, object_key, file_name, mime_type, media_kind, size_bytes
            )
            SELECT ?, ?, ?, ?, ?, ?
            WHERE EXISTS (
              SELECT 1 FROM messages WHERE message_id = ?
            )
          `)
          .bind(
            input.messageId,
            input.file.objectKey,
            input.file.fileName,
            input.file.mimeType,
            input.file.mediaKind,
            input.file.sizeBytes,
            input.messageId
          )
      );
    }

    statements.push(
      this.db
        .prepare(`
          UPDATE conversations
          SET last_message_at = CASE
            WHEN last_message_at IS NULL OR last_message_at < ? THEN ?
            ELSE last_message_at
          END
          WHERE conversation_id = ?
            AND EXISTS (SELECT 1 FROM messages WHERE message_id = ?)
        `)
        .bind(input.createdAt, input.createdAt, input.conversationId, input.messageId)
    );

    const results = await this.db.batch(statements);
    if ((results[0]?.meta?.changes ?? 0) === 1) {
      return { status: "created", message: input };
    }

      const afterRace = await this.findByClientMessageId(input.senderUserId, input.clientMessageId);
      if (afterRace && sameMessage(afterRace, input)) {
        return { status: "duplicate", message: afterRace };
      }
      return { status: "conflict" };
    });
  }

  async editMessage(conversationId: string, messageId: string, text: string, editedAt: number): Promise<boolean> {
    return this.runWithSchemaRepair(async () => {
      const result = await this.db
        .prepare(`
          UPDATE messages
          SET body = ?, edited_at = ?
          WHERE conversation_id = ?
            AND message_id = ?
            AND message_type = 'text'
            AND NOT EXISTS (
              SELECT 1 FROM file_message_attachments f WHERE f.message_id = messages.message_id
            )
        `)
        .bind(text, editedAt, conversationId, messageId)
        .run();
      return (result.meta?.changes ?? 0) === 1;
    });
  }

  async hideMessageForUser(conversationId: string, messageId: string, userId: string, now: number): Promise<boolean> {
    return this.runWithSchemaRepair(async () => {
      const exists = await this.db
        .prepare("SELECT message_id FROM messages WHERE conversation_id = ? AND message_id = ? LIMIT 1")
        .bind(conversationId, messageId)
        .first<Row>();
      if (!exists) return false;
      await this.db.batch([
        this.db
          .prepare(`
            INSERT OR IGNORE INTO message_hidden_for_user (message_id, user_id, hidden_at)
            VALUES (?, ?, ?)
          `)
          .bind(messageId, userId, now),
        this.db
          .prepare("DELETE FROM favorite_messages WHERE user_id = ? AND message_id = ?")
          .bind(userId, messageId)
      ]);
      return true;
    });
  }

  async deleteMessageForEveryone(conversationId: string, messageId: string): Promise<boolean> {
    return this.runWithSchemaRepair(async () => {
      const exists = await this.db
        .prepare("SELECT message_id FROM messages WHERE conversation_id = ? AND message_id = ? LIMIT 1")
        .bind(conversationId, messageId)
        .first<Row>();
      if (!exists) return false;

      await this.db.batch([
        this.db.prepare("DELETE FROM message_receipts WHERE message_id = ?").bind(messageId),
        this.db.prepare("DELETE FROM message_hidden_for_user WHERE message_id = ?").bind(messageId),
        this.db.prepare("DELETE FROM message_reactions WHERE message_id = ?").bind(messageId),
        this.db.prepare("DELETE FROM favorite_messages WHERE message_id = ?").bind(messageId),
        this.db.prepare("DELETE FROM voice_listen_receipts WHERE message_id = ?").bind(messageId),
        this.db.prepare("DELETE FROM voice_message_attachments WHERE message_id = ?").bind(messageId),
        this.db.prepare("DELETE FROM file_message_attachments WHERE message_id = ?").bind(messageId),
        this.db.prepare("DELETE FROM messages WHERE conversation_id = ? AND message_id = ?").bind(conversationId, messageId),
        this.db
          .prepare(`
            UPDATE conversations
            SET last_message_at = (
              SELECT MAX(created_at) FROM messages WHERE conversation_id = ?
            )
            WHERE conversation_id = ?
          `)
          .bind(conversationId, conversationId)
      ]);
      return true;
    });
  }

  async toggleReaction(
    messageId: string,
    userId: string,
    emoji: string,
    now: number
  ): Promise<{ added: boolean; reactions: MessageReactionSummary[] }> {
    return this.runWithSchemaRepair(async () => {
      const existing = await this.db
        .prepare("SELECT 1 AS present FROM message_reactions WHERE message_id = ? AND user_id = ? AND emoji = ? LIMIT 1")
        .bind(messageId, userId, emoji)
        .first<Row>();
      let added = false;
      if (existing) {
        await this.db
          .prepare("DELETE FROM message_reactions WHERE message_id = ? AND user_id = ? AND emoji = ?")
          .bind(messageId, userId, emoji)
          .run();
      } else {
        await this.db
          .prepare("INSERT OR IGNORE INTO message_reactions (message_id, user_id, emoji, created_at) VALUES (?, ?, ?, ?)")
          .bind(messageId, userId, emoji, now)
          .run();
        added = true;
      }
      const map = await this.listReactionsForMessages([messageId], userId);
      return { added, reactions: map.get(messageId) ?? [] };
    });
  }

  async listReactionsForMessages(
    messageIds: string[],
    viewerUserId: string
  ): Promise<Map<string, MessageReactionSummary[]>> {
    return this.runWithSchemaRepair(async () => {
      const output = new Map<string, MessageReactionSummary[]>();
      const uniqueIds = [...new Set(messageIds.filter(Boolean))];
      if (!uniqueIds.length) return output;
      const grouped = new Map<string, Map<string, string[]>>();
      for (const chunk of chunkArray(uniqueIds, MAX_IN_CLAUSE_IDS)) {
        const placeholders = chunk.map(() => "?").join(", ");
        const result = await this.db
          .prepare(`
            SELECT message_id, user_id, emoji, created_at
            FROM message_reactions
            WHERE message_id IN (${placeholders})
            ORDER BY created_at ASC, emoji ASC, user_id ASC
          `)
          .bind(...chunk)
          .all<Row>();

        for (const row of result.results ?? []) {
          const messageId = String(row.message_id);
          const emoji = String(row.emoji);
          const userId = String(row.user_id);
          let byEmoji = grouped.get(messageId);
          if (!byEmoji) {
            byEmoji = new Map();
            grouped.set(messageId, byEmoji);
          }
          const users = byEmoji.get(emoji) ?? [];
          users.push(userId);
          byEmoji.set(emoji, users);
        }
      }

      for (const [messageId, byEmoji] of grouped.entries()) {
        const list: MessageReactionSummary[] = [];
        for (const [emoji, userIds] of byEmoji.entries()) {
          list.push({
            emoji,
            count: userIds.length,
            userIds,
            reactedByMe: userIds.includes(viewerUserId)
          });
        }
        output.set(messageId, list);
      }
      return output;
    });
  }

  async addFavorite(userId: string, conversationId: string, messageId: string, now: number): Promise<void> {
    return this.runWithSchemaRepair(async () => {
      await this.db
        .prepare(`
          INSERT OR REPLACE INTO favorite_messages (user_id, message_id, conversation_id, created_at)
          VALUES (?, ?, ?, ?)
        `)
        .bind(userId, messageId, conversationId, now)
        .run();
    });
  }

  async removeFavorite(userId: string, messageId: string): Promise<void> {
    return this.runWithSchemaRepair(async () => {
      await this.db
        .prepare("DELETE FROM favorite_messages WHERE user_id = ? AND message_id = ?")
        .bind(userId, messageId)
        .run();
    });
  }

  async listFavoriteIds(userId: string, messageIds: string[]): Promise<Set<string>> {
    return this.runWithSchemaRepair(async () => {
      const output = new Set<string>();
      const uniqueIds = [...new Set(messageIds.filter(Boolean))];
      if (!uniqueIds.length) return output;
      for (const chunk of chunkArray(uniqueIds, MAX_IN_CLAUSE_IDS)) {
        const placeholders = chunk.map(() => "?").join(", ");
        const result = await this.db
          .prepare(`
            SELECT message_id
            FROM favorite_messages
            WHERE user_id = ? AND message_id IN (${placeholders})
          `)
          .bind(userId, ...chunk)
          .all<Row>();
        for (const row of result.results ?? []) {
          output.add(String(row.message_id));
        }
      }
      return output;
    });
  }

  async listFavorites(userId: string, limit: number): Promise<FavoriteMessageEntry[]> {
    return this.runWithSchemaRepair(async () => {
      const result = await this.db
        .prepare(`
          SELECT ${MESSAGE_COLUMNS}, c.kind AS conversation_kind,
            own_rc.read_at AS own_read_at, own_rc.delivered_at AS own_delivered_at,
            fav.created_at AS saved_at
          FROM favorite_messages fav
          JOIN messages m ON m.message_id = fav.message_id
          ${MESSAGE_JOINS}
          LEFT JOIN message_receipts own_rc ON own_rc.message_id=m.message_id AND own_rc.recipient_user_id=?
          JOIN conversations c ON c.conversation_id=m.conversation_id
          LEFT JOIN group_members gm ON gm.conversation_id=c.conversation_id AND gm.user_id=?
          WHERE fav.user_id = ?
            AND NOT EXISTS (
              SELECT 1 FROM message_hidden_for_user mh
              WHERE mh.message_id = m.message_id AND mh.user_id = ?
            )
            AND ((c.kind='direct' AND (c.participant_a_id = ? OR c.participant_b_id = ?))
              OR (c.kind='group' AND gm.user_id IS NOT NULL AND
                (c.history_mode='all' OR m.created_at>=gm.joined_at)))
          ORDER BY fav.created_at DESC, m.created_at DESC
          LIMIT ?
        `)
        .bind(userId, userId, userId, userId, userId, userId, userId, userId, limit)
        .all<Row>();

      return (result.results ?? []).map((row) => ({
        messageId: String(row.message_id),
        conversationId: String(row.conversation_id),
        savedAt: Number(row.saved_at),
        message: { ...mapMessage(row, userId), isFavorite: true }
      }));
    });
  }

  async markMessagesDelivered(
    conversationId: string,
    recipientUserId: string,
    messageIds: string[],
    now: number
  ): Promise<DeliveryReceiptUpdate[]> {
    return this.runWithSchemaRepair(async () => {
      const uniqueIds = [...new Set(messageIds.filter(Boolean))];
      if (!uniqueIds.length) return [];

      const messages: StoredMessage[] = [];
      for (const chunk of chunkArray(uniqueIds, MAX_IN_CLAUSE_IDS)) {
        const placeholders = chunk.map(() => "?").join(", ");
        const result = await this.db
          .prepare(`
            SELECT ${MESSAGE_COLUMNS}, own_rc.read_at AS own_read_at,
              own_rc.delivered_at AS own_delivered_at, c.kind AS conversation_kind
            FROM messages m
            ${MESSAGE_JOINS}
            JOIN conversations c ON c.conversation_id=m.conversation_id
            LEFT JOIN message_receipts own_rc ON own_rc.message_id=m.message_id AND own_rc.recipient_user_id=?
            LEFT JOIN group_members gm ON gm.conversation_id=c.conversation_id AND gm.user_id=?
            WHERE m.conversation_id = ?
              AND m.message_id IN (${placeholders})
              AND m.sender_user_id <> ?
              AND (c.kind='direct' OR (gm.user_id IS NOT NULL AND (c.history_mode='all' OR m.created_at>=gm.joined_at)))
          `)
          .bind(recipientUserId,recipientUserId,recipientUserId,recipientUserId,conversationId, ...chunk, recipientUserId)
          .all<Row>();
        for (const row of result.results ?? []) {
          messages.push(mapMessage(row, recipientUserId));
        }
      }

      const pending = messages.filter((message) => message.deliveredAt === null);
      if (pending.length) {
        await this.db.batch(
          pending.map((message) =>
            this.db
              .prepare(`
                INSERT INTO message_receipts (message_id, recipient_user_id, delivered_at, read_at)
                VALUES (?, ?, ?, NULL)
                ON CONFLICT(message_id, recipient_user_id) DO UPDATE SET
                  delivered_at = COALESCE(message_receipts.delivered_at, excluded.delivered_at)
              `)
              .bind(message.messageId, recipientUserId, now)
          )
        );
      }

      return messages.map((message) => ({
        changed: message.deliveredAt === null,
        message: {
          ...message,
          deliveredAt: message.deliveredAt ?? now
        }
      }));
    });
  }

  async markMessagesRead(
    conversationId: string,
    recipientUserId: string,
    messageIds: string[],
    now: number
  ): Promise<DeliveryReceiptUpdate[]> {
    return this.runWithSchemaRepair(async () => {
      const uniqueIds = [...new Set(messageIds.filter(Boolean))];
      if (!uniqueIds.length) return [];

      const messages: StoredMessage[] = [];
      for (const chunk of chunkArray(uniqueIds, MAX_IN_CLAUSE_IDS)) {
        const placeholders = chunk.map(() => "?").join(", ");
        const result = await this.db
          .prepare(`
            SELECT ${MESSAGE_COLUMNS}, own_rc.read_at AS own_read_at,
              own_rc.delivered_at AS own_delivered_at, c.kind AS conversation_kind
            FROM messages m
            ${MESSAGE_JOINS}
            JOIN conversations c ON c.conversation_id=m.conversation_id
            LEFT JOIN message_receipts own_rc ON own_rc.message_id=m.message_id AND own_rc.recipient_user_id=?
            LEFT JOIN group_members gm ON gm.conversation_id=c.conversation_id AND gm.user_id=?
            WHERE m.conversation_id = ?
              AND m.message_id IN (${placeholders})
              AND m.sender_user_id <> ?
              AND (c.kind='direct' OR (gm.user_id IS NOT NULL AND (c.history_mode='all' OR m.created_at>=gm.joined_at)))
          `)
          .bind(recipientUserId,recipientUserId,recipientUserId,recipientUserId,conversationId, ...chunk, recipientUserId)
          .all<Row>();
        for (const row of result.results ?? []) {
          messages.push(mapMessage(row, recipientUserId));
        }
      }

      const pending = messages.filter((message) => message.readAt === null);
      if (pending.length) {
        await this.db.batch(
          pending.map((message) =>
            this.db
              .prepare(`
                INSERT INTO message_receipts (message_id, recipient_user_id, delivered_at, read_at)
                VALUES (?, ?, ?, ?)
                ON CONFLICT(message_id, recipient_user_id) DO UPDATE SET
                  delivered_at = COALESCE(message_receipts.delivered_at, excluded.delivered_at),
                  read_at = COALESCE(message_receipts.read_at, excluded.read_at)
              `)
              .bind(message.messageId, recipientUserId, message.deliveredAt ?? now, now)
          )
        );
      }

      return messages.map((message) => ({
        changed: message.readAt === null,
        message: {
          ...message,
          deliveredAt: message.deliveredAt ?? now,
          readAt: message.readAt ?? now
        }
      }));
    });
  }

  async findLatestMessage(conversationId: string, viewerUserId?: string): Promise<StoredMessage | null> {
    return this.runWithSchemaRepair(async () => {
      const row = viewerUserId
        ? await this.db
            .prepare(`
              SELECT ${MESSAGE_COLUMNS}
              FROM messages m
              ${MESSAGE_JOINS}
              WHERE m.conversation_id = ?
                AND NOT EXISTS (
                  SELECT 1 FROM message_hidden_for_user mh
                  WHERE mh.message_id = m.message_id AND mh.user_id = ?
                )
              ORDER BY m.created_at DESC, m.message_id DESC
              LIMIT 1
            `)
            .bind(viewerUserId, viewerUserId, conversationId, viewerUserId)
            .first<Row>()
        : await this.db
            .prepare(`
              SELECT ${MESSAGE_COLUMNS}
              FROM messages m
              ${MESSAGE_JOINS}
              WHERE m.conversation_id = ?
              ORDER BY m.created_at DESC, m.message_id DESC
              LIMIT 1
            `)
            .bind(null, null, conversationId)
            .first<Row>();
      return row ? mapMessage(row, viewerUserId) : null;
    });
  }

  async findMessageForUser(conversationId: string, messageId: string, userId: string): Promise<StoredMessage | null> {
    return this.runWithSchemaRepair(async () => {
      const row = await this.db
        .prepare(`
          SELECT ${MESSAGE_COLUMNS}
          FROM messages m
          ${MESSAGE_JOINS}
          JOIN conversations c ON c.conversation_id = m.conversation_id
          LEFT JOIN group_members gm ON gm.conversation_id=c.conversation_id AND gm.user_id=?
          WHERE m.conversation_id = ?
            AND m.message_id = ?
            AND NOT EXISTS (
              SELECT 1 FROM message_hidden_for_user mh
              WHERE mh.message_id = m.message_id AND mh.user_id = ?
            )
            AND ((c.kind='direct' AND (c.participant_a_id = ? OR c.participant_b_id = ?))
              OR (c.kind='group' AND gm.user_id IS NOT NULL AND
                (c.history_mode='all' OR m.created_at>=gm.joined_at)))
          LIMIT 1
        `)
        .bind(userId, userId, userId, conversationId, messageId, userId, userId, userId)
        .first<Row>();
      return row ? mapMessage(row, userId) : null;
    });
  }

  async updateVoiceListening(
    conversationId: string,
    messageId: string,
    listenerUserId: string,
    heardRanges: Array<[number, number]>,
    resumeMs: number,
    completed: boolean,
    now: number
  ): Promise<VoiceListenUpdate | null> {
    await this.initialize();
    const message = await this.findMessageForUser(conversationId, messageId, listenerUserId);
    if (!message || message.kind !== "voice" || !message.voice || message.senderUserId === listenerUserId) return null;

    const existingRanges = message.voice.progress?.heardRanges ?? [];
    const mergedRanges = mergeRanges([...existingRanges, ...heardRanges], message.voice.durationMs);
    const listenedMs = mergedRanges.reduce((sum, [start, end]) => sum + Math.max(0, end - start), 0);
    const cappedResumeMs = Math.min(Math.max(0, resumeMs), message.voice.durationMs);
    const completedAt = completed && listenedMs >= Math.max(0, message.voice.durationMs - 1500) ? now : null;

    await this.db.batch([
      this.db
        .prepare(`
          INSERT INTO voice_listen_receipts (
            message_id, listener_user_id, listened_ms, resume_ms, heard_ranges, completed_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(message_id, listener_user_id) DO UPDATE SET
            listened_ms = excluded.listened_ms,
            resume_ms = excluded.resume_ms,
            heard_ranges = excluded.heard_ranges,
            completed_at = COALESCE(voice_listen_receipts.completed_at, excluded.completed_at),
            updated_at = excluded.updated_at
        `)
        .bind(messageId, listenerUserId, listenedMs, cappedResumeMs, JSON.stringify(mergedRanges), completedAt, now),
      this.db
        .prepare(`
          INSERT INTO message_receipts (message_id, recipient_user_id, delivered_at, read_at)
          VALUES (?, ?, ?, ?)
          ON CONFLICT(message_id, recipient_user_id) DO UPDATE SET
            delivered_at = COALESCE(message_receipts.delivered_at, excluded.delivered_at),
            read_at = COALESCE(message_receipts.read_at, excluded.read_at)
        `)
        .bind(messageId, listenerUserId, now, now)
    ]);

    const updated = await this.findMessageForUser(conversationId, messageId, listenerUserId);
    if (!updated?.voice?.progress) return null;
    return { message: updated, progress: updated.voice.progress };
  }

  async getVoiceListeningShare(userId: string): Promise<boolean> {
    await this.initialize();
    const row = await this.db
      .prepare("SELECT share_progress FROM voice_privacy_settings WHERE user_id = ? LIMIT 1")
      .bind(userId)
      .first<Row>();
    return row ? Number(row.share_progress) === 1 : true;
  }

  async setVoiceListeningShare(userId: string, share: boolean, now: number): Promise<void> {
    await this.initialize();
    await this.db
      .prepare(`
        INSERT INTO voice_privacy_settings (user_id, share_progress, updated_at)
        VALUES (?, ?, ?)
        ON CONFLICT(user_id) DO UPDATE SET
          share_progress = excluded.share_progress,
          updated_at = excluded.updated_at
      `)
      .bind(userId, share ? 1 : 0, now)
      .run();
  }

  async deleteDataForUsers(userIds: string[]): Promise<void> {
    await this.initialize();
    if (!userIds.length) return;

    for (const userId of userIds) {
      await this.db.prepare("DELETE FROM group_members WHERE user_id = ?").bind(userId).run();
      await this.db.prepare("DELETE FROM voice_privacy_settings WHERE user_id = ?").bind(userId).run();
      await this.db.prepare("DELETE FROM voice_listen_receipts WHERE listener_user_id = ?").bind(userId).run();
      await this.db.prepare("DELETE FROM message_hidden_for_user WHERE user_id = ?").bind(userId).run();
      await this.db.prepare("DELETE FROM message_reactions WHERE user_id = ?").bind(userId).run();
      await this.db.prepare("DELETE FROM favorite_messages WHERE user_id = ?").bind(userId).run();
    }

    const conversationIds = new Set<string>();
    for (const userId of userIds) {
      const result = await this.db
        .prepare(`
          SELECT conversation_id
          FROM conversations
          WHERE (kind='direct' AND (participant_a_id = ? OR participant_b_id = ?))
             OR (kind='group' AND owner_user_id = ?)
        `)
        .bind(userId, userId, userId)
        .all<Row>();
      for (const row of result.results ?? []) conversationIds.add(String(row.conversation_id));
    }

    if (!conversationIds.size) return;
    const statements = [];
    for (const conversationId of conversationIds) {
      statements.push(
        this.db.prepare("DELETE FROM message_receipts WHERE message_id IN (SELECT message_id FROM messages WHERE conversation_id = ?)").bind(conversationId),
        this.db.prepare("DELETE FROM message_hidden_for_user WHERE message_id IN (SELECT message_id FROM messages WHERE conversation_id = ?)").bind(conversationId),
        this.db.prepare("DELETE FROM message_reactions WHERE message_id IN (SELECT message_id FROM messages WHERE conversation_id = ?)").bind(conversationId),
        this.db.prepare("DELETE FROM favorite_messages WHERE message_id IN (SELECT message_id FROM messages WHERE conversation_id = ?)").bind(conversationId),
        this.db.prepare("DELETE FROM messages WHERE conversation_id = ?").bind(conversationId),
        this.db.prepare("DELETE FROM conversations WHERE conversation_id = ?").bind(conversationId)
      );
    }
    await this.db.batch(statements);
  }

  async purgeDeletedUserData(input: {
    targetUserId: string;
    groupNoticeSenderFallbackUserId: string;
    groupNoticeBody: string;
    now: number;
  }): Promise<{
    removedDirectConversations: Array<{ conversationId: string; peerUserId: string }>;
    removedEmptyGroupIds: string[];
    updatedGroups: Array<{ conversationId: string; remainingMemberIds: string[]; noticeMessage?: StoredMessage }>;
  }> {
    await this.initialize();
    const { targetUserId, groupNoticeSenderFallbackUserId, groupNoticeBody, now } = input;

    // 1. Collect all direct conversations involving the deleted user
    const directRows = await this.db
      .prepare(`
        SELECT conversation_id, participant_a_id, participant_b_id
        FROM conversations
        WHERE kind = 'direct' AND (participant_a_id = ? OR participant_b_id = ?)
      `)
      .bind(targetUserId, targetUserId)
      .all<Row>();
    const removedDirectConversations = (directRows.results ?? []).map((row) => ({
      conversationId: String(row.conversation_id),
      peerUserId: String(row.participant_a_id) === targetUserId
        ? String(row.participant_b_id)
        : String(row.participant_a_id)
    }));

    // 2. Collect all group conversations where the user is a member or owner
    const groupRows = await this.db
      .prepare(`
        SELECT DISTINCT c.conversation_id, c.owner_user_id
        FROM conversations c
        LEFT JOIN group_members gm ON gm.conversation_id = c.conversation_id
        WHERE c.kind = 'group' AND (gm.user_id = ? OR c.owner_user_id = ?)
      `)
      .bind(targetUserId, targetUserId)
      .all<Row>();

    // 3. Remove personal voice settings/receipts and delete all messages sent by user + all direct chats
    const cleanupStatements = [
      this.db.prepare("DELETE FROM voice_privacy_settings WHERE user_id = ?").bind(targetUserId),
      this.db.prepare("DELETE FROM voice_listen_receipts WHERE listener_user_id = ?").bind(targetUserId),
      this.db.prepare("DELETE FROM message_receipts WHERE recipient_user_id = ?").bind(targetUserId),
      this.db.prepare("DELETE FROM message_hidden_for_user WHERE user_id = ?").bind(targetUserId),
      this.db.prepare("DELETE FROM message_reactions WHERE user_id = ?").bind(targetUserId),
      this.db.prepare("DELETE FROM favorite_messages WHERE user_id = ?").bind(targetUserId),
      this.db.prepare("DELETE FROM group_members WHERE user_id = ?").bind(targetUserId),
      this.db.prepare("DELETE FROM voice_message_attachments WHERE message_id IN (SELECT message_id FROM messages WHERE sender_user_id = ?)").bind(targetUserId),
      this.db.prepare("DELETE FROM file_message_attachments WHERE message_id IN (SELECT message_id FROM messages WHERE sender_user_id = ?)").bind(targetUserId),
      this.db.prepare("DELETE FROM message_receipts WHERE message_id IN (SELECT message_id FROM messages WHERE sender_user_id = ?)").bind(targetUserId),
      this.db.prepare("DELETE FROM message_hidden_for_user WHERE message_id IN (SELECT message_id FROM messages WHERE sender_user_id = ?)").bind(targetUserId),
      this.db.prepare("DELETE FROM message_reactions WHERE message_id IN (SELECT message_id FROM messages WHERE sender_user_id = ?)").bind(targetUserId),
      this.db.prepare("DELETE FROM favorite_messages WHERE message_id IN (SELECT message_id FROM messages WHERE sender_user_id = ?)").bind(targetUserId),
      this.db.prepare("DELETE FROM voice_listen_receipts WHERE message_id IN (SELECT message_id FROM messages WHERE sender_user_id = ?)").bind(targetUserId),
      this.db.prepare("DELETE FROM messages WHERE sender_user_id = ?").bind(targetUserId)
    ];

    for (const direct of removedDirectConversations) {
      cleanupStatements.push(
        this.db.prepare("DELETE FROM voice_message_attachments WHERE message_id IN (SELECT message_id FROM messages WHERE conversation_id = ?)").bind(direct.conversationId),
        this.db.prepare("DELETE FROM file_message_attachments WHERE message_id IN (SELECT message_id FROM messages WHERE conversation_id = ?)").bind(direct.conversationId),
        this.db.prepare("DELETE FROM voice_listen_receipts WHERE message_id IN (SELECT message_id FROM messages WHERE conversation_id = ?)").bind(direct.conversationId),
        this.db.prepare("DELETE FROM message_receipts WHERE message_id IN (SELECT message_id FROM messages WHERE conversation_id = ?)").bind(direct.conversationId),
        this.db.prepare("DELETE FROM message_hidden_for_user WHERE message_id IN (SELECT message_id FROM messages WHERE conversation_id = ?)").bind(direct.conversationId),
        this.db.prepare("DELETE FROM message_reactions WHERE message_id IN (SELECT message_id FROM messages WHERE conversation_id = ?)").bind(direct.conversationId),
        this.db.prepare("DELETE FROM favorite_messages WHERE message_id IN (SELECT message_id FROM messages WHERE conversation_id = ?)").bind(direct.conversationId),
        this.db.prepare("DELETE FROM messages WHERE conversation_id = ?").bind(direct.conversationId),
        this.db.prepare("DELETE FROM conversations WHERE conversation_id = ?").bind(direct.conversationId)
      );
    }
    await this.db.batch(cleanupStatements);

    // 4. For each affected group: preserve active groups, transfer ownership if needed, and post an exclusion notice
    const removedEmptyGroupIds: string[] = [];
    const updatedGroups: Array<{ conversationId: string; remainingMemberIds: string[]; noticeMessage?: StoredMessage }> = [];

    for (const group of groupRows.results ?? []) {
      const conversationId = String(group.conversation_id);
      const currentOwner = String(group.owner_user_id ?? "");
      const membersResult = await this.db
        .prepare("SELECT user_id FROM group_members WHERE conversation_id = ? ORDER BY joined_at ASC")
        .bind(conversationId)
        .all<Row>();
      const remainingMemberIds = (membersResult.results ?? []).map((m) => String(m.user_id));

      if (!remainingMemberIds.length) {
        removedEmptyGroupIds.push(conversationId);
        await this.db.batch([
          this.db.prepare("DELETE FROM voice_message_attachments WHERE message_id IN (SELECT message_id FROM messages WHERE conversation_id = ?)").bind(conversationId),
          this.db.prepare("DELETE FROM file_message_attachments WHERE message_id IN (SELECT message_id FROM messages WHERE conversation_id = ?)").bind(conversationId),
          this.db.prepare("DELETE FROM voice_listen_receipts WHERE message_id IN (SELECT message_id FROM messages WHERE conversation_id = ?)").bind(conversationId),
          this.db.prepare("DELETE FROM message_receipts WHERE message_id IN (SELECT message_id FROM messages WHERE conversation_id = ?)").bind(conversationId),
          this.db.prepare("DELETE FROM messages WHERE conversation_id = ?").bind(conversationId),
          this.db.prepare("DELETE FROM conversations WHERE conversation_id = ?").bind(conversationId)
        ]);
        continue;
      }

      const nextOwner = currentOwner === targetUserId ? remainingMemberIds[0] : currentOwner;
      const noticeSenderId = remainingMemberIds.includes(groupNoticeSenderFallbackUserId)
        ? groupNoticeSenderFallbackUserId
        : nextOwner;
      const messageId = crypto.randomUUID();
      const clientMessageId = `system-removed-${targetUserId.slice(0, 8)}-${now}`;
      const noticeMessage: StoredMessage = {
        messageId,
        conversationId,
        senderUserId: noticeSenderId,
        clientMessageId,
        kind: "text",
        text: groupNoticeBody,
        voice: null,
        file: null,
        createdAt: now,
        deliveredAt: null,
        readAt: null
      };

      const groupOps = [];
      if (nextOwner !== currentOwner) {
        groupOps.push(
          this.db.prepare("UPDATE conversations SET owner_user_id = ? WHERE conversation_id = ?").bind(nextOwner, conversationId)
        );
      }
      groupOps.push(
        this.db.prepare(`
          INSERT INTO messages (message_id, conversation_id, sender_user_id, client_message_id, message_type, body, created_at)
          VALUES (?, ?, ?, ?, 'text', ?, ?)
        `).bind(messageId, conversationId, noticeSenderId, clientMessageId, groupNoticeBody, now),
        this.db.prepare("UPDATE conversations SET last_message_at = MAX(COALESCE(last_message_at, 0), ?) WHERE conversation_id = ?")
          .bind(now, conversationId)
      );
      await this.db.batch(groupOps);

      updatedGroups.push({ conversationId, remainingMemberIds, noticeMessage });
    }

    return { removedDirectConversations, removedEmptyGroupIds, updatedGroups };
  }

  private async findByClientMessageId(senderUserId: string, clientMessageId: string): Promise<StoredMessage | null> {
    return this.runWithSchemaRepair(async () => {
      const row = await this.db
        .prepare(`
          SELECT ${MESSAGE_COLUMNS}
          FROM messages m
          ${MESSAGE_JOINS}
          WHERE m.sender_user_id = ? AND m.client_message_id = ?
          LIMIT 1
        `)
        .bind(senderUserId,senderUserId,senderUserId, clientMessageId)
        .first<Row>();
      return row ? mapMessage(row) : null;
    });
  }
}

function mapGroup(row: Row): GroupConversation {
  return {kind:'group',conversationId:String(row.conversation_id),title:String(row.title),avatarIcon:String(row.avatar_icon??'👥'),
    ownerUserId:String(row.owner_user_id),historyMode:row.history_mode==='since_join'?'since_join':'all',
    createdAt:Number(row.created_at),lastMessageAt:row.last_message_at==null?null:Number(row.last_message_at)};
}

function mapConversation(row: Row): DirectConversation {
  return {
    conversationId: String(row.conversation_id),
    participantAId: String(row.participant_a_id),
    participantBId: String(row.participant_b_id),
    createdAt: Number(row.created_at),
    lastMessageAt: row.last_message_at === null ? null : Number(row.last_message_at)
  };
}

function mapMessage(row: Row, viewerUserId?: string): StoredMessage {
  const hasFile = row.file_object_key != null;
  const kind = row.message_type === "voice" ? "voice" : hasFile ? "file" : "text";
  const senderUserId = String(row.sender_user_id);
  const listenerUserId = row.listener_user_id == null ? null : String(row.listener_user_id);
  const shareProgress = Number(row.share_progress ?? 1) === 1;
  const viewerMaySeeProgress = Boolean(
    listenerUserId && viewerUserId &&
    (viewerUserId === listenerUserId || (viewerUserId === senderUserId && shareProgress))
  );

  const progress = viewerMaySeeProgress && row.voice_updated_at != null
    ? {
        listenedMs: Number(row.listened_ms ?? 0),
        resumeMs: Number(row.resume_ms ?? 0),
        completedAt: row.completed_at == null ? null : Number(row.completed_at),
        updatedAt: Number(row.voice_updated_at),
        ...(viewerUserId === listenerUserId ? { heardRanges: parseRanges(row.heard_ranges) } : {})
      }
    : null;

  const rawMediaKind = String(row.file_media_kind ?? "file");
  const mediaKind =
    rawMediaKind === "image" || rawMediaKind === "video" || rawMediaKind === "audio"
      ? rawMediaKind
      : "file";

  return {
    messageId: String(row.message_id),
    conversationId: String(row.conversation_id),
    senderUserId,
    clientMessageId: String(row.client_message_id),
    kind,
    text: String(row.body),
    voice: kind === "voice" && row.object_key != null
      ? {
          objectKey: String(row.object_key),
          durationMs: Number(row.duration_ms),
          mimeType: String(row.mime_type),
          bitrateBps: Number(row.bitrate_bps),
          sizeBytes: Number(row.size_bytes),
          progress
        }
      : null,
    file: kind === "file" && hasFile
      ? {
          objectKey: String(row.file_object_key),
          fileName: String(row.file_name),
          mimeType: String(row.file_mime_type),
          mediaKind,
          sizeBytes: Number(row.file_size_bytes)
        }
      : null,
    replyToMessageId: row.reply_to_message_id == null ? null : String(row.reply_to_message_id),
    forwardedFrom: row.forwarded_from_user_id != null
      ? {
          fromUserId: String(row.forwarded_from_user_id),
          fromDisplayName: String(row.forwarded_from_display_name ?? "")
        }
      : null,
    createdAt: Number(row.created_at),
    editedAt: row.edited_at == null ? null : Number(row.edited_at),
    deliveredAt: row.conversation_kind==='group' && viewerUserId!==senderUserId
      ? row.own_delivered_at==null?null:Number(row.own_delivered_at)
      : row.delivered_at==null?null:Number(row.delivered_at),
    readAt: row.conversation_kind==='group' && viewerUserId!==senderUserId
      ? row.own_read_at==null?null:Number(row.own_read_at)
      : row.read_at==null?null:Number(row.read_at)
  };
}

function sameMessage(existing: StoredMessage, input: StoredMessage): boolean {
  if (
    existing.conversationId !== input.conversationId ||
    existing.kind !== input.kind ||
    existing.text !== input.text
  ) return false;

  if (existing.kind === "text") return true;
  if (existing.kind === "file") {
    if (!existing.file || !input.file) return false;
    return existing.file.objectKey === input.file.objectKey &&
      existing.file.fileName === input.file.fileName &&
      existing.file.mimeType === input.file.mimeType &&
      existing.file.mediaKind === input.file.mediaKind &&
      existing.file.sizeBytes === input.file.sizeBytes;
  }
  if (!existing.voice || !input.voice) return false;
  return existing.voice.objectKey === input.voice.objectKey &&
    existing.voice.durationMs === input.voice.durationMs &&
    existing.voice.mimeType === input.voice.mimeType &&
    existing.voice.bitrateBps === input.voice.bitrateBps &&
    existing.voice.sizeBytes === input.voice.sizeBytes;
}

function parseRanges(value: unknown): Array<[number, number]> {
  if (typeof value !== "string") return [];
  try {
    const parsed = JSON.parse(value);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((range) => Array.isArray(range) && range.length === 2 && Number.isFinite(Number(range[0])) && Number.isFinite(Number(range[1])))
      .map((range) => [Number(range[0]), Number(range[1])] as [number, number]);
  } catch {
    return [];
  }
}

function mergeRanges(ranges: Array<[number, number]>, durationMs: number): Array<[number, number]> {
  const normalized = ranges
    .map(([start, end]) => [
      Math.max(0, Math.min(durationMs, Math.round(start))),
      Math.max(0, Math.min(durationMs, Math.round(end)))
    ] as [number, number])
    .filter(([start, end]) => end > start)
    .sort((left, right) => left[0] - right[0] || left[1] - right[1]);
  const merged: Array<[number, number]> = [];
  for (const range of normalized) {
    const last = merged[merged.length - 1];
    if (!last || range[0] > last[1] + 250) {
      merged.push([...range] as [number, number]);
    } else {
      last[1] = Math.max(last[1], range[1]);
    }
  }
  return merged.slice(0, 256);
}
