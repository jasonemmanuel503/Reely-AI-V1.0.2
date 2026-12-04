import type { Express, Request, RequestHandler } from 'express';
import { z } from 'zod';
import { getDraftRetentionDays } from '../db.ts';
import {
  deleteCreationDraft,
  getCreationDraft,
  listCreationDrafts,
  markCreationDraftConverted,
  purgeExpiredDrafts,
  upsertCreationDraft,
  type CreationDraftsStoreOptions,
} from '../store/creationDraftsStore.ts';
import {
  DRAFT_KINDS,
  DRAFT_MAX_PAYLOAD_BYTES,
  getPayloadByteSize,
} from '../../src/shared/drafts.ts';

interface ReqWithUser extends Request {
  user: { id: string; role?: string };
}

const DRAFT_ID_REGEX = /^[a-zA-Z0-9_-]{3,120}$/;

const upsertDraftSchema = z.object({
  kind: z.enum(DRAFT_KINDS),
  step: z.number().int().min(1).max(10).default(1),
  payload: z.record(z.string(), z.unknown()),
  title: z.string().trim().max(120).nullable().optional(),
  thumbnail_url: z.string().trim().max(500).nullable().optional(),
  expected_updated_at: z.string().max(64).nullable().optional(),
  updated_at: z.string().max(64).nullable().optional(),
});

export function registerDraftRoutes(
  app: Express,
  deps: {
    requireAuth: RequestHandler;
    rateLimitByUser: (maxPerMin: number) => RequestHandler;
    storeOptions?: CreationDraftsStoreOptions;
  },
): void {
  const { requireAuth, rateLimitByUser, storeOptions } = deps;

  app.get('/api/drafts', requireAuth, rateLimitByUser(60), async (req, res) => {
    const user = (req as ReqWithUser).user;
    try {
      await purgeExpiredDrafts(undefined, storeOptions);
      const drafts = await listCreationDrafts(user.id, storeOptions);
      const retentionDays = getDraftRetentionDays(storeOptions?.database);
      res.json({ drafts, retention_days: retentionDays });
    } catch (err) {
      console.error('[drafts:list]', err);
      res.status(500).json({ errorKey: 'pipeline.errorGeneric' });
    }
  });

  app.get('/api/drafts/:id', requireAuth, rateLimitByUser(60), async (req, res) => {
    const user = (req as ReqWithUser).user;
    const draftId = String(req.params.id || '').trim();
    if (!DRAFT_ID_REGEX.test(draftId)) {
      return res.status(400).json({ errorKey: 'drafts.invalidId' });
    }
    try {
      // Check ownership explicitly
      const owned = await getCreationDraft(draftId, user.id, storeOptions);
      if (!owned) {
        return res.status(404).json({ errorKey: 'drafts.notFound' });
      }
      res.json({ draft: owned });
    } catch (err) {
      console.error('[drafts:get]', err);
      res.status(500).json({ errorKey: 'pipeline.errorGeneric' });
    }
  });

  app.put('/api/drafts/:id', requireAuth, rateLimitByUser(60), async (req, res) => {
    const user = (req as ReqWithUser).user;
    const draftId = String(req.params.id || '').trim();
    if (!DRAFT_ID_REGEX.test(draftId)) {
      return res.status(400).json({ errorKey: 'drafts.invalidId' });
    }

    const bodyBytes = getPayloadByteSize(req.body ?? {});
    if (bodyBytes > DRAFT_MAX_PAYLOAD_BYTES + 16_384) {
      return res.status(413).json({
        errorKey: 'drafts.payloadTooLarge',
        maxBytes: DRAFT_MAX_PAYLOAD_BYTES,
      });
    }

    const parsed = upsertDraftSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ errorKey: 'pipeline.errorGeneric' });
    }

    const payloadBytes = getPayloadByteSize(parsed.data.payload);
    if (payloadBytes > DRAFT_MAX_PAYLOAD_BYTES) {
      return res.status(413).json({
        errorKey: 'drafts.payloadTooLarge',
        maxBytes: DRAFT_MAX_PAYLOAD_BYTES,
      });
    }

    try {
      const outcome = await upsertCreationDraft(
        {
          id: draftId,
          userId: user.id,
          kind: parsed.data.kind,
          step: parsed.data.step,
          payload: parsed.data.payload,
          title: parsed.data.title ?? null,
          thumbnailUrl: parsed.data.thumbnail_url ?? null,
          expectedUpdatedAt: parsed.data.expected_updated_at ?? null,
          updatedAt: parsed.data.updated_at ?? null,
        },
        storeOptions,
      );

      if (!outcome.ok) {
        if (outcome.code === 'FORBIDDEN') {
          return res.status(403).json({ errorKey: 'drafts.forbidden' });
        }
        if (outcome.code === 'PAYLOAD_TOO_LARGE') {
          return res.status(413).json({
            errorKey: 'drafts.payloadTooLarge',
            maxBytes: DRAFT_MAX_PAYLOAD_BYTES,
          });
        }
        return res.status(409).json({
          errorKey: 'drafts.conflict',
          code: 'DRAFT_CONFLICT',
          draft: outcome.existing ?? null,
        });
      }

      res.json({ draft: outcome.draft });
    } catch (err) {
      console.error('[drafts:put]', err);
      res.status(500).json({ errorKey: 'pipeline.errorGeneric' });
    }
  });

  app.post('/api/drafts/:id/convert', requireAuth, rateLimitByUser(30), async (req, res) => {
    const user = (req as ReqWithUser).user;
    const draftId = String(req.params.id || '').trim();
    if (!DRAFT_ID_REGEX.test(draftId)) {
      return res.status(400).json({ errorKey: 'drafts.invalidId' });
    }
    try {
      const existing = await getCreationDraft(draftId, user.id, storeOptions);
      if (!existing) {
        return res.status(404).json({ errorKey: 'drafts.notFound' });
      }
      await markCreationDraftConverted(draftId, user.id, storeOptions);
      res.json({ ok: true });
    } catch (err) {
      console.error('[drafts:convert]', err);
      res.status(500).json({ errorKey: 'pipeline.errorGeneric' });
    }
  });

  app.delete('/api/drafts/:id', requireAuth, rateLimitByUser(30), async (req, res) => {
    const user = (req as ReqWithUser).user;
    const draftId = String(req.params.id || '').trim();
    if (!DRAFT_ID_REGEX.test(draftId)) {
      return res.status(400).json({ errorKey: 'drafts.invalidId' });
    }
    try {
      const deleted = await deleteCreationDraft(draftId, user.id, storeOptions);
      if (!deleted) {
        return res.status(404).json({ errorKey: 'drafts.notFound' });
      }
      res.json({ ok: true });
    } catch (err) {
      console.error('[drafts:delete]', err);
      res.status(500).json({ errorKey: 'pipeline.errorGeneric' });
    }
  });
}
