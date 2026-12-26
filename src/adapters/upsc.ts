import type { Category } from '../config/constants.ts';
import { applyDateLabel } from '../extractors/detail.extractor.ts';
import { parseDate } from '../extractors/date.extractor.ts';
import { clean, parseMarkup, readTable, resolveUrl } from '../extractors/html.ts';
import {
  addEvidence,
  addLink,
  createRecord,
  setAdvertisementNumber,
  type Draft,
} from '../extractors/record.ts';
import type { Notification } from '../validators/notification.schema.ts';
import { parserChanged, type Listing, type ListingContext, type SourceAdapter } from './types.ts';

function parseFeed(markup: string, { source, category, url }: ListingContext): Listing {
  const $ = parseMarkup(markup, true);
  if (!$('rss > channel').length) throw parserChanged('RSS channel not found');
  const drafts: Draft[] = [];
  let skipped = 0;
  for (const item of $('channel > item').toArray()) {
    const get = (tag: string) => clean($(item).children(tag).first().text());
    const guid = get('guid');
    const pdf = resolveUrl(get('link'), url);
    // The feed repeats each item as an empty stub dated 1970.
    if (!guid || !pdf) {
      skipped++;
      continue;
    }
    const record = createRecord(source, category, url, guid, get('description') || guid);
    setAdvertisementNumber(record, guid);
    addLink(record, 'notificationPdf', 'Advertisement', pdf);
    const pubDate = get('pubDate');
    // Calendar date as printed: the feed labels local office hours as UTC.
    const day = /\d{1,2} [a-z]{3} \d{4}/i.exec(pubDate);
    const parsed = day && parseDate(day[0]);
    if (parsed) record.source.publishedAt = { ...parsed, raw: pubDate };
    drafts.push({ record, detailUrl: null });
  }
  return { drafts, skipped };
}

function parseExams(markup: string, { source, category, url }: ListingContext): Listing {
  const $ = parseMarkup(markup);
  if (!$('#pills-cards').length) throw parserChanged('examination cards container not found');
  const drafts: Draft[] = [];
  let skipped = 0;
  for (const card of $('#pills-cards a.exam-card-link').toArray()) {
    const detailUrl = resolveUrl($(card).attr('href'), url);
    const title = clean($(card).find('h3').first().text());
    if (!detailUrl || !title) {
      skipped++;
      continue;
    }
    const record = createRecord(source, category, url, new URL(detailUrl).pathname, title);
    record.examinationName = record.title;
    addEvidence(record, 'examinationName', title);
    setAdvertisementNumber(record, $(card).find('.label-2').text());
    for (const row of $(card).find('.exam-detail-row').toArray()) {
      const [label, value] = $(row)
        .children('span')
        .toArray()
        .map((s) => clean($(s).text()));
      if (label && value) applyDateLabel(record, label, value);
    }
    drafts.push({ record, detailUrl });
  }
  return { drafts, skipped };
}

function parseDocuments(markup: string, { source, category, url }: ListingContext): Listing {
  const $ = parseMarkup(markup);
  const table = $('table.dbim-table').first();
  const { header, rows } = readTable($, table);
  const column = (re: RegExp) => header.findIndex((h) => re.test(h));
  const adv = column(/^advertisement n/);
  const vacancy = column(/^vacancy n/);
  const name = column(/^(?:name of post|title)$/);
  const uploaded = column(/^date of upload$/);
  if ([adv, vacancy, name, uploaded].some((i) => i < 0))
    throw parserChanged('document table columns');

  const drafts: Draft[] = [];
  let skipped = 0;
  for (const { tr, cells } of rows) {
    if (cells.length === 1 && /no documents available/i.test(cells[0]!)) continue;
    const document = clean($(tr).find('button.view-doc-btn').attr('title') ?? '');
    const title = cells[name];
    if (cells.length !== header.length || !title || !(cells[vacancy] || document)) {
      skipped++;
      continue;
    }
    const record = createRecord(
      source,
      category,
      url,
      [cells[adv], cells[vacancy], document].join('|'),
      title,
    );
    setAdvertisementNumber(record, cells[adv]!);
    const posts = /^0*(\d+)\s+posts?\s+of\b/i.exec(title);
    if (posts) {
      record.totalVacancies = Number(posts[1]);
      addEvidence(record, 'totalVacancies', title);
    }
    const department = /\bin (?:the )?((?:Ministry|Department) of .+)$/.exec(title);
    if (department) {
      record.department = clean(department[1]!);
      addEvidence(record, 'department', title);
    }
    record.source.publishedAt = parseDate(cells[uploaded]!);
    // The page opens documents from script data; accept only the URL whose file name is this document.
    if (/^[\w.-]+$/.test(document)) {
      const file = document.replace(/\.pdf$/i, '').replaceAll('.', '\\.');
      const pdf = new RegExp(
        `https://www\\.upsc\\.gov\\.in/uploads/\\d{4}/\\d{2}/${file}\\.pdf`,
      ).exec(markup);
      if (pdf) addLink(record, category === 'results' ? 'result' : 'answerKey', title, pdf[0]);
    }
    drafts.push({ record, detailUrl: null });
  }
  return { drafts, skipped };
}

const parsers: Partial<Record<Category, SourceAdapter['parseListing']>> = {
  latest_jobs: parseFeed,
  exam_notifications: parseExams,
  results: parseDocuments,
  answer_keys: parseDocuments,
};

export const upsc: SourceAdapter = {
  parseListing: (markup, ctx) => parsers[ctx.category]!(markup, ctx),

  parseDetail($, record: Notification) {
    if (!$('.exam-top-section h1').length) throw parserChanged('examination heading not found');
    // Examinations past the application stage have no overview, only documents.
    const cells = $('.exam-detail-card > div').toArray();
    // The page restates the listing dates; setDate turns any disagreement into a conflict.
    for (const cell of cells) {
      const [label, value] = $(cell)
        .children('div')
        .toArray()
        .map((d) => clean($(d).text()));
      if (label && value) applyDateLabel(record, label, value);
    }
  },
};
