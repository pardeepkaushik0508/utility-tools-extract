import { z } from 'zod';
import { CATEGORIES } from '../config/constants.ts';

const sourceId = z.string().regex(/^[a-z0-9-]{1,40}$/);
const recordId = z.string().regex(/^[a-z0-9-]{1,40}_[0-9a-f]{24}$/);
const fingerprint = z.string().regex(/^[0-9a-f]{64}$/);
const category = z.enum(CATEGORIES);

export const sourceParams = z.strictObject({ sourceId });
export const recordParams = z.strictObject({ id: recordId });
export const noInput = z.strictObject({});

export const requestSchemas = (maxRecords: number) => {
  const limit = z.number().int().min(1).max(maxRecords);
  return {
    list: z.strictObject({
      sourceId: sourceId.optional(),
      category: category.optional(),
      limit: z.coerce.number().pipe(limit).default(Math.min(20, maxRecords)),
      cursor: recordId.optional(),
      updatedAfter: z.iso.datetime({ offset: true }).optional(),
    }),
    extract: z.strictObject({
      sourceId,
      category,
      includeDetails: z.boolean().default(false),
      limit: limit.default(Math.min(10, maxRecords)),
      cursor: recordId.optional(),
    }),
    recent: z.strictObject({
      limit: z.coerce.number().pipe(z.number().int().min(1).max(200)).default(50),
    }),
    process: z.strictObject({ maxJobs: z.number().int().min(1).max(40).default(10) }),
    signal: z.strictObject({
      type: z.enum(['SOURCE_UPDATE', 'WEBHOOK', 'ADMIN_SYNC']),
      sourceId,
      categories: z.array(category).min(1).optional(),
    }),
    sync: z.strictObject({
      sourceIds: z.array(sourceId).min(1).max(10).optional(),
      categories: z.array(category).min(1).optional(),
      includeDetails: z.boolean().default(false),
      limitPerCategory: limit.default(Math.min(20, maxRecords)),
      known: z
        .array(z.strictObject({ id: recordId, fingerprint, listingFingerprint: fingerprint }))
        .max(500)
        .default([]),
    }),
  };
};

export type RequestSchemas = ReturnType<typeof requestSchemas>;
export type ListQuery = z.infer<RequestSchemas['list']>;
export type ExtractRequest = z.infer<RequestSchemas['extract']>;
export type SignalRequest = z.infer<RequestSchemas['signal']>;
export type SyncRequest = z.infer<RequestSchemas['sync']>;
