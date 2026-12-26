import { clean, parseMarkup, resolveUrl } from '../extractors/html.ts';
import { addLink, createRecord, setDate, type Draft } from '../extractors/record.ts';
import { parserChanged, type SourceAdapter } from './types.ts';

const DATES = [
  ['applicationStart', /^scheme open from\s*:\s*(.+)$/i],
  ['applicationEnd', /^student application open till\s*:\s*(.+)$/i],
] as const;

/** National Scholarship Portal: every scheme of the academic year, with its dates, on one page. */
export const nsp: SourceAdapter = {
  parseListing(markup, { source, category, url }) {
    const $ = parseMarkup(markup);
    const schemes = $('.accordion-body h6').toArray();
    if (!schemes.length) throw parserChanged('scheme list not found');
    const year = /Academic Year\s+(\d{4}-\d{2,4})/i.exec($('body').text())?.[1] ?? null;
    const apply = $('a[href]')
      .filter((_, a) => /^apply for scholarship$/i.test(clean($(a).text())))
      .first()
      .attr('href');
    const applyUrl = resolveUrl(apply, url);

    const drafts: Draft[] = [];
    let skipped = 0;
    for (const h of schemes) {
      const title = clean($(h).text()).replace(/'S\b/g, "'s");
      const box = $(h).parent();
      const lines = box
        .find('span')
        .toArray()
        .map((s) => clean($(s).text()));
      if (!title || !lines.length) {
        skipped++;
        continue;
      }
      // A scheme reopens every year, which is a new notification.
      const key = `${title.toLowerCase()}|${year ?? ''}`;
      const record = createRecord(source, category, url, key, title);
      for (const line of lines) {
        for (const [field, label] of DATES) {
          const value = label.exec(line)?.[1];
          if (value) setDate(record, field, value);
        }
      }
      const guidelines = box
        .find('a[href]')
        .filter((_, a) => clean($(a).text()) === 'Specifications')
        .attr('href');
      const pdf = resolveUrl(guidelines, url);
      if (pdf) addLink(record, 'notificationPdf', 'Specifications', pdf);
      if (applyUrl) addLink(record, 'applyOnline', 'Apply For Scholarship', applyUrl);
      drafts.push({ record, detailUrl: null });
    }
    return { drafts, skipped };
  },
};
