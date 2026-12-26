import type { SourceConfig } from '../config/sources.ts';
import { AppError } from '../utils/errors.ts';

const blocked = (reason: string) =>
  new AppError('BLOCKED_DESTINATION', 502, `Outbound request refused: ${reason}.`);

/** Every outbound URL, including each redirect hop and discovered detail link, passes here. */
export function assertAllowedUrl(source: SourceConfig, raw: string): URL {
  if (raw.length > 500 || !URL.canParse(raw)) throw blocked('malformed URL');
  const url = new URL(raw);
  if (url.protocol !== 'https:') throw blocked('HTTPS is required');
  if (url.username || url.password) throw blocked('embedded credentials');
  if (url.port) throw blocked('non-default port');
  if (url.hostname !== source.hostname) throw blocked('host is not approved for this source');
  if (url.search || url.hash) throw blocked('query strings are not approved');
  if (!source.allowedPaths.some((p) => p.test(url.pathname))) throw blocked('path is not approved');
  return url;
}
