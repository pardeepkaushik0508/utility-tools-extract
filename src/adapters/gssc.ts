import type { Category } from '../config/constants.ts';
import { parseDate } from '../extractors/date.extractor.ts';
import { clean, parseMarkup, readTable, resolveUrl } from '../extractors/html.ts';
import {
  addLink,
  addWarning,
  createRecord,
  setAdvertisementNumber,
  setDate,
  type Draft,
} from '../extractors/record.ts';
import type { LinkField } from '../validators/notification.schema.ts';
import { parserChanged, type Listing, type ListingContext, type SourceAdapter } from './types.ts';

interface Entry {
  title: string;
  pdf: string;
  publishedAt?: string | undefined;
  advertisement?: string | undefined;
}

const DAY = String.raw`\d{1,2}[./]\d{1,2}[./]\d{4}`;

/** The home page mixes every kind of notice. The first rule that fits decides. */
function newsCategory(title: string): Category | null {
  if (/\bvacancy circular\b|\bon deputation\b/i.test(title)) return 'recruitment';
  if (!/\bnotice\b/i.test(title)) return null; // Listed on its own page: results, advertisements…
  if (/\bverification of documents\b/i.test(title)) return 'document_verification';
  if (/\bgrievances?\b/i.test(title)) return 'job_updates';
  if (new RegExp(String.raw`\bvenue\b|\bon ${DAY}`, 'i').test(title)) return 'exam_dates';
  return 'job_updates';
}

function advertisementCategory(title: string): Category {
  if (/\b(?:supplementary|addendum|corrigendum)\b/i.test(title)) return 'corrections';
  return /^(?:brief )?advertisement\b/i.test(title) ? 'latest_jobs' : 'notifications';
}

const isBrief = (title: string) => /\bbrief\b/i.test(title);
const numberOf = (title: string) => /\bno\.?\s*\d+ of year \d{4}/i.exec(title)?.[0].toLowerCase();

const LINK: Partial<Record<Category, LinkField>> = {
  results: 'result',
  syllabus: 'syllabus',
  corrections: 'notificationPdf',
};

function readEntries(
  markup: string,
  { url, category }: ListingContext,
): { entries: Entry[]; skipped: number } {
  const $ = parseMarkup(markup);
  $('.visually-hidden').remove();
  const entries: Entry[] = [];
  let skipped = 0;
  const add = (title: string, href: string | undefined, rest: Partial<Entry> = {}) => {
    const pdf = resolveUrl(href, url);
    if (title && pdf) entries.push({ title, pdf, ...rest });
    else skipped++;
  };

  if (category === 'results' || category === 'merit_lists') {
    const table = $('table.gssc-table').first();
    const { header, rows } = readTable($, table);
    const description = header.indexOf('description');
    const advertisement = header.indexOf('advertisement no.');
    if (description < 0) throw parserChanged('notice table columns');
    for (const { tr, cells } of rows)
      add(cells[description] ?? '', $(tr).find('a.gssc-pdf').attr('href'), {
        advertisement: cells[advertisement]?.replace(/^(\d{2})(20\d{2})$/, '$1/$2'),
      });
    return { entries, skipped };
  }

  const news = $('ul.gssc-news');
  const documents = $('ul.gssc-doclist');
  const isHome = new URL(url).pathname === '/';
  if (!(isHome ? news : documents).length) throw parserChanged('notice list not found');
  for (const li of (isHome ? news : documents).children('li').toArray()) {
    const title = clean($(li).find('.gssc-news-title, .gssc-doc-title').first().text());
    add(title, $(li).find('a.gssc-pdf').attr('href'), {
      publishedAt: $(li).find('time').attr('datetime'),
    });
  }
  return { entries, skipped };
}

function parseListing(markup: string, ctx: ListingContext): Listing {
  const { source, category, url } = ctx;
  const { entries, skipped } = readEntries(markup, ctx);
  const path = new URL(url).pathname;
  let selected = entries;
  if (path === '/') selected = entries.filter((e) => newsCategory(e.title) === category);
  else if (path.endsWith('/advertisements/')) {
    selected = entries.filter((e) => advertisementCategory(e.title) === category);
    // The short newspaper version repeats the full advertisement; it counts only until that is out.
    const full = new Set(selected.filter((e) => !isBrief(e.title)).map((e) => numberOf(e.title)));
    selected = selected.filter((e) => !isBrief(e.title) || !full.has(numberOf(e.title)));
  }

  const drafts = selected.map(({ title, pdf, publishedAt, advertisement }): Draft => {
    const record = createRecord(source, category, url, new URL(pdf).pathname, title);
    setAdvertisementNumber(record, advertisement ?? title);
    const dated = new RegExp(String.raw`\bdated (${DAY})`, 'i').exec(title)?.[1];
    record.source.publishedAt = parseDate(publishedAt ?? dated ?? '');
    let link = LINK[category] ?? 'notificationPdf';
    if (category === 'results' && record.detectedCategory !== 'results') {
      // The page also carries lists of candidates admitted to the next test.
      link = 'notificationPdf';
      addWarning(
        record,
        'CATEGORY_UNCONFIRMED',
        'category',
        'Listed under Results, but the title does not state a result.',
      );
    }
    addLink(record, link, title, pdf);
    if (category === 'exam_dates') {
      const day = new RegExp(DAY).exec(title);
      if (day) setDate(record, 'examDate', day[0]);
    }
    return { record, detailUrl: null };
  });
  return { drafts, skipped };
}

/** Goa Staff Selection Commission. Several categories share a page, so one request serves them all. */
export const gssc: SourceAdapter = { parseListing };
