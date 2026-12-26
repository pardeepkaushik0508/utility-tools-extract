import { extractArticle } from '../extractors/detail.extractor.ts';
import { clean, parseMarkup, resolveUrl } from '../extractors/html.ts';
import { createRecord, type Draft } from '../extractors/record.ts';
import { parserChanged, type SourceAdapter } from './types.ts';

export const sarkariresultComCm: SourceAdapter = {
  parseListing(markup, { source, category, url }) {
    const $ = parseMarkup(markup);
    const lists = $('ul.wp-block-latest-posts, .sarkari-admit-card-list');
    if (!lists.length) throw parserChanged('post list not found');
    const drafts: Draft[] = [];
    const seen = new Set<string>();
    let skipped = 0;
    for (const a of lists.find('li a[href]').toArray()) {
      const detailUrl = resolveUrl($(a).attr('href'), url);
      const title = clean($(a).text());
      const target = detailUrl ? new URL(detailUrl) : null;
      if (
        !title ||
        target?.hostname !== source.hostname ||
        !/^\/[a-z0-9-]+\/$/.test(target.pathname)
      ) {
        skipped++;
        continue;
      }
      if (seen.has(target.pathname)) continue;
      seen.add(target.pathname);
      const record = createRecord(source, category, url, target.pathname, title);
      drafts.push({ record, detailUrl: `https://${source.hostname}${target.pathname}` });
    }
    return { drafts, skipped };
  },

  parseDetail($, record) {
    if (!extractArticle($, 'main#main', record)) throw parserChanged('no dated sections found');
  },
};
