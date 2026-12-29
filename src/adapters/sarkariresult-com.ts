import type { CheerioAPI } from 'cheerio';
import type { Category } from '../config/constants.ts';
import {
  applyAges,
  applyDates,
  applyFee,
  applyLinkRow,
  applyVacancyTable,
  FEE_COLUMN,
  isVacancyColumn,
  ISSUER_WORDS,
} from '../extractors/detail.extractor.ts';
import { parseDate } from '../extractors/date.extractor.ts';
import { clean, parseMarkup, resolveUrl } from '../extractors/html.ts';
import {
  addEvidence,
  createRecord,
  setAdvertisementNumber,
  setDate,
  type Draft,
} from '../extractors/record.ts';
import type { Notification } from '../validators/notification.schema.ts';
import { parserChanged, type SourceAdapter } from './types.ts';

/** The site's own hosts. They hold its copies of notices, which are not the issuer's documents. */
const OWN_HOST = /(?:^|\.)(?:sarkariresult\.com|sarkariresultportal\.com|sarkariresults\.org\.in)$/;
/** Homepage sections by their heading. Any other section is kept under `notifications`. */
const SECTIONS: [Category, RegExp][] = [
  ['results', /^results?$/i],
  ['admit_cards', /^admit cards?$/i],
  ['latest_jobs', /^latest jobs?$/i],
  ['answer_keys', /^answer keys?$/i],
  ['syllabus', /^syllabus$/i],
  ['admissions', /^admissions?$/i],
  ['recruitment', /^(?:outsourcing|offline jobs?)\b/i],
];
/** Tables share one big layout table, so they are found by their "Post Name" header row. */
function readPostTables($: CheerioAPI, record: Notification): void {
  const tables: { header: string[]; rows: string[][] }[] = [];
  let open: (typeof tables)[number] | null = null;
  let spans: { at: number; text: string; left: number }[] = [];
  for (const tr of $('article').first().find('tr').toArray()) {
    const own = $(tr).children('td, th').toArray();
    if (own.length < 2) spans = [];
    // A cell that reaches over several rows counts in each of them.
    const cells: string[] = [];
    const reaching = spans.map((s) => ({ ...s, left: s.left - 1 })).filter((s) => s.left > 0);
    const covered = () => {
      for (let s; (s = spans.find((x) => x.at === cells.length));) cells.push(s.text);
    };
    for (const c of own) {
      covered();
      const text = clean($(c).text());
      const left = Math.min(Number($(c).attr('rowspan')) || 1, 100) - 1;
      if (left > 0) reaching.push({ at: cells.length, text, left });
      cells.push(text);
    }
    covered();
    spans = reaching;
    if (cells.length < 2) open = null;
    else if (/^(?:name of )?post(?: name)?$/i.test(cells[0]!)) {
      tables.push((open = { header: cells.map((c) => c.toLowerCase()), rows: [] }));
    } else open?.rows.push(cells);
  }
  const counts: typeof tables = [];
  for (const { header, rows } of tables) {
    const eligibility = header.findIndex((h) => /eligib|qualification/.test(h));
    if (eligibility > 0) {
      for (const c of rows) {
        if (c.length !== header.length || !c[eligibility]) continue;
        record.qualification.push({ post: c[0] || null, requirement: c[eligibility] });
        addEvidence(record, 'qualification', c.join(' | '));
      }
    }
    const keep = (cells: string[]) => cells.filter((_, i) => i !== eligibility);
    if (header.slice(1).some(isVacancyColumn)) {
      const full = rows.filter((c) => c.length === header.length);
      counts.push({ header: keep(header), rows: full.map(keep) });
    }
  }
  // The same posts are listed first with totals and again by category: counting both would double them.
  const byCategory = counts.filter((t) => t.header.some((h) => FEE_COLUMN.test(h)));
  const stated = record.totalVacancies;
  const read = (byCategory.length ? byCategory : counts).map(({ header, rows }) => {
    const total = header.findIndex((h) => /total|posts?$|vacanc/.test(h));
    const count = (row: string[]) => Number(row[total]?.replaceAll(',', '')) || 0;
    // A first row that holds the whole recruitment is a sum, not a post.
    const posts =
      rows.length > 2 && stated ? rows.filter((r) => total < 1 || count(r) !== stated) : rows;
    const named = posts.filter((r) => !/^(?:grand )?total\b/i.test(r[0] ?? ''));
    return { header, rows: named, sum: named.reduce((n, r) => n + count(r), 0) };
  });
  // One table that adds up to the stated total is complete; others repeat it.
  const whole = read.find((t) => stated && t.sum === stated);
  for (const t of whole ? [whole] : read) applyVacancyTable(record, t.header, t.rows);
}

export const sarkariresultCom: SourceAdapter = {
  parseListing(markup, { source, category, url }) {
    const $ = parseMarkup(markup);
    const sections = $('ul.sarkari-quick-list')
      .toArray()
      .map((ul) => {
        const heading = clean($(ul).prev().text());
        return { ul, category: SECTIONS.find(([, re]) => re.test(heading))?.[0] };
      });
    // Without the main sections the headings were renamed, and everything would be filed wrongly.
    if (new Set(sections.map((s) => s.category).filter(Boolean)).size < 3)
      throw parserChanged('homepage sections not found');
    const lists = sections
      .filter((s) => (s.category ?? 'notifications') === category)
      .map((s) => s.ul);
    const drafts: Draft[] = [];
    const seen = new Set<string>();
    let skipped = 0;
    for (const a of $(lists).find('li a[href]').toArray()) {
      const href = resolveUrl($(a).attr('href'), url);
      const [, title, lastDate] = /^(.*?)(?:\s*\|\s*last date\s*:?\s*(.*))?$/i.exec(
        clean($(a).text()),
      )!;
      const target = href ? new URL(href) : null;
      // One address per article: no "www.", tracking parameter or missing slash makes it another.
      const path = target?.pathname.toLowerCase().replace(/\/?$/, '/') ?? '';
      if (
        !title ||
        target?.hostname.replace(/^(?:www\.)?/, 'www.') !== source.hostname ||
        !/^\/[a-z0-9-]+\/[a-z0-9-]+\/$/.test(path)
      ) {
        skipped++;
        continue;
      }
      if (seen.has(path)) continue;
      seen.add(path);
      const record = createRecord(source, category, url, path, title);
      if (/\b(?:adv(?:er)?t|cen)\b/i.test(title)) setAdvertisementNumber(record, title);
      // For anything but a plain form ("Correction Form", "Exam City") it is some other deadline.
      if (lastDate && /online form/i.test(title) && !/correction|edit|\bfee\b/i.test(title))
        setDate(record, 'applicationEnd', lastDate);
      drafts.push({ record, detailUrl: `https://${source.hostname}${path}` });
    }
    return { drafts, skipped };
  },

  parseDetail($, record) {
    const root = $('article').first();
    const ages: string[] = [];
    const dates: { label: string; value: string }[] = [];
    let known = 0;
    let heading = '';
    for (const el of root.find('h2, h3, li').toArray()) {
      const text = clean($(el).text());
      if (el.tagName !== 'li') {
        heading = text;
        if (/frequently asked/i.test(heading)) break;
        if (!record.organization && ISSUER_WORDS.test(heading) && !/[:|]/.test(heading) && !known) {
          record.organization = heading;
          addEvidence(record, 'organization', heading);
        }
        const name = /^(.+?)\s*[:|]\s*short details of notification$/i.exec(heading)?.[1];
        if (name && /\badv(?:er)?t/i.test(name)) setAdvertisementNumber(record, name);
        else if (name) {
          record.examinationName = name;
          addEvidence(record, 'examinationName', heading);
        }
        const asOn = /age limits?.*\bas on\b\s*:?\s*(.+)$/i.exec(heading);
        if (asOn) record.ageLimit.calculationDate = parseDate(asOn[1]!);
        const total = /vacancy details.*\btotal\s*:?\s*(\d[\d,]*)\s*\+?\s*posts?\b/i.exec(heading);
        if (total) {
          record.totalVacancies = Number(total[1]!.replaceAll(',', ''));
          addEvidence(record, 'totalVacancies', heading);
        }
        continue;
      }
      const split = text.indexOf(':');
      const label = split < 0 ? '' : text.slice(0, split).trim();
      const value = split < 0 ? '' : text.slice(split + 1).trim();
      if (/^important dates?$/i.test(heading)) {
        known++;
        // Paying late with a penalty is not the fee deadline.
        if (label && value && !/late fee/i.test(label)) dates.push({ label, value });
      } else if (/^application fees?$/i.test(heading)) {
        known++;
        if (label && value && !/^pay/i.test(label)) applyFee(record, label, value);
      } else if (/age limit/i.test(heading)) {
        ages.push(text);
      } else if (/mode of selection|selection process/i.test(heading)) {
        record.selectionProcess.push(text);
        addEvidence(record, 'selectionProcess', text);
      }
    }
    applyDates(record, dates);
    applyAges(record, ages);
    readPostTables($, record);

    for (const tr of root.find('tr').toArray()) {
      const [first, ...rest] = $(tr).children('td, th').toArray();
      const label = first && !$(first).find('a[href]').length ? clean($(first).text()) : '';
      if (!label || /^short information/i.test(label)) continue;
      const hrefs = rest
        .flatMap((c) => $(c).find('a[href]').toArray())
        .map((a) => resolveUrl($(a).attr('href'), record.source.url))
        .filter((url) => url !== null && !OWN_HOST.test(new URL(url).hostname)) as string[];
      if (hrefs.length) {
        known++;
        applyLinkRow(record, label, hrefs, record.source.url);
      }
    }
    if (!known) throw parserChanged('no dated sections or links found');
  },
};
