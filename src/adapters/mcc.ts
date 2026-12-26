import { clean, parseMarkup, resolveUrl } from '../extractors/html.ts';
import { addLink, createRecord, type Draft } from '../extractors/record.ts';
import { parserChanged, type SourceAdapter } from './types.ts';

/** Medical Counselling Committee: notices, schedules and allotment results of one counselling. */
export const mcc: SourceAdapter = {
  parseListing(markup, { source, category, url }) {
    const $ = parseMarkup(markup);
    const lists = $('.gen-list');
    if (!lists.length) throw parserChanged('notice list not found');
    const drafts: Draft[] = [];
    const seen = new Set<string>();
    let skipped = 0;
    for (const a of lists.find('li > a[href]').toArray()) {
      const pdf = resolveUrl($(a).attr('href'), url);
      const title = clean($(a).text());
      if (!title || !pdf || !/\.pdf$/i.test(new URL(pdf).pathname)) {
        skipped++;
        continue;
      }
      if (seen.has(pdf)) continue;
      seen.add(pdf);
      const record = createRecord(source, category, url, new URL(pdf).pathname, title);
      const isResult = /\ballotment result\b|\bfinal result\b/i.test(title);
      // An allotment result is part of the counselling, not a contradiction of it.
      if (isResult) record.detectedCategory = null;
      addLink(record, isResult ? 'result' : 'notificationPdf', title, pdf);
      drafts.push({ record, detailUrl: null });
    }
    return { drafts, skipped };
  },
};
