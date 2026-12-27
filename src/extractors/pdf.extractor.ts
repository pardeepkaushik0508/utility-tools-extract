import { Worker } from 'node:worker_threads';
import type { Notification } from '../validators/notification.schema.ts';
import { parseDate } from './date.extractor.ts';
import {
  applyAges,
  applyDateLabel,
  applyFee,
  applyVacancyTable,
  isVacancyColumn,
} from './detail.extractor.ts';
import { applyFacts, type PageFacts } from './facts.extractor.ts';
import { clean, isOfficialUrl, resolveUrl } from './html.ts';
import { addConflict, addEvidence, addLink, addWarning, setAdvertisementNumber } from './record.ts';

export interface PdfText {
  /** One entry per page; lines are separated by line breaks and columns by " | ". */
  pages: string[];
  /** The document has more pages than the limit. */
  truncated: boolean;
  problem: 'NO_TEXT' | 'ENCRYPTED' | 'DAMAGED' | 'LIMIT_EXCEEDED' | null;
}
interface Limits {
  maxPages: number;
  timeoutMs: number;
  memoryMb: number;
}

const WORKER = new URL(
  import.meta.url.endsWith('.ts') ? './pdf.worker.ts' : './pdf.worker.js',
  import.meta.url,
);

/** Reads the text layer. Unreadable documents are reported as such; this never throws for them. */
export function readPdf(bytes: Uint8Array, limits: Limits): Promise<PdfText> {
  return new Promise((resolve) => {
    const worker = new Worker(WORKER, {
      workerData: { bytes, maxPages: limits.maxPages },
      resourceLimits: { maxOldGenerationSizeMb: limits.memoryMb },
      env: {}, // The parser has no business with the service's secrets.
      stdout: true,
      stderr: true,
    });
    const finish = (result: PdfText) => {
      clearTimeout(timer);
      resolve(result);
      void worker.terminate();
    };
    const exceeded = () => finish({ pages: [], truncated: false, problem: 'LIMIT_EXCEEDED' });
    const timer = setTimeout(exceeded, limits.timeoutMs);
    worker.once('message', finish);
    worker.once('error', exceeded);
    worker.once('exit', exceeded);
  });
}

export const pdfText = (pdf: PdfText) => pdf.pages.join('\n');

const DATE = String.raw`\d{1,2}(?:st|nd|rd|th)?[\s./-]+(?:\d{1,2}|[a-z]{3,9})[\s.,/-]+\d{4}\b`;
const LABELLED_DATE = new RegExp(String.raw`^(.{4,80}?)[\s:|–-]+(?:is\s+)?(${DATE}.*)$`, 'i');
/** Sentences state conditions, not facts: "candidates must apply before the closing date 1 May". */
const PROSE = /\b(?:must|shall|should|will|would|may|if|who|which|before|after|during|than)\b/i;
const LABELLED = /^([^:|]{2,60}?)\s*[:|]\s*(.+)$/;
const TOTAL =
  /^total\s+(?:(?:no\.?|number)\s+of\s+)?(?:posts?|vacanc(?:y|ies))\s*[:|–-]?\s*(\d[\d,]*)$/i;
const AGE_RANGE = /\bage\b.{0,60}?\b(\d{2})\s*(?:to|and|-|–)\s*(\d{2})\s*years?\b/i;
const FEE_HEADING = /\b(?:application|examination|registration)\s+fees?\b/i;
const FEE_LINES = 12;
const SINGLE = {
  salary: /^(?:salary|pay scale|scale of pay)$/i,
  payLevel: /^(?:pay level|level in (?:the )?pay matrix)$/i,
  jobLocation: /^(?:job location|place of posting)$/i,
} as const;
const QUALIFICATION = /^(?:essential |minimum |educational )*qualifications?(?: required)?$/i;
const SELECTION = /^(?:mode of selection|selection process|scheme of selection)$/i;

/** Runs `work` with evidence and conflicts attributed to one page of the document. */
function onPage(record: Notification, url: string, page: number, work: () => void): void {
  const { url: original } = record.source;
  record.source.url = `${url}#page=${page}`;
  try {
    work();
  } finally {
    record.source.url = original;
  }
}

function applyTable(record: Notification, lines: string[]): void {
  for (let i = 0; i < lines.length; i++) {
    const header = lines[i]!.split(' | ').map((c) => clean(c).toLowerCase());
    if (header.length < 3 || !/\b(?:post|name)\b/.test(header[0]!)) continue;
    // Wrapped headings would shift the numbers, so every other column has to be a known one.
    if (!header.slice(1).every(isVacancyColumn)) continue;
    const rows: string[][] = [];
    while (++i < lines.length) {
      const cells = lines[i]!.split(' | ').map((c) => clean(c));
      if (cells.length !== header.length || !cells.slice(1).every((c) => /^\d[\d,]*$/.test(c)))
        break;
      rows.push(cells);
    }
    applyVacancyTable(record, header, rows);
    i--;
  }
}

/**
 * Adds what the document states in labelled lines and simple tables. Values that contradict the ones
 * already read become conflicts; anything in running text is left to the AI step or a person.
 */
export function applyPdf(
  record: Notification,
  url: string,
  pdf: PdfText,
  facts: PageFacts | null,
): void {
  if (pdf.problem) {
    record.extraction.pdf = 'UNREADABLE';
    addWarning(
      record,
      'PDF_UNREADABLE',
      'importantLinks.notificationPdf',
      `The official document could not be read (${pdf.problem}); open it to see the details.`,
    );
    return;
  }
  record.extraction.pdf = 'READ';
  if (pdf.truncated) {
    addWarning(
      record,
      'PDF_TRUNCATED',
      'importantLinks.notificationPdf',
      `Only the first ${pdf.pages.length} pages of the official document were read.`,
    );
  }
  const hadVacancies = record.vacancies.length > 0;
  const hadAges =
    record.ageLimit.criteria.length > 0 ||
    record.ageLimit.minimum !== null ||
    record.ageLimit.maximum !== null;
  const hadQualification = record.qualification.length > 0;
  const hadSelection = record.selectionProcess.length > 0;
  const ages: { page: number; line: string }[] = [];
  const ranges = new Map<string, { page: number; line: string }>();
  let feeLines = 0;

  pdf.pages.forEach((text, index) => {
    const page = index + 1;
    const lines = text.split('\n').map((l) => clean(l, Infinity));
    onPage(record, url, page, () => {
      for (const line of lines) {
        const dated = LABELLED_DATE.exec(line);
        if (dated && !PROSE.test(dated[1]!) && parseDate(dated[2]!)?.date)
          applyDateLabel(record, dated[1]!, dated[2]!);

        const total = TOTAL.exec(line);
        if (total) {
          const n = Number(total[1]!.replaceAll(',', ''));
          if (record.totalVacancies === null) record.totalVacancies = n;
          else if (record.totalVacancies !== n)
            addConflict(record, 'totalVacancies', [`Listing: ${record.totalVacancies}`, line]);
          addEvidence(record, 'totalVacancies', line);
        }

        if (/^(?:minimum|maximum) age\b/i.test(line)) ages.push({ page, line });
        else {
          const range = AGE_RANGE.exec(line);
          if (range) ranges.set(`${range[1]}-${range[2]}`, { page, line });
        }

        const [, label, value] = LABELLED.exec(line) ?? [];
        if (FEE_HEADING.test(line)) feeLines = FEE_LINES;
        else if (feeLines > 0) {
          feeLines--;
          if (label && value && /(?:₹|\brs\b|\binr\b|^nil|^no fee|exempt)/i.test(value))
            applyFee(record, label, value);
        }
        if (!label || !value) continue;
        for (const [field, re] of Object.entries(SINGLE) as [keyof typeof SINGLE, RegExp][]) {
          if (!re.test(label)) continue;
          const current = record[field];
          if (current && current !== clean(value)) addConflict(record, field, [current, value]);
          record[field] ??= clean(value);
          addEvidence(record, field, line);
        }
        if (QUALIFICATION.test(label) && !hadQualification) {
          record.qualification.push({ post: null, requirement: clean(value) });
          addEvidence(record, 'qualification', line);
        }
        if (SELECTION.test(label) && !hadSelection) {
          record.selectionProcess.push(clean(value));
          addEvidence(record, 'selectionProcess', line);
        }
        if (
          /^(?:advt|advertisement)\.? (?:no|number)\.?$/i.test(label) &&
          !record.advertisementNumber
        )
          setAdvertisementNumber(record, value);
        if (/^(?:apply online|online application|application portal)\b/i.test(label)) {
          const link = resolveUrl(/https:\/\/[^\s|)\]]+/i.exec(value)?.[0], url);
          if (link && isOfficialUrl(link) && !record.importantLinks.applyOnline)
            addLink(record, 'applyOnline', label, link);
        }
      }
      if (!hadVacancies) applyTable(record, lines);
      // Quotes are looked up page by page, so each fact is credited to the page that states it.
      if (facts) applyFacts(record, facts, text);
    });
  });

  if (hadAges) return;
  if (ages.length) {
    onPage(record, url, ages[0]!.page, () =>
      applyAges(
        record,
        ages.map((a) => a.line.replace(/^(minimum|maximum) age\s*[:|–-]?\s*/i, '$1 age: ')),
      ),
    );
  } else if (ranges.size === 1) {
    const [[range, { page, line }]] = [...ranges] as [[string, { page: number; line: string }]];
    const [minimum, maximum] = range.split('-').map(Number) as [number, number];
    if (minimum > maximum) return;
    Object.assign(record.ageLimit, { minimum, maximum });
    onPage(record, url, page, () => addEvidence(record, 'ageLimit', line));
  } else if (ranges.size > 1) {
    addWarning(record, 'AGE_VARIES', 'ageLimit', 'The document states several age limits; see it.');
  }
}
