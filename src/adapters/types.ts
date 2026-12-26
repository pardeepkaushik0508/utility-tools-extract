import type { CheerioAPI } from 'cheerio';
import type { Category } from '../config/constants.ts';
import type { SourceConfig } from '../config/sources.ts';
import type { Draft } from '../extractors/record.ts';
import type { Notification } from '../validators/notification.schema.ts';
import { AppError } from '../utils/errors.ts';

export interface ListingContext {
  source: SourceConfig;
  category: Category;
  url: string;
}
export interface Listing {
  drafts: Draft[];
  /** Rows present in the markup that lacked the data needed to identify them. */
  skipped: number;
}
/**
 * Pure parsing for one source. Fetching, caching and validation are shared code. Parsers throw
 * `parserChanged()` when the expected structure is absent, so a redesign never looks like "no data".
 */
export interface SourceAdapter {
  parseListing(markup: string, ctx: ListingContext): Listing;
  /** Fills in `record`, whose source.url is already the detail page. */
  parseDetail?($: CheerioAPI, record: Notification): void;
}

export const parserChanged = (what: string) =>
  new AppError('SOURCE_PARSER_CHANGED', 502, `The source page structure changed: ${what}.`);
