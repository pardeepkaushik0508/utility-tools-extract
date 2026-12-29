import type { CheerioAPI } from 'cheerio';
import type { DateField, LinkField, Notification } from '../validators/notification.schema.ts';
import { parseDate } from './date.extractor.ts';
import { english } from './hindi.ts';
import { clean, isOfficialUrl, readTable, resolveUrl } from './html.ts';
import {
  addConflict,
  addEvidence,
  addLink,
  addWarning,
  setAdvertisementNumber,
  setDate,
  setFee,
} from './record.ts';

const DATE_LABELS: [DateField, RegExp][] = [
  ['correctionStart', /correction.*(?:start|begin|open)/],
  ['correctionEnd', /correction.*(?:last|end|clos)/],
  ['feeDeadline', /(?:last|end|clos).*(?:fee|payment)|(?:fee|payment).*(?:last|end|deadline)/],
  [
    'applicationStart',
    /(?:apply|application|registration|form).*(?:start|begin|open|commence)|^start date$/,
  ],
  [
    'applicationEnd',
    /(?:apply|application|registration|form).*(?:last|end|clos)|(?:last|closing) date.*(?:apply|application|registration|form)|^last date$/,
  ],
  ['examDate', /^exam(?:ination)? date$|^date of (?:commencement of )?exam(?:ination)?$/],
  ['admitCardDate', /^admit card(?: (?:release|available|download))?(?: date)?$/],
  ['answerKeyDate', /^answer key(?: release)?(?: date)?$/],
  ['resultDate', /^result(?: declar\w+| release)?(?: date)?$/],
  ['counsellingDate', /^counsell?ing(?: start)?(?: date)?$/],
  ['notificationRelease', /^date of notification$|^notification(?: release)? date$/],
];

const labelKey = (label: string) =>
  english(label)
    .toLowerCase()
    .replace(/[^a-z ]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
/** Sending a printed copy has a later date of its own. */
const exactField = (key: string) =>
  /\bhard cop|\bprint/.test(key) ? undefined : DATE_LABELS.find(([, re]) => re.test(key))?.[0];

const EVENT_LABELS: [DateField, RegExp][] = [
  ['examDate', /\bexam(?:ination)? date\b/],
  ['admitCardDate', /\badmit card\b/],
  ['answerKeyDate', /\banswer key\b/],
  ['resultDate', /\bresult\b/],
];
/** Dates beside these words are of something else: an exam city, a notice, a refund, the page itself. */
const OTHER_EVENT =
  /\b(?:city|notice|objection|refund|status|score ?card|revised|post date|update|late)\b/;

/** The date a label names, also behind the exam's name or stage ("ABC Mains Exam Date"). */
export function dateFieldOf(label: string): DateField | 'OTHER' | null {
  const key = labelKey(label);
  if (OTHER_EVENT.test(key)) return 'OTHER';
  const exact = exactField(key);
  if (exact) return exact;
  const events = EVENT_LABELS.filter(([, re]) => re.test(key));
  return events.length === 1 ? events[0]![0] : null;
}

const STAGES: [string, RegExp][] = [
  ['pre', /\bpre\b|\bprelim\w*|\b(?:stage|tier|phase|cbt)[\s-]*(?:i|1)\b/i],
  ['mains', /\bmains?\b|\b(?:stage|tier|phase|cbt)[\s-]*(?:ii|2)\b|&\s*ii\b/i],
  ['third', /\b(?:stage|tier|phase)[\s-]*(?:iii|3)\b/i],
  ['aptitude', /\bc[ba][ab]t\b/i],
  ['typing', /\b(?:typing|skill)\b/i],
  ['physical', /\b(?:pet|pst|physical)\b/i],
  ['interview', /\binterview\b/i],
  ['eligibility', /\beligibility (?:result|list)\b/i],
  ['final', /\bfinal\b/i],
];
/** The stages of an exam that a headline or label names. */
export const stagesOf = (text: string): string[] =>
  STAGES.filter(([, re]) => re.test(text)).map(([name]) => name);

/** The dates an entry of this section is about; it means the current stage even if it names none. */
const OWN_DATES: Partial<Record<Notification['category'], DateField[]>> = {
  admit_cards: ['admitCardDate', 'examDate'],
  exam_dates: ['examDate'],
  answer_keys: ['answerKeyDate', 'examDate'],
  results: ['resultDate'],
};

/**
 * A page tells the whole history of a recruitment: the dates of its Pre and of its Mains are two events, not two
 * versions of one. Returns the statements that are about this record, given what each label names. Its headline
 * decides; if that names no stage, a date without one does, then the only one there is.
 */
export function ofThisStage<T extends { field: DateField; label: string; value: string }>(
  record: Notification,
  all: T[],
): T[] {
  const own = stagesOf(record.title);
  const fields = [...new Set(all.map((s) => s.field))];
  return fields.flatMap((field) => {
    const stated = all.filter((s) => s.field === field);
    const plain = stated.filter((s) => !stagesOf(s.label).length);
    if (own.length) {
      const same = stated.filter((s) => stagesOf(s.label).some((stage) => own.includes(stage)));
      return same.length ? same : plain;
    }
    if (plain.length) return plain;
    const days = new Set(stated.map((s) => parseDate(s.value)?.date ?? s.value));
    return days.size === 1 && OWN_DATES[record.category]?.includes(field) ? stated : [];
  });
}

/** Applies a list of "label: value" dates that may belong to several stages. */
export function applyDates(record: Notification, lines: { label: string; value: string }[]): void {
  const staged = [];
  for (const { label, value } of lines) {
    const field = dateFieldOf(label);
    if (field === 'OTHER') continue;
    if (field) staged.push({ field, label, value });
    else applyDateLabel(record, label, value);
  }
  for (const { field, value } of ofThisStage(record, staged)) setDate(record, field, value);
}

/** Applies a "label: value" date statement. Unknown labels are ignored, never approximated. */
export function applyDateLabel(record: Notification, label: string, value: string): void {
  const key = labelKey(label);
  const field = exactField(key);
  if (field) {
    setDate(record, field, value);
  } else if (/^correction(?: date| window)?$|^edit window$/.test(key)) {
    const parsed = parseDate(value);
    addEvidence(record, 'importantDates.correction', `${label}: ${value}`);
    if (parsed?.date && parsed.endDate) {
      record.importantDates.correctionStart = { ...parsed, endDate: null };
      record.importantDates.correctionEnd = { ...parsed, date: parsed.endDate, endDate: null };
    } else if (parsed) {
      addWarning(
        record,
        'AMBIGUOUS_LABEL',
        'importantDates.correctionStart',
        `The text does not say whether the window opens or closes: ${value}`,
      );
    }
  }
}

const FEE_LABELS = [
  ['general', /^(?:general|gen|ur|unreserved)$/],
  ['obc', /^obc$/],
  ['ews', /^ews$/],
  ['sc', /^sc$/],
  ['st', /^st$/],
  ['female', /^(?:female|women)$/],
  ['ph', /^(?:ph|pwd|pwbd|divyang)$/],
] as const;

/** What is paid for something else, or paid back, is not the application fee. */
const OTHER_FEE = /\b(?:refund\w*|correction|late|after)\b/i;
/** Whom a fee label names; undefined for each group that has no field of its own. */
export const feeFieldsOf = (label: string) =>
  OTHER_FEE.test(english(label))
    ? []
    : english(label)
        .toLowerCase()
        // "General (UR)", "PH (Divyang)": the same group in other words.
        .replace(/\((?:ur|divyang|pwd|ncl)\)|\bncl\b/g, ' ')
        .replace(/\b(?:application fees?|for|all|candidates?|category|categories)\b/g, ' ')
        .split(/[/,&:|]|\band\b/)
        .map((t) => t.trim())
        .filter(Boolean)
        .map((t) => FEE_LABELS.find(([, re]) => re.test(t))?.[0]);

export function applyFee(record: Notification, label: string, value: string): void {
  if (!/\d|nil|no fee|free|exempt/i.test(english(value))) return;
  const fields = feeFieldsOf(label);
  if (!fields.length || fields.some((f) => !f)) {
    record.applicationFees.other.push({ label: clean(label), raw: clean(value) });
    addEvidence(record, 'applicationFees.other', `${label}: ${value}`);
  } else {
    for (const field of fields) setFee(record, field!, value);
  }
  if (/exempt/i.test(value)) record.applicationFees.exemptions.push(clean(`${label}: ${value}`));
}

export function applyAges(record: Notification, lines: string[]): void {
  const found = { minimum: new Set<number>(), maximum: new Set<number>() };
  for (const line of lines) {
    const m = /^(minimum|maximum) age\s*:\s*(.*)$/i.exec(line);
    if (m) {
      record.ageLimit.criteria.push(line);
      const years = /^(\d{1,2})\b/.exec(m[2]!.trim());
      if (years) found[m[1]!.toLowerCase() as 'minimum' | 'maximum'].add(Number(years[1]));
    } else if (/relaxation/i.test(line) && /\d/.test(line)) {
      record.ageLimit.relaxation ??= line;
    }
  }
  for (const key of ['minimum', 'maximum'] as const) {
    const values = [...found[key]];
    if (values.length === 1) record.ageLimit[key] = values[0]!;
    if (values.length > 1) {
      addWarning(
        record,
        'AGE_VARIES',
        `ageLimit.${key}`,
        'The limit differs between posts; see ageLimit.criteria.',
      );
    }
  }
  if (record.ageLimit.criteria.length)
    addEvidence(record, 'ageLimit', record.ageLimit.criteria.join(' | '));
}

export const FEE_COLUMN =
  /^(?:gen(?:eral)?|ur|unreserved|obc|ews|sc|st|sc\s*\/\s*st|female|women|ph|pwb?d)$/;

const VACANCY_COLUMNS = [
  ['general', /^(?:general|gen|ur)$/],
  ['obc', /^obc$/],
  ['ews', /^ews$/],
  ['sc', /^sc$/],
  ['st', /^st$/],
  ['total', /^(?:total(?: posts?)?|no\.? of posts?|(?:number of )?vacanc(?:y|ies)|posts?)$/],
] as const;
export const isVacancyColumn = (header: string) =>
  VACANCY_COLUMNS.some(([, re]) => re.test(header));
const toCount = (cell: string) =>
  /^\d[\d,]*$/.test(cell) ? Number(cell.replaceAll(',', '')) : null;

export function applyVacancyTable(record: Notification, header: string[], rows: string[][]): void {
  const columns = header.map((h) => VACANCY_COLUMNS.find(([, re]) => re.test(h))?.[0]);
  for (const cells of rows) {
    const post = cells[0];
    // A spanning or summary row would shift or double the numbers.
    if (
      !post ||
      cells.length !== header.length ||
      /^(?:grand )?total(?: posts?| vacanc\w+)?$/i.test(english(post))
    )
      continue;
    const row: Notification['vacancies'][number] = {
      post,
      total: null,
      general: null,
      obc: null,
      ews: null,
      sc: null,
      st: null,
      other: [],
    };
    cells.slice(1).forEach((cell, i) => {
      const value = toCount(cell);
      const column = columns[i + 1];
      if (value === null) return;
      if (column) row[column] = value;
      else row.other.push({ label: header[i + 1] || 'unlabelled', count: value });
    });
    record.vacancies.push(row);
    addEvidence(record, 'vacancies', cells.join(' | '));
  }
}

const LINK_LABELS: [LinkField, RegExp][] = [
  ['correction', /correction/],
  ['answerKey', /answer key/],
  ['admitCard', /admit card|hall ticket/],
  ['result', /result|score ?card/],
  ['syllabus', /syllabus/],
  ['applyOnline', /apply online|online form/],
  ['notificationPdf', /(?:official|full|download|check)?\s*notification/],
  ['officialWebsite', /official website/],
  ['login', /\blogin\b/],
];
/** The slot a link's label names, or null. "Download Answer Key Notice" is a notice about the key, not the key itself. */
export function linkFieldOf(label: string): LinkField | null {
  const key = label.toLowerCase();
  if (/\bnotice\b|cut ?off/.test(key) || (/exam city/.test(key) && !/admit card/.test(key)))
    return null;
  return LINK_LABELS.find(([, re]) => re.test(key))?.[0] ?? null;
}
export const ISSUER_WORDS =
  /\b(?:commission|board|bank|court|university|corporation|limited|ministry|department|agency|institute|authority)\b/i;
const PROMOTION =
  /(?:^|\.)(?:whatsapp\.com|t\.me|telegram\.(?:me|org)|play\.google\.com|apps\.apple\.com|facebook\.com|instagram\.com|youtube\.com|youtu\.be|itunes\.apple\.com|x\.com|twitter\.com)$/;

export function applyLinkRow(
  record: Notification,
  label: string,
  hrefs: (string | undefined)[],
  base: string,
): void {
  const field = linkFieldOf(label);
  for (const href of hrefs) {
    const url = resolveUrl(href, base);
    if (url && !PROMOTION.test(new URL(url).hostname)) addLink(record, field, label, url);
  }
}

/**
 * Reads an article made of headed lists and tables. Only labelled facts are taken; prose, FAQs and
 * instructions are deliberately left behind.
 */
export function extractArticle($: CheerioAPI, rootSelector: string, record: Notification): boolean {
  const root = $(rootSelector).first();
  const base = record.source.url;
  const ages: string[] = [];
  let sections = 0;
  let heading = '';

  const intro = root
    .find('p a[href]')
    .toArray()
    .slice(0, 5)
    .find((a) => {
      const url = resolveUrl($(a).attr('href'), base);
      return url !== null && isOfficialUrl(url);
    });
  const issuer = intro ? clean($(intro).text()).replace(/[,.;:\s]+$/, '') : '';
  if (ISSUER_WORDS.test(issuer)) {
    record.organization = issuer;
    addEvidence(record, 'organization', issuer);
  }

  for (const el of root.find('h2, h3, h4, h5, h6, li').toArray()) {
    const node = $(el);
    if (node.closest('table').length) continue;
    if (el.tagName !== 'li') {
      heading = clean(node.text());
      if (/: short details$/i.test(heading)) {
        record.examinationName = clean(heading.replace(/\s*: short details$/i, ''));
        addEvidence(record, 'examinationName', heading);
      }
      const asOn = /age limits?.*\bas on\b\s*:?\s*(.+)$/i.exec(heading);
      if (asOn) record.ageLimit.calculationDate = parseDate(asOn[1]!);
      if (/^total posts?$/i.test(heading)) {
        const text = clean(node.parent().text()).slice(heading.length).trim();
        const total = /^:?\s*(\d[\d,]*)\s*\+?\s*posts?$/i.exec(text);
        if (total) {
          record.totalVacancies = Number(total[1]!.replaceAll(',', ''));
          addEvidence(record, 'totalVacancies', `${heading}: ${text}`);
        }
      }
      continue;
    }
    const parentItem = clean(node.parent().closest('li').contents().first().text());
    if (parentItem) {
      if (/application fee/i.test(heading))
        record.applicationFees.paymentMethods.push(clean(node.text()));
      continue;
    }
    const line = clean(node.clone().children('ul, ol').remove().end().text());
    const split = line.indexOf(':');
    const label = split < 0 ? '' : line.slice(0, split).trim();
    const value = split < 0 ? '' : line.slice(split + 1).trim();
    if (/important dates?/i.test(heading)) {
      sections++;
      if (label && value) applyDateLabel(record, label, value);
    } else if (/application fees?/i.test(heading)) {
      sections++;
      if (label && value && !/payment/i.test(label)) applyFee(record, label, value);
    } else if (/age limit/i.test(heading)) {
      ages.push(line);
    } else if (/documents? required|required documents?/i.test(heading)) {
      record.requiredDocuments.push(line);
    }
    const single = {
      salary: /^(?:salary|pay scale)$/i,
      payLevel: /^pay level$/i,
      jobLocation: /^job location$/i,
    };
    for (const [field, re] of Object.entries(single) as [keyof typeof single, RegExp][]) {
      if (value && re.test(label)) {
        if (record[field] && record[field] !== value)
          addConflict(record, field, [record[field], value]);
        record[field] ??= value;
        addEvidence(record, field, line);
      }
    }
    if (/^(?:advt|advertisement)\.? (?:no|number)\.?$/i.test(label))
      setAdvertisementNumber(record, value);
  }
  applyAges(record, ages);

  for (const table of root.find('table').toArray()) {
    const { header, rows } = readTable($, table);
    const cells = rows.map((r) => r.cells);
    if (header.length > 1 && /post|name/.test(header[0]!)) {
      if (/eligib|qualification/.test(header.at(-1)!)) {
        for (const c of cells) {
          if (c.length !== header.length || !c.at(-1)) continue;
          record.qualification.push({ post: c[0] || null, requirement: c.at(-1)! });
          addEvidence(record, 'qualification', c.join(' | '));
        }
        continue;
      }
      if (header.slice(1).some((h) => VACANCY_COLUMNS.some(([, re]) => re.test(h)))) {
        applyVacancyTable(record, header, cells);
        continue;
      }
    }
    if (header.length === 1 && /mode of selection|selection process/.test(header[0]!)) {
      record.selectionProcess = $(table)
        .find('li')
        .toArray()
        .map((li) => clean($(li).text()))
        .filter(Boolean);
      addEvidence(record, 'selectionProcess', record.selectionProcess.join(' | ') || header[0]!);
      continue;
    }
    for (const tr of $(table).find('tr').toArray()) {
      const [labelCell, ...linkCells] = $(tr).children('td, th').toArray();
      const label = labelCell ? clean($(labelCell).text()) : '';
      const hrefs = linkCells.flatMap((c) =>
        $(c)
          .find('a[href]')
          .toArray()
          .map((a) => $(a).attr('href')),
      );
      if (label && hrefs.length) applyLinkRow(record, label, hrefs, base);
    }
  }
  return sections > 0;
}
