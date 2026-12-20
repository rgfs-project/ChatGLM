import { Router, type Request } from 'express';
import { z } from 'zod';
import type {
  ConversationDTO,
  ConversationListDTO,
  ConversationMessageDTO,
  ConversationSummaryDTO,
} from '@shared/types.js';
import { ErrorCode } from '@shared/errors.js';
import { AppError } from '../errors.js';
import { parseBody, parseParams, UUID_RE } from '../validation.js';
import type { ConversationStore } from '../storage/conversations.js';
import { validateTitle, type Block } from '../markdown/format.js';
import type { AttachmentDTO } from '@shared/types.js';
import type { AttachmentStore } from '../attachments/store.js';

const idParam = z.strictObject({ id: z.string().regex(UUID_RE) });
const createSchema = z.strictObject({
  title: z
    .string()
    .min(1)
    .max(200)
    .refine((t) => !/[\r\n]/.test(t), 'no line breaks')
    .optional(),
});
const renameSchema = z.strictObject({
  title: z
    .string()
    .min(1)
    .max(200)
    .refine((t) => !/[\r\n]/.test(t), 'no line breaks'),
});

/** Converts parsed blocks to the explicit message DTO (never raw blocks).
 * A reasoning block is merged into the assistant message it belongs to. */
export function docToMessages(blocks: Block[]): ConversationMessageDTO[] {
  const out: ConversationMessageDTO[] = [];
  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i];
    if (b === undefined) break;
    if (b.type === 'system') {
      out.push({ id: b.id, role: 'system', content: b.body });
    } else if (b.type === 'user') {
      const m: ConversationMessageDTO = { id: b.id, role: 'user', content: b.body };
      // Placeholder stubs (missing: true) — the router hydrates them from
      // the attachment store when one is wired; a dangling reference is a
      // state, never a malformed conversation (contracts §7).
      if (b.attachments !== undefined && b.attachments.length > 0) {
        m.attachments = b.attachments.map((id): AttachmentDTO => ({
          id,
          filename: '',
          mediaType: 'application/octet-stream',
          kind: 'text',
          size: 0,
          missing: true,
        }));
      }
      out.push(m);
    } else if (b.type === 'assistant') {
      const prev = blocks[i - 1];
      const m: ConversationMessageDTO = {
        id: b.id,
        role: 'assistant',
        content: b.body,
        status: b.status,
      };
      if (
        prev !== undefined &&
        prev.type === 'reasoning' &&
        prev.id === b.id &&
        prev.body.length > 0
      ) {
        m.reasoning = prev.body;
      }
      if (b.provider !== undefined) m.provider = b.provider;
      if (b.model !== undefined) m.model = b.model;
      out.push(m);
    }
    // reasoning blocks are merged into their assistant message
  }
  return out;
}

export interface ConversationsRouterOptions {
  /** Phase 6: resolves the active generation id for (user, conversation). */
  activeGenerationFor?: (userId: string, conversationId: string) => string | null;
  /** Phase 11: hydrates attachment ids into DTOs (missing → placeholder). */
  attachments?: AttachmentStore;
  /** Phase 11: called after a conversation's Markdown is deleted, so its
   *  linked attachments can be removed (Markdown first, contracts §7). */
  onConversationDeleted?: (userId: string, conversationId: string) => Promise<void>;
}

export function conversationsRouter(
  store: ConversationStore,
  userId: (req: Request) => string,
  opts: ConversationsRouterOptions = {},
): Router {
  const router = Router();

  router.get('/', async (req, res, next) => {
    try {
      const items = await store.listFromIndex(userId(req));
      const body: ConversationListDTO = {
        conversations: items.map((i): ConversationSummaryDTO => ({
          id: i.id,
          title: i.title,
          createdAt: i.createdAt,
          updatedAt: i.updatedAt,
          messageCount: i.messageCount,
          malformed: i.malformed,
        })),
      };
      res.json(body);
    } catch (err) {
      next(err);
    }
  });

  router.post('/', async (req, res, next) => {
    try {
      const body = parseBody(createSchema, req);
      const title =
        body.title !== undefined && validateTitle(body.title).ok ? body.title : undefined;
      const item = await store.create(userId(req), title);
      const dto: ConversationSummaryDTO = {
        id: item.id,
        title: item.title,
        createdAt: item.createdAt,
        updatedAt: item.updatedAt,
        messageCount: item.messageCount,
        malformed: item.malformed,
      };
      res.status(201).json(dto);
    } catch (err) {
      next(err);
    }
  });

  router.get('/:id', async (req, res, next) => {
    try {
      const { id } = parseParams(idParam, req);
      const r = await store.get(userId(req), id);
      if (r.kind === 'missing') throw new AppError(ErrorCode.NOT_FOUND, 'Conversation not found');
      if (r.kind === 'malformed') {
        throw new AppError(ErrorCode.CONVERSATION_MALFORMED, 'This conversation file is corrupted');
      }
      const messages = docToMessages(r.doc.blocks);
      if (opts.attachments) {
        for (const m of messages) {
          if (m.attachments !== undefined && m.attachments.length > 0) {
            m.attachments = await opts.attachments.hydrate(
              userId(req),
              m.attachments.map((a) => a.id),
            );
          }
        }
      }
      const dto: ConversationDTO = {
        id,
        title: r.doc.title,
        createdAt: r.doc.createdAt,
        updatedAt: r.doc.updatedAt,
        malformed: false,
        messages,
      };
      const active = opts.activeGenerationFor?.(userId(req), id) ?? null;
      if (active) dto.activeGenerationId = active;
      res.json(dto);
    } catch (err) {
      next(err);
    }
  });

  router.patch('/:id', async (req, res, next) => {
    try {
      const { id } = parseParams(idParam, req);
      const body = parseBody(renameSchema, req);
      const doc = await store.rename(userId(req), id, body.title);
      const dto: ConversationSummaryDTO = {
        id,
        title: doc.title,
        createdAt: doc.createdAt,
        updatedAt: doc.updatedAt,
        messageCount: doc.blocks.filter((b) => b.type !== 'reasoning').length,
        malformed: false,
      };
      res.json(dto);
    } catch (err) {
      next(err);
    }
  });

  router.delete('/:id', async (req, res, next) => {
    try {
      const { id } = parseParams(idParam, req);
      const existed = await store.delete(userId(req), id);
      if (!existed) throw new AppError(ErrorCode.NOT_FOUND, 'Conversation not found');
      // Markdown is already gone (store.delete): linked attachments are
      // removed after it — an orphan is safe, a dangling reference is not.
      await opts.onConversationDeleted?.(userId(req), id);
      res.status(204).end();
    } catch (err) {
      next(err);
    }
  });

  return router;
}
