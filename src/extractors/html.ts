import { load, type CheerioAPI } from 'cheerio';
import { MAX_EVIDENCE_CHARS, MAX_MARKUP_DEPTH, MAX_MARKUP_NODES } from '../config/constants.ts';
import { AppError } from '../utils/errors.ts';

interface TreeNode {
  children?: TreeNode[];
}

/**
 * Parses untrusted markup. Depth and node count are checked iteratively before any selector runs,
 * because the selector and text helpers recurse and can be crashed by deeply nested input.
 */
export function parseMarkup(markup: string, xml = false): CheerioAPI {
  const $ = load(markup, { xml });
  const stack: [TreeNode, number][] = [[$.root()[0] as TreeNode, 0]];
  let nodes = 0;
  for (let entry = stack.pop(); entry; entry = stack.pop()) {
    const [node, depth] = entry;
    if (++nodes > MAX_MARKUP_NODES || depth > MAX_MARKUP_DEPTH) {
      throw new AppError('SOURCE_BAD_RESPONSE', 502, 'The source markup exceeds safe limits.');
    }
    for (const child of node.children ?? []) stack.push([child, depth + 1]);
  }
  if (!xml) $('script, style, noscript, template, iframe, object, embed, svg, ins').remove();
  return $;
}

/** Plain single-line text, without control or bidirectional-override characters. */
export function clean(value: string, max = MAX_EVIDENCE_CHARS): string {
  const text = value
    .replace(/[\p{Cc}\p{Zs}\s]+/gu, ' ')
    .replace(/[\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g, '')
    .trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/** Header row (lower-cased) and body rows of cells, for tables addressed by column name. */
export function readTable($: CheerioAPI, table: Parameters<CheerioAPI>[0]) {
  const rows = $(table)
    .find('tr')
    .toArray()
    .map((tr) => ({
      tr,
      cells: $(tr)
        .children('td, th')
        .toArray()
        .map((c) => clean($(c).text())),
    }));
  const header = (rows[0]?.cells ?? []).map((c) => c.toLowerCase());
  return { header, rows: rows.slice(1) };
}

const OFFICIAL_SUFFIXES = [
  '.gov.in',
  '.nic.in',
  '.ac.in',
  '.res.in',
  '.mil.in',
  '.edu.in',
  '.bank.in',
  // Public bodies that recruit on a domain of their own: IBPS, SIDBI, two state-owned insurers and a High Court.
  '.ibps.in',
  '.sidbi.in',
  '.uiic.co.in',
  '.nationalinsurance.nic.co.in',
  '.allahabadhighcourt.in',
];

/** The registry gives the general suffixes to checked institutions only; anything else is unproven. */
export function isOfficialUrl(url: string): boolean {
  const host = `.${new URL(url).hostname}`;
  return OFFICIAL_SUFFIXES.some((s) => host.endsWith(s));
}

export function resolveUrl(href: string | undefined, base: string): string | null {
  if (!href || !URL.canParse(href.trim(), base)) return null;
  const url = new URL(href.trim(), base);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return null;
  return url.href.length <= 1000 ? url.href : null;
}
