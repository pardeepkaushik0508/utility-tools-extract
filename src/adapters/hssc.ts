import { parseDate } from '../extractors/date.extractor.ts';
import { parseMarkup, readTable, resolveUrl } from '../extractors/html.ts';
import {
  addLink,
  addWarning,
  createRecord,
  setAdvertisementNumber,
  type Draft,
} from '../extractors/record.ts';
import { parserChanged, type SourceAdapter } from './types.ts';

export const hssc: SourceAdapter = {
  parseListing(markup, { source, category, url }) {
    const $ = parseMarkup(markup);
    const table = $('#advertisementsTable');
    const { header, rows } = readTable($, table);
    const column = (re: RegExp) => header.findIndex((h) => re.test(h));
    const adv = column(/advertisement no/);
    const name = column(/^(?:name of post|notice)$/);
    const date = column(/^date of/);
    const titleColumn = name >= 0 ? name : adv;
    if (!table.length || adv < 0 || column(/^download$/) < 0)
      throw parserChanged('notice table columns');

    const drafts: Draft[] = [];
    let skipped = 0;
    for (const { tr, cells } of rows) {
      const pdf = resolveUrl($(tr).find('a[href]').first().attr('href'), url);
      const title = cells[titleColumn];
      if (!pdf || !title) {
        skipped++;
        continue;
      }
      const record = createRecord(source, category, url, new URL(pdf).pathname, title);
      setAdvertisementNumber(record, cells[adv] ?? '');
      // The Results page also carries test schedules and corrigenda; only a stated result is one.
      const isResult = record.detectedCategory === 'results';
      if (category === 'results' && !isResult) {
        addWarning(
          record,
          'CATEGORY_UNCONFIRMED',
          'category',
          'Listed under Results, but the title does not state a result.',
        );
      }
      addLink(
        record,
        category === 'results' && isResult ? 'result' : 'notificationPdf',
        title,
        pdf,
      );
      if (date >= 0) record.source.publishedAt = parseDate(cells[date] ?? '');
      drafts.push({ record, detailUrl: null });
    }
    return { drafts, skipped };
  },
};
