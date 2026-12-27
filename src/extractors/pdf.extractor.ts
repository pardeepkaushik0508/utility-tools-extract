import { copyFile, mkdtemp } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import type { Notification } from '../validators/notification.schema.ts';
import { parseDate } from './date.extractor.ts';
import {
  applyAges,
  applyDateLabel,
  applyFee,
  applyVacancyTable,
  FEE_COLUMN,
  isVacancyColumn,
} from './detail.extractor.ts';
import { applyFacts, type PageFacts } from './facts.extractor.ts';
import { asciiDigits, english } from './hindi.ts';
import { clean, isOfficialUrl, resolveUrl } from './html.ts';
import { addConflict, addEvidence, addLink, addWarning, setAdvertisementNumber } from './record.ts';

export interface PdfText {
  /** One entry per page; lines are separated by line breaks and columns by " | ". */
  pages: string[];
  /** The document has more pages than the limit. */
  truncated: boolean;
  problem: 'NO_TEXT' | 'ENCRYPTED' | 'DAMAGED' | 'LIMIT_EXCEEDED' | null;
  /** Numbers of the pages read from their picture, where single digits can be wrong. */
  ocr?: number[];
  /** Numbers of the pages without usable text that were not recognised either. */
  unread?: number[];
}
interface Limits {
  maxPages: number;
  timeoutMs: number;
  memoryMb: number;
  ocrPages: number;
  ocrTimeoutMs: number;
}

const WORKER = new URL(
  import.meta.url.endsWith('.ts') ? './pdf.worker.ts' : './pdf.worker.js',
  import.meta.url,
);

/** The recognition library loads its languages from one directory; they are installed in two. */
async function prepareLanguages(): Promise<string> {
  const { resolve } = createRequire(import.meta.url);
  const dir = await mkdtemp(join(tmpdir(), 'ocr-'));
  for (const code of ['eng', 'hin']) {
    const file = `${code}.traineddata.gz`;
    await copyFile(resolve(`@tesseract.js-data/${code}/4.0.0_best_int/${file}`), join(dir, file));
  }
  return dir;
}
let languages: Promise<string> | undefined;

/** Reads the document. Unreadable ones are reported as such; this never throws for them. */
export async function readPdf(bytes: Uint8Array, limits: Limits): Promise<PdfText> {
  let { ocrPages } = limits;
  const languageDir =
    ocrPages && (await (languages ??= prepareLanguages()).catch(() => (languages = undefined)));
  if (!languageDir) ocrPages = 0;
  return new Promise((resolve) => {
    const worker = new Worker(WORKER, {
      workerData: { bytes, maxPages: limits.maxPages, ocrPages, languageDir },
      resourceLimits: { maxOldGenerationSizeMb: limits.memoryMb },
      env: {}, // The parser has no business with the service's secrets.
      stdout: true,
      stderr: true,
    });
    let known: PdfText = { pages: [], truncated: false, problem: 'LIMIT_EXCEEDED' };
    const finish = () => {
      clearTimeout(timer);
      resolve(known);
      void worker.terminate();
    };
    let timer = setTimeout(finish, limits.timeoutMs);
    worker.on('message', ({ result, more }: { result: PdfText; more: boolean }) => {
      known = result;
      if (!more) return finish();
      clearTimeout(timer);
      timer = setTimeout(finish, limits.ocrTimeoutMs);
    });
    worker.once('error', finish);
    worker.once('exit', finish);
  });
}

export const pdfText = (pdf: PdfText) => pdf.pages.join('\n');

const DATE = String.raw`\d{1,2}(?:st|nd|rd|th)?[\s./-]+(?:\d{1,2}|[\p{L}\p{M}]{2,10})[\s.,/-]+\d{4}\b`;
const LABELLED_DATE = new RegExp(String.raw`^(.{4,80}?)[\s:|–-]+(?:is\s+)?(${DATE}.*)$`, 'iu');
/** Sentences state conditions, not facts: "candidates must apply before the closing date 1 May". */
const PROSE = /\b(?:must|shall|should|will|would|may|if|who|which|before|after|during|than)\b/i;
const LABELLED = /^([^:|]{2,60}?)\s*[:|]\s*(?:\|\s*)?(.+)$/;
const TOTAL =
  /^total\s+(?:(?:no\.?|number)\s+of\s+)?(?:posts?|vacanc(?:y|ies))\s*[:|–-]?\s*(\d[\d,]*)$/i;
const AGE_RANGE = /\bage\b.{0,60}?\b(\d{2})\s*(?:to|and|-|–)\s*(\d{2})\s*years?\b/i;
const AGE_LABEL = /^(?:upper |maximum )?age(?: limit)?$/i;
const AGE_MAXIMUM =
  /^(?:should )?(?:not (?:be )?(?:exceeding|exceed|more than|above)|up ?to|below|under|maximum)\s+(\d{2}\s*years?\b.*)$/i;
const FEE_HEADING = /\b(?:application|examination|registration)\s+fees?\b/i;
const FEE_LINES = 12;
const FEE_CELL = /^(?:(?:rs\.?|₹)\s*)?\d[\d,]*(?:\s*\/-)?$|^nil$|^exempt(?:ed)?$/i;
const SINGLE = {
  salary: /^(?:salary|pay scale|scale of pay)$/i,
  payLevel: /^(?:pay level|level of pay|level in (?:the )?pay matrix)$/i,
  jobLocation: /^(?:job location|place of posting)$/i,
} as const;
const QUALIFICATION = /^(?:essential |minimum |educational )*qualifications?(?: required)?$/i;
const SELECTION = /^(?:mode of selection|selection process|scheme of selection)$/i;

/** The sentence that names the closing date, wherever its lines are broken. */
const CLOSING_SENTENCE = new RegExp(
  String.raw`\blast date (?:for|of) (?:online )?(?:submi\w+|receipt|receiving|filling|applying)\b(?![^.]{0,90}\b(?:fees?|payment|print\w*|hard cop\w+|correction|edit\w*|modif\w+|documents?)\b)[^.;:]{0,100}?\bis:? (${DATE})`,
  'iu',
);
const WINDOW_SENTENCE = new RegExp(
  String.raw`\b(?:online )?applications? [^.;:]{0,90}?\bfrom (${DATE}) (?:to|till|until|up to) (${DATE})`,
  'iu',
);
const APPLY_AT = /\bappl(?:y|ications?)\b[^.]{0,120}?(https:\/\/[^\s|)\]]+)/i;
const RELAXATION = /\bage relaxation\b.{0,300}?\d+ years.{0,250}?\.(?= [A-Z(]|$)/i;

/** One numbered post of an advertisement that describes each post in a block of its own. */
interface PostBlock {
  page: number;
  post: string;
  count: { page: number; line: string; total: number } | null;
  breakdown: { page: number; text: string } | null;
  pay: { page: number; value: string; line: string } | null;
  requirement: { page: number; value: string } | null;
}
const POST_NAME = /^(?:\d{1,2}[.)]\s*(?:\|\s*)?)?name of (?:the )?posts?\s*[:|–-]\s*([^|]+)$/i;
/** "Driver – 52 posts" */
const COUNT_IN_NAME = /^(.+?)\s*[–-]\s*(\d[\d,]*)\s*(?:posts?|पद)$/i;
const POST_COUNT =
  /^(?:total )?(?:number|no\.?) of (?:posts?|vacanc\w+)\s*[:|–-]?\s*\|?\s*(\d[\d,]*)\b/i;
const BREAKDOWN = /\b(UR|GEN|OBC|EWS|SC|ST)\s*[-–:=]\s*(\d+)/gi;
const ESSENTIAL =
  /^(?:educational (?:and other )?(?:\| )?)?essential(?: qualifications?)?\s*[:|]\s*\|?\s*(.*)$/i;
/** The end of a label in the left column, printed beside the text it belongs to. */
const QUALIFICATION_MARGIN = /^(?:and other )?qualifications? \| /i;
const BLOCK_LABEL =
  /^(?:desirable|level of pay|pay (?:level|scale)|scale of pay|salary|age\b|name of|number of|no\. of|\(\d+\) the\b)/i;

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

interface Line {
  page: number;
  text: string;
  /** First or last on its page, where page numbers and running titles are. */
  edge: boolean;
}

const cellsOf = (line: string) => line.split(' | ').map((c) => clean(c));
const isCount = (cell: string) => /^\d[\d,]*$/.test(cell);
/** Sub-counts that are part of the others; adding them would count people twice. */
const HORIZONTAL = /^(?:ph|pwb?d|ex\.?-?\s?s(?:er\w*|m)|esm|female|women|sports?)$/;

/** Reads "Post | UR | SC | Total" tables, also when they continue on the next page. */
function applyTables(record: Notification, url: string, lines: Line[]): void {
  for (let i = 0; i < lines.length; i++) {
    const title = lines[i]!.text;
    let header = cellsOf(english(title).toLowerCase());
    const numbered = /^(?:s|sr|sl)\.?\s*(?:no|n)?\.?$/.test(header[0]!);
    if (numbered) header = header.slice(1);
    if (header.length < 3 || !/\b(?:post|name)\b/.test(header[0]!)) continue;
    // Wrapped headings would shift the numbers, so every other column has to be a known one.
    if (!header.slice(1).every((h) => isVacancyColumn(h) || HORIZONTAL.test(h))) continue;
    const used = header.map((h) => !HORIZONTAL.test(h));
    const kept = header.filter((_, n) => used[n]);

    const rows: { page: number; cells: string[] }[] = [];
    let words: string[] = [];
    let stated: { page: number; line: string; total: number } | null = null;
    let incomplete = false;
    while (++i < lines.length) {
      const { page, text, edge } = lines[i]!;
      if (
        text === title ||
        (edge && /^(?:page\s*)?[-–]?\s*\d{1,3}\s*[-–]?(?:\s*(?:of|\/)\s*\d+)?$/i.test(text))
      )
        continue;
      let cells = cellsOf(text);
      if (numbered && cells.length > 1 && /^\d{1,3}\.?$/.test(cells[0]!)) cells = cells.slice(1);
      const complete = cells.length === header.length && !isCount(cells[0]!);
      const nameAbove = cells.length === header.length - 1 && words.length > 0;
      if ((complete || nameAbove) && cells.slice(complete ? 1 : 0).every(isCount)) {
        if (nameAbove) cells = [words.join(' '), ...cells];
        else if (rows.length && /^[(\p{Ll}]/u.test(words[0] ?? ''))
          rows.at(-1)!.cells[0] += ` ${words.join(' ')}`;
        words = [];
        cells = cells.filter((_, n) => used[n]);
        const total = kept.findIndex((h) => /total|posts?$|vacanc/.test(h) && h !== kept[0]);
        if (/^(?:grand )?total\b/i.test(english(cells[0]!))) {
          if (total > 0)
            stated = { page, line: text, total: Number(cells[total]!.replaceAll(',', '')) };
          break;
        }
        rows.push({ page, cells });
        continue;
      }
      if (cells.length === 1 && text.length < 80 && words.length < 3) {
        words.push(text);
        continue;
      }
      // Numbers in a shape that was not understood: rows are missing, and nobody would notice.
      incomplete = cells.length > 2 && cells.filter(isCount).length > 1;
      break;
    }
    for (const { page, cells } of rows)
      onPage(record, url, page, () => applyVacancyTable(record, kept, [cells]));
    if (incomplete && rows.length)
      addWarning(
        record,
        'TABLE_INCOMPLETE',
        'vacancies',
        'Some rows of the vacancy table could not be read; compare it with the official document.',
      );
    if (stated) {
      const { page, line, total } = stated;
      onPage(record, url, page, () => setTotal(record, total, line));
    }
    i--;
  }
}

function setTotal(record: Notification, n: number, line: string): void {
  if (record.totalVacancies === null) record.totalVacancies = n;
  else if (record.totalVacancies !== n)
    addConflict(record, 'totalVacancies', [`Listing: ${record.totalVacancies}`, line]);
  addEvidence(record, 'totalVacancies', line);
}

/** Splits a document into its posts, where it gives "Name of post: …" once for each of them. */
function readPosts(lines: Line[]): PostBlock[] {
  const posts: PostBlock[] = [];
  let post: PostBlock | undefined;
  let categories: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const { page, text } = lines[i]!;
    const known = english(text);
    if (
      POST_NAME.test(known) &&
      !/^(?:number|no\.?|ur|total)\b/i.test(POST_NAME.exec(known)![1]!)
    ) {
      const full = clean(
        text.replace(/^\d{1,2}[.)]\s*(?:\|\s*)?/, '').replace(/^[^:|–-]*[:|–-]\s*/, ''),
      );
      const [, name = full, total] = COUNT_IN_NAME.exec(full) ?? [];
      const count = total ? { page, line: text, total: Number(total.replaceAll(',', '')) } : null;
      categories = [];
      post = { page, post: name, count, breakdown: null, pay: null, requirement: null };
      posts.push(post);
      continue;
    }
    if (!post) continue;
    const count = POST_COUNT.exec(known);
    if (count) {
      post.count ??= { page, line: text, total: Number(count[1]!.replaceAll(',', '')) };
      // The brackets can end on the next line.
      const full = [text, lines[i + 1]?.text ?? ''].join(' ');
      const inside = /^[^(]*\(([^)]*)\)/.exec(full)?.[1];
      if (inside && english(inside).match(BREAKDOWN)) post.breakdown ??= { page, text: inside };
    }
    // The post's share of each department, closed by "Total | all | UR | ST | …".
    const cells = cellsOf(known);
    if (cells.length > 2 && cells.every((c) => /^(?:ur|gen|obc|ews|sc|st)$/i.test(c)))
      categories = cells;
    else if (/^total$/i.test(cells[0]!) && categories.length === cells.length - 2) {
      const [total, ...parts] = cells.slice(1);
      if (cells.slice(1).every(isCount) && Number(total) === post.count?.total)
        post.breakdown ??= { page, text: parts.map((n, c) => `${categories[c]!}-${n}`).join(', ') };
    }
    const [, label, value] = LABELLED.exec(text) ?? [];
    if (label && value && /\d/.test(value)) {
      const key = english(label);
      if (SINGLE.payLevel.test(key) || SINGLE.salary.test(key))
        post.pay ??= { page, value: clean(value), line: text };
    }
    const essential = ESSENTIAL.exec(text);
    if (essential && !post.requirement) {
      const parts = [essential[1]!];
      for (let n = i + 1; n < lines.length && n < i + 25; n++) {
        const next = lines[n]!.text;
        if (BLOCK_LABEL.test(next)) break;
        if (!(lines[n]!.edge && isCount(next))) parts.push(next.replace(QUALIFICATION_MARGIN, ''));
      }
      const whole = clean(parts.join(' '));
      if (/\p{L}{3}/u.test(whole)) post.requirement = { page, value: whole };
    }
  }
  return posts;
}

function applyPosts(record: Notification, url: string, posts: PostBlock[]): void {
  const several = posts.length > 1;
  if (!record.vacancies.length && posts.every((p) => p.count)) {
    for (const { post, count, breakdown } of posts) {
      const parts: Record<string, number> = {};
      for (const [, name, n] of english(breakdown?.text ?? '').matchAll(BREAKDOWN))
        parts[name!.toLowerCase().replace(/^gen$/, 'ur')] = Number(n);
      const { ur = null, obc = null, ews = null, sc = null, st = null } = parts;
      onPage(record, url, count!.page, () => {
        const row = { post, total: count!.total, general: ur, obc, ews, sc, st, other: [] };
        record.vacancies.push(row);
        addEvidence(record, 'vacancies', `${post}: ${count!.line}`);
        const sum = Object.values(parts).reduce((a, b) => a + b, 0);
        if (breakdown && sum !== count!.total)
          addConflict(record, 'vacancies', [
            `${post} total: ${count!.total}`,
            `${post} category sum: ${sum}`,
          ]);
      });
    }
  }
  const payField = 'payLevel';
  for (const { post, pay } of posts) {
    if (!pay || (record[payField] && !several)) continue;
    const text = several ? `${post}: ${pay.value}` : pay.value;
    record[payField] = clean(record[payField] ? `${record[payField]}; ${text}` : text);
    onPage(record, url, pay.page, () => addEvidence(record, payField, pay.line));
  }
  if (!record.qualification.length)
    for (const { post, requirement } of posts) {
      if (!requirement) continue;
      record.qualification.push({ post, requirement: requirement.value });
      onPage(record, url, requirement.page, () =>
        addEvidence(record, 'qualification', requirement.value),
      );
    }
}

/** Facts that are stated in a sentence, which can run over several lines. */
function applySentences(record: Notification, lines: string[]): void {
  const text = english(clean(lines.join(' '), Infinity));
  const closing = CLOSING_SENTENCE.exec(text)?.[1];
  if (closing) applyDateLabel(record, 'Last date for application', closing);
  const [, from, to] = WINDOW_SENTENCE.exec(text) ?? [];
  if (from && to) {
    applyDateLabel(record, 'Application start date', from);
    applyDateLabel(record, 'Last date for application', to);
  }
  const link = resolveUrl(APPLY_AT.exec(text)?.[1]?.replace(/[.,;]+$/, ''), record.source.url);
  if (link && isOfficialUrl(link) && !record.importantLinks.applyOnline)
    addLink(record, 'applyOnline', 'Apply online', link);
  const relaxation = RELAXATION.exec(text)?.[0];
  if (relaxation && !record.ageLimit.relaxation) {
    record.ageLimit.relaxation = clean(relaxation);
    addEvidence(record, 'ageLimit.relaxation', relaxation);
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
  if (pdf.ocr?.length)
    addWarning(
      record,
      'PDF_OCR',
      'importantLinks.notificationPdf',
      `Pages ${pdf.ocr.join(', ')} are pictures that were read by text recognition; compare every number.`,
    );
  if (pdf.unread?.length)
    addWarning(
      record,
      'PDF_PAGES_UNREAD',
      'importantLinks.notificationPdf',
      `Pages ${pdf.unread.join(', ')} have no readable text; they can be pictures.`,
    );
  const all = pdf.pages.map((text) => text.split('\n').map((l) => asciiDigits(clean(l, Infinity))));
  const lines: Line[] = all.flatMap((page, index) =>
    page.map((text, n) => ({ page: index + 1, text, edge: n === 0 || n === page.length - 1 })),
  );
  const posts = readPosts(lines);
  const hadVacancies = record.vacancies.length > 0;
  const hadAges =
    record.ageLimit.criteria.length > 0 ||
    record.ageLimit.minimum !== null ||
    record.ageLimit.maximum !== null;
  const hadQualification = record.qualification.length > 0;
  const hadSelection = record.selectionProcess.length > 0;
  const ages: { page: number; line: string; raw: string }[] = [];
  const ranges = new Map<string, { page: number; line: string }>();
  let feeLines = 0;

  let feeHeader: string[] = [];

  all.forEach((texts, index) => {
    const page = index + 1;
    onPage(record, url, page, () => {
      for (const line of texts) {
        const known = english(line);
        const dated = LABELLED_DATE.exec(line);
        if (dated && !PROSE.test(dated[1]!) && parseDate(dated[2]!)?.date)
          applyDateLabel(record, dated[1]!, dated[2]!);

        const total = TOTAL.exec(known);
        if (total) setTotal(record, Number(total[1]!.replaceAll(',', '')), line);

        if (/^(?:minimum|maximum) age\b/i.test(known)) ages.push({ page, line: known, raw: line });
        else {
          const range = AGE_RANGE.exec(known);
          if (range) ranges.set(`${range[1]}-${range[2]}`, { page, line });
        }

        const [, rawLabel, value] = LABELLED.exec(line) ?? [];
        const label = rawLabel && english(rawLabel);
        const limit = label && AGE_LABEL.test(label) && AGE_MAXIMUM.exec(english(value!));
        if (limit) ages.push({ page, line: `Maximum age: ${limit[1]}`, raw: line });
        if (FEE_HEADING.test(known)) feeLines = FEE_LINES;
        else if (feeLines > 0) {
          feeLines--;
          const cells = cellsOf(line);
          if (cells.length > 1 && cells.every((c) => FEE_COLUMN.test(english(c).toLowerCase())))
            feeHeader = cells;
          else if (
            feeHeader.length &&
            // The pay level the row is for can stand in front.
            [0, 1].includes(cells.length - feeHeader.length) &&
            cells.slice(-feeHeader.length).every((c) => FEE_CELL.test(english(c)))
          )
            cells
              .slice(-feeHeader.length)
              .forEach((cell, n) => applyFee(record, feeHeader[n]!, cell));
          else if (
            label &&
            value &&
            /(?:₹|\brs\b|\binr\b|^nil|^no fee|exempt)/i.test(english(value))
          )
            applyFee(record, rawLabel, value);
        }
        if (!label || !value) continue;
        for (const [field, re] of Object.entries(SINGLE) as [keyof typeof SINGLE, RegExp][]) {
          // With several posts, each block states its own.
          if (!re.test(label) || (posts.length > 0 && field !== 'jobLocation')) continue;
          const current = record[field];
          if (current && current !== clean(value)) addConflict(record, field, [current, value]);
          record[field] ??= clean(value);
          addEvidence(record, field, line);
        }
        if (QUALIFICATION.test(label) && !hadQualification && !posts.length) {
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
      applySentences(record, texts);
      // Quotes are looked up page by page, so each fact is credited to the page that states it.
      if (facts) applyFacts(record, facts, pdf.pages[index]!);
    });
  });

  if (!hadVacancies) applyTables(record, url, lines);
  applyPosts(record, url, posts);
  // With pages missing, posts can be missing too.
  const counts = posts.flatMap((p) => (p.count ? [p.count.total] : []));
  if (counts.length && counts.length === posts.length && !pdf.truncated && !pdf.unread?.length)
    onPage(record, url, posts[0]!.page, () =>
      setTotal(
        record,
        counts.reduce((a, b) => a + b),
        `Posts in this document: ${counts.join(' + ')}`,
      ),
    );

  if (hadAges) return;
  if (ages.length) {
    for (const { page, raw } of ages)
      onPage(record, url, page, () => addEvidence(record, 'ageLimit', raw));
    onPage(record, url, ages[0]!.page, () =>
      applyAges(
        record,
        [...new Set(ages.map((a) => a.line))].map((line) =>
          line.replace(/^(minimum|maximum) age(?: limit)?\s*[:|–-]?\s*/i, '$1 age: '),
        ),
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
