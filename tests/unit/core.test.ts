import { afterEach, describe, expect, it, vi } from 'vitest';
import { SOURCES } from '../../src/config/sources.ts';
import { finalize } from '../../src/extractors/finalize.ts';
import {
  addLink,
  createRecord,
  detectCategory,
  setAdvertisementNumber,
  setDate,
  setFee,
} from '../../src/extractors/record.ts';
import {
  compareWithKnown,
  reconcile,
  recruitmentKey,
} from '../../src/services/deduplication.service.ts';
import { HealthService } from '../../src/services/health.service.ts';
import { parseRetryAfter } from '../../src/services/http.service.ts';
import { AppError } from '../../src/utils/errors.ts';
import { Limiter } from '../../src/utils/limiter.ts';
import { LruMap } from '../../src/utils/lru.ts';
import { setup } from '../helpers.ts';

const upsc = SOURCES.find((s) => s.id === 'upsc')!;
const secondary = SOURCES.find((s) => s.id === 'sarkariresult-com-cm')!;
const record = (source = upsc, key = 'k', title = 'Fixture') =>
  createRecord(source, 'results', `https://${source.hostname}/x/`, key, title);

afterEach(() => vi.useRealTimers());

describe('record rules', () => {
  it('flags impossible chronology', () => {
    const r = record();
    setDate(r, 'applicationStart', '10 May 2099');
    setDate(r, 'applicationEnd', '1 May 2099');
    expect(finalize(r, 0)!.verification).toMatchObject({
      status: 'NEEDS_REVIEW',
      warnings: [{ code: 'CHRONOLOGY' }],
    });
  });

  it('asks for a check of an unclear deadline, not of "Before exam"', () => {
    const r = record();
    setDate(r, 'admitCardDate', 'Before Exam');
    const announced = finalize(r, 0)!.verification;
    expect(announced.warnings[0]!.code).toBe('DATE_UNPARSED');
    expect(announced.status).toBe('DISCOVERED');
    setDate(r, 'applicationEnd', 'As per schedule');
    expect(finalize(r, 0)!.verification.status).toBe('NEEDS_REVIEW');
  });

  it('keeps every value once a field is in conflict', () => {
    const r = record();
    for (const raw of ['1 May 2099', '2 May 2099', '1 May 2099', '3 May 2099'])
      setDate(r, 'examDate', raw);
    expect(r.importantDates.examDate).toBeNull();
    expect(r.verification.conflicts[0]!.values.map((v) => v.raw)).toEqual([
      '1 May 2099',
      '2 May 2099',
      '3 May 2099',
    ]);
  });

  it('does not guess a fee with several amounts', () => {
    const r = record();
    setFee(r, 'general', '₹ 500 (Pre) ₹ 200 (Mains)');
    setFee(r, 'sc', 'Nil');
    expect(r.applicationFees.general).toMatchObject({
      amount: null,
      raw: '₹ 500 (Pre) ₹ 200 (Mains)',
    });
    expect(r.applicationFees.sc?.amount).toBe(0);
  });

  it('reads advertisement numbers but not dates or fractions of them', () => {
    const number = (raw: string) => {
      const r = record();
      setAdvertisementNumber(r, raw);
      return r.advertisementNumber;
    };
    expect(number('Advertisement No. - 5 - 2026')).toBe('05/2026');
    expect(number('dated 18/12/2026')).toBeNull();
    expect(number('01/2026 & 02/2026')).toBeNull();
  });

  it('puts only government hosts in official slots', () => {
    const r = record();
    addLink(r, 'applyOnline', 'Apply', 'https://gov.in.evil.example/');
    addLink(r, 'result', 'Result', 'https://notgov.in/');
    addLink(r, 'login', 'Login', 'https://portal.nic.in/');
    expect(r.importantLinks).toMatchObject({
      applyOnline: null,
      result: null,
      login: 'https://portal.nic.in/',
    });
    expect(r.importantLinks.other).toHaveLength(2);
  });

  it('detects a category only when the title is unambiguous', () => {
    expect(detectCategory('X Admit Card 2099')).toBe('admit_cards');
    expect(detectCategory('X Admit Card and Result 2099')).toBeNull();
    expect(detectCategory('X 2099')).toBeNull();
  });

  it('refuses a record that breaks the schema', () => {
    expect(finalize(record(upsc, 'k', '   '), 0)).toBeNull();
  });
});

describe('identity and change detection', () => {
  it('gives stable ids, distinct by key and category', () => {
    expect(record().id).toBe(record(upsc, 'k', 'Another title').id);
    expect(record().id).not.toBe(record(upsc, 'other').id);
    expect(record().id).not.toBe(
      createRecord(upsc, 'answer_keys', 'https://www.upsc.gov.in/x/', 'k', 'T').id,
    );
  });

  it('ignores retrieval time and notices changed facts', () => {
    const a = finalize(record(), 1000)!;
    const b = finalize(record(), 9000)!;
    const c = finalize(record(upsc, 'k', 'Changed'), 9000)!;
    expect(compareWithKnown(a, undefined)).toBe('NEW');
    expect(compareWithKnown(b, a)).toBe('UNCHANGED');
    expect(compareWithKnown(c, a)).toBe('UPDATED');
  });

  it('does not call a detail record updated when only its listing was read again', () => {
    const listing = finalize(record(), 0)!;
    const detail = { fingerprint: 'f'.repeat(64), listingFingerprint: listing.fingerprint };
    expect(compareWithKnown(listing, detail)).toBe('UNCHANGED');
  });

  it('pairs a secondary record with the official one and records disagreement on both', () => {
    const official = record();
    const copy = record(secondary);
    for (const r of [official, copy]) setAdvertisementNumber(r, '05/2099');
    copy.organization = 'Union Public Service Commission (UPSC)';
    official.totalVacancies = 7;
    copy.totalVacancies = 9;
    const [a, b] = [finalize(official, 0)!, finalize(copy, 0)!];
    expect(reconcile([a, b])).toEqual(new Map([[b.id, a.id]]));
    for (const r of [a, b]) {
      expect(r.verification.status).toBe('NEEDS_REVIEW');
      expect(r.verification.conflicts[0]!.values.map((v) => v.raw)).toEqual([
        'upsc: 7',
        'sarkariresult-com-cm: 9',
      ]);
    }
    expect([a.totalVacancies, b.totalVacancies]).toEqual([7, 9]);
  });

  it('never pairs when one advertisement covers several records, or on title alone', () => {
    const rows = [record(upsc, '1'), record(upsc, '2'), record(secondary, '3')];
    for (const r of rows) {
      r.organization = 'Union Public Service Commission';
      setAdvertisementNumber(r, '05/2099');
    }
    expect(reconcile(rows.map((r) => finalize(r, 0)!)).size).toBe(0);
    expect(reconcile([finalize(record(), 0)!, finalize(record(secondary), 0)!]).size).toBe(0);
  });
});

describe('health and limits', () => {
  it('opens the circuit after three failures and closes it later', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const health = new HealthService(setup().store);
    for (let i = 0; i < 3; i++) {
      await expect(health.assertCanFetch(upsc)).resolves.toBeUndefined();
      await health.failure('upsc', new AppError('SOURCE_UNAVAILABLE', 502, 'x'));
    }
    await expect(health.assertCanFetch(upsc)).rejects.toThrow(/paused/);
    vi.advanceTimersByTime(5 * 60_000 + 1);
    await expect(health.assertCanFetch(upsc)).resolves.toBeUndefined();
    await health.success('upsc');
    expect(await health.report(upsc, true)).toMatchObject({
      status: 'ACTIVE',
      consecutiveFailures: 0,
    });
  });

  it('parses both Retry-After forms with a one minute floor', () => {
    expect(parseRetryAfter('120')).toBe(120);
    expect(parseRetryAfter('1')).toBe(60);
    expect(parseRetryAfter(null)).toBe(60);
    expect(parseRetryAfter('garbage')).toBe(60);
    expect(
      parseRetryAfter('Thu, 01 Jan 2099 00:05:00 GMT', Date.parse('2099-01-01T00:00:00Z')),
    ).toBe(300);
  });

  it('bounds concurrency and queue length, and spaces starts', async () => {
    const limiter = new Limiter(1, 1, 40);
    let active = 0;
    let peak = 0;
    const starts: number[] = [];
    const task = async () => {
      starts.push(Date.now());
      peak = Math.max(peak, ++active);
      await new Promise((r) => setTimeout(r, 5));
      active--;
    };
    const runs = [limiter.run(task), limiter.run(task)];
    await expect(limiter.run(task)).rejects.toMatchObject({ code: 'SERVICE_BUSY' });
    await Promise.all(runs);
    expect(peak).toBe(1);
    expect(starts[1]! - starts[0]!).toBeGreaterThanOrEqual(35);
    await expect(limiter.run(() => Promise.reject(new Error('boom')))).rejects.toThrow('boom');
    await expect(limiter.run(() => Promise.resolve('free again'))).resolves.toBe('free again');
  });

  it('evicts the least recently used entry', () => {
    const lru = new LruMap<number>(2);
    lru.set('a', 1);
    lru.set('b', 2);
    lru.get('a');
    lru.set('c', 3);
    expect([lru.get('a'), lru.get('b'), lru.get('c'), lru.size]).toEqual([1, undefined, 3, 2]);
  });
});

describe('recruitmentKey', () => {
  const key = (title: string) => recruitmentKey({ title } as Parameters<typeof recruitmentKey>[0]);
  it('is the same for every stage and wording of one recruitment', () => {
    const titles = [
      'UPSSSC Junior Assistant Online Form 2026',
      'UPSSSC Junior Assistant Recruitment 2026: Apply Online for 1,170 Posts',
      'UPSSSC Junior Assistant Admit Card 2026',
      'Junior Assistant UPSSSC Answer Key 2026',
    ];
    expect(new Set(titles.map(key))).toEqual(new Set(['2026 assistant junior upsssc']));
  });
  it.each([
    ['SSC CGL Result 2026', 'SSC CGL Result 2025'],
    ['SSC CGL Pre Result 2026', 'SSC CGL Mains Result 2026'],
    ['SSC CGL Result 2026', 'SSC CHSL Result 2026'],
    ['IBPS Clerk Phase I Result 2026', 'IBPS Clerk Phase II Result 2026'],
  ])('tells %s from %s', (a, b) => {
    expect(key(a)).not.toBe(key(b));
  });
  it('is null when a title says too little', () => {
    for (const title of ['Admit Card 2026', 'Bihar Result 2026', 'SSC CGL Result'])
      expect(key(title)).toBeNull();
  });
});
