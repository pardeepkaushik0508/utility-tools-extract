import { z } from 'zod';
import { CATEGORIES } from '../config/constants.ts';

const text = z.string().min(1).max(500);
const ymd = z.iso.date();
const httpUrl = z
  .url({ protocol: /^https?$/ })
  .max(1000)
  .refine((u) => !new URL(u).username, 'embedded credentials');
const count = z.number().int().nonnegative().max(10_000_000);

/** `date` stays null when the text could not be read with certainty; `raw` always survives. */
const dateValue = z.strictObject({
  date: ymd.nullable(),
  endDate: ymd.nullable(),
  dateTime: z.iso.datetime({ offset: true }).nullable(),
  raw: text,
  tentative: z.boolean(),
});
const money = z.strictObject({ amount: count.nullable(), currency: z.literal('INR'), raw: text });

export const DATE_FIELDS = [
  'notificationRelease',
  'applicationStart',
  'applicationEnd',
  'feeDeadline',
  'correctionStart',
  'correctionEnd',
  'examDate',
  'admitCardDate',
  'answerKeyDate',
  'resultDate',
  'counsellingDate',
] as const;
export const FEE_FIELDS = ['general', 'obc', 'ews', 'sc', 'st', 'female', 'ph'] as const;
export const LINK_FIELDS = [
  'officialWebsite',
  'applyOnline',
  'notificationPdf',
  'result',
  'admitCard',
  'answerKey',
  'syllabus',
  'correction',
  'login',
] as const;

const shape = <K extends string, T extends z.ZodType>(keys: readonly K[], type: T) =>
  Object.fromEntries(keys.map((k) => [k, type])) as Record<K, T>;

export const notificationSchema = z.strictObject({
  id: z.string().regex(/^[a-z0-9-]+_[0-9a-f]{24}$/),
  title: text,
  category: z.enum(CATEGORIES),
  detectedCategory: z.enum(CATEGORIES).nullable(),
  description: text.nullable(),
  organization: text.nullable(),
  department: text.nullable(),
  examinationName: text.nullable(),
  recruitmentName: text.nullable(),
  advertisementNumber: text.nullable(),
  state: text.nullable(),
  country: text.nullable(),
  recruitmentYear: z.number().int().min(2000).max(2100).nullable(),
  totalVacancies: count.nullable(),
  importantDates: z.strictObject(shape(DATE_FIELDS, dateValue.nullable())),
  applicationFees: z.strictObject({
    ...shape(FEE_FIELDS, money.nullable()),
    other: z.array(z.strictObject({ label: text, raw: text })),
    paymentMethods: z.array(text),
    exemptions: z.array(text),
  }),
  ageLimit: z.strictObject({
    minimum: z.number().int().min(0).max(100).nullable(),
    maximum: z.number().int().min(0).max(100).nullable(),
    calculationDate: dateValue.nullable(),
    relaxation: text.nullable(),
    criteria: z.array(text),
  }),
  qualification: z.array(z.strictObject({ post: text.nullable(), requirement: text })),
  vacancies: z.array(
    z.strictObject({
      post: text,
      total: count.nullable(),
      general: count.nullable(),
      obc: count.nullable(),
      ews: count.nullable(),
      sc: count.nullable(),
      st: count.nullable(),
      other: z.array(z.strictObject({ label: text, count })),
    }),
  ),
  selectionProcess: z.array(text),
  salary: text.nullable(),
  payLevel: text.nullable(),
  jobLocation: text.nullable(),
  requiredDocuments: z.array(text),
  importantLinks: z.strictObject({
    ...shape(LINK_FIELDS, httpUrl.nullable()),
    other: z.array(z.strictObject({ label: text, url: httpUrl, official: z.boolean() })),
  }),
  source: z.strictObject({
    id: text,
    hostname: text,
    type: z.enum(['official', 'secondary']),
    url: httpUrl,
    listingUrl: httpUrl,
    fetchedAt: z.iso.datetime(),
    publishedAt: dateValue.nullable(),
  }),
  extraction: z.strictObject({
    level: z.enum(['LISTING', 'DETAIL']),
    /** Whether the official document's text is part of this record. */
    pdf: z.enum(['NONE', 'READ', 'UNREADABLE']),
    missingFields: z.array(z.string()),
  }),
  verification: z.strictObject({
    status: z.enum([
      'DISCOVERED',
      'PARTIAL',
      'EXTRACTED',
      'PENDING_VERIFICATION',
      'VERIFIED',
      'NEEDS_REVIEW',
      'REJECTED',
      'EXPIRED',
    ]),
    evidenceAuthority: z.enum(['OFFICIAL', 'SECONDARY']),
    lastVerifiedAt: z.iso.datetime().nullable(),
    warnings: z.array(z.strictObject({ code: z.string(), field: z.string(), message: text })),
    conflicts: z.array(
      z.strictObject({
        field: z.string(),
        values: z.array(z.strictObject({ raw: text, url: httpUrl })),
      }),
    ),
    evidence: z.array(z.strictObject({ field: z.string(), raw: text, url: httpUrl })),
  }),
  listingFingerprint: z.string().regex(/^[0-9a-f]{64}$/),
  fingerprint: z.string().regex(/^[0-9a-f]{64}$/),
});

export type Notification = z.infer<typeof notificationSchema>;
export type DateValue = z.infer<typeof dateValue>;
export type DateField = (typeof DATE_FIELDS)[number];
export type LinkField = (typeof LINK_FIELDS)[number];
