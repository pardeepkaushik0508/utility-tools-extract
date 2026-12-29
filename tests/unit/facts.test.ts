import { describe, expect, it } from 'vitest';
import { SOURCES } from '../../src/config/sources.ts';
import {
  applyFacts,
  pageText,
  type FACT_FIELDS,
  type PageFacts,
} from '../../src/extractors/facts.extractor.ts';
import { finalize } from '../../src/extractors/finalize.ts';
import { parseMarkup } from '../../src/extractors/html.ts';
import { addLink, createRecord, setDate, setFee } from '../../src/extractors/record.ts';

const upsc = SOURCES.find((s) => s.id === 'upsc')!;
const URL_ = 'https://www.upsc.gov.in/active-examinations/x/';
const text = pageText(
  parseMarkup(`<main><table><tr><td>Fee for General</td><td>Rs 100</td></tr>
    <tr><td>Fee for SC</td><td>Nil</td></tr></table>
    <ul><li>Minimum age: 21 years</li><li>Maximum age: 32 years</li><li>Total posts: 1,056</li>
    <li>Stage one: Written test</li><li>Stage two: Interview</li><li>Degree needed: Any graduate</li>
    <li>Exam on 5 May 2099 (tentative)</li><li>Notice No. 05/2099-CSP</li></ul>
    <p>Apply here: <a href="https://upsconline.nic.in/apply">Apply</a>
    <a href="https://portal.example/apply">Mirror</a></p></main><footer>Salary: 1</footer>`),
  URL_,
);
const record = () => createRecord(upsc, 'recruitment', URL_, 'k', 'Fixture');
const fact = (field: (typeof FACT_FIELDS)[number], value: string, quote: string) => ({
  field,
  value,
  quote,
});
const apply = (r: ReturnType<typeof record>, ...facts: PageFacts['facts']) => {
  applyFacts(r, { category: 'recruitment', facts }, text);
  return r;
};

describe('facts pointed out by a model', () => {
  it('do not overrule the list a notice stands in', () => {
    const list = createRecord(upsc, 'merit_lists', URL_, 'k', 'Selection list - Lineman');
    addLink(list, 'notificationPdf', 'List', 'https://www.upsc.gov.in/uploads/2099/01/list.pdf');
    list.extraction.level = 'DETAIL';
    list.listingFingerprint = 'a'.repeat(64);
    apply(list);
    expect(list.detectedCategory).toBe('recruitment');
    expect(finalize(list, 0)!.verification).toMatchObject({
      status: 'PENDING_VERIFICATION',
      warnings: [],
    });
  });

  it('are read by code from the quoted text, for every kind of field', () => {
    const r = apply(
      record(),
      fact('fee.general', 'Rs 100', 'Fee for General | Rs 100'),
      fact('fee.sc', 'Nil', 'Fee for SC | Nil'),
      fact('minimumAge', '21', 'Minimum age: 21 years'),
      fact('maximumAge', '32', 'Maximum age: 32 years'),
      fact('totalVacancies', '1,056', 'Total posts: 1,056'),
      fact('selectionProcess', 'Written test', 'Stage one: Written test'),
      fact('selectionProcess', 'Interview', 'Stage two: Interview'),
      fact('qualification', 'Any graduate', 'Degree needed: Any graduate'),
      fact('date.examDate', '5 May 2099', 'Exam on 5 May 2099 (tentative)'),
      fact('advertisementNumber', '05/2099', 'Notice No. 05/2099-CSP'),
      fact(
        'link.applyOnline',
        'https://upsconline.nic.in/apply',
        'Apply [https://upsconline.nic.in/apply]',
      ),
    );
    expect(r).toMatchObject({
      applicationFees: { general: { amount: 100 }, sc: { amount: 0 } },
      ageLimit: { minimum: 21, maximum: 32 },
      totalVacancies: 1056,
      selectionProcess: ['Written test', 'Interview'],
      qualification: [{ post: null, requirement: 'Any graduate' }],
      importantDates: { examDate: { date: '2099-05-05', tentative: true } },
      advertisementNumber: '05/2099',
      importantLinks: { applyOnline: 'https://upsconline.nic.in/apply' },
    });
    expect(finalize(r, 0)!.verification.status).toBe('NEEDS_REVIEW');
  });

  it('are dropped when unsupported, unlabelled, unofficial or not in the main text', () => {
    const r = apply(
      record(),
      fact('minimumAge', '18', 'Minimum age: 21 years'),
      fact('totalVacancies', '1,056', '1,056'),
      fact('totalVacancies', '32 years', 'Maximum age: 32 years'),
      fact('salary', '1', 'Salary: 1'),
      fact(
        'link.applyOnline',
        'https://portal.example/apply',
        'Mirror [https://portal.example/apply]',
      ),
    );
    expect(r).toMatchObject({
      totalVacancies: null,
      salary: null,
      ageLimit: { minimum: null },
      importantLinks: { applyOnline: null },
    });
    expect(r.verification.evidence).toEqual([]);
  });

  it('never replace a value already read; a disagreement is recorded for review', () => {
    const r = record();
    setDate(r, 'examDate', '6 May 2099');
    setFee(r, 'general', 'Rs 200');
    r.totalVacancies = 9;
    apply(
      r,
      fact('date.examDate', '5 May 2099', 'Exam on 5 May 2099 (tentative)'),
      fact('fee.general', 'Rs 100', 'Fee for General | Rs 100'),
      fact('totalVacancies', '1,056', 'Total posts: 1,056'),
    );
    expect(r.importantDates.examDate?.date).toBe('2099-05-06');
    expect(r.applicationFees.general?.amount).toBe(200);
    expect(r.totalVacancies).toBe(9);
    expect(r.verification.conflicts.map((c) => c.field)).toEqual([
      'importantDates.examDate',
      'applicationFees.general',
      'totalVacancies',
    ]);
    expect(finalize(r, 0)!.verification.status).toBe('NEEDS_REVIEW');
  });
});
