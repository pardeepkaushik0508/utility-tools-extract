import { parentPort, workerData } from 'node:worker_threads';
import { getDocumentProxy } from 'unpdf';
import type { PdfText } from './pdf.extractor.ts';

/** Runs in its own thread, with its own memory limit: a hostile file can only end this thread. */
const { bytes, maxPages } = workerData as { bytes: Uint8Array; maxPages: number };

interface Item {
  str: string;
  width: number;
  hasEOL: boolean;
  transform: number[];
}

/** Joins the text pieces of one printed line; a wide gap between them is a column border. */
function toLines(items: Item[]): string[] {
  const lines: string[] = [];
  let line = '';
  let y = NaN;
  let end = 0;
  for (const { str, width, transform } of items) {
    if (!str.trim()) continue;
    const size = Math.hypot(transform[2] ?? 0, transform[3] ?? 0) || 10;
    const [left, bottom] = [transform[4] ?? 0, transform[5] ?? 0];
    if (Math.abs(bottom - y) > size / 2 || left < end - size) {
      if (line) lines.push(line);
      line = '';
      y = bottom;
    } else if (line) {
      const gap = left - end;
      line += gap > size * 1.2 ? ' | ' : gap > size * 0.15 ? ' ' : '';
    }
    line += str;
    end = left + width;
  }
  if (line) lines.push(line);
  return lines;
}

let result: PdfText;
try {
  // Text only: nothing is rendered, and scripts, attachments and links in the file are never used.
  const pdf = await getDocumentProxy(bytes, { verbosity: 0 });
  const pages: string[] = [];
  for (let n = 1; n <= Math.min(pdf.numPages, maxPages); n++) {
    const page = await pdf.getPage(n);
    const { items } = await page.getTextContent();
    pages.push(toLines(items.filter((i) => 'str' in i)).join('\n'));
    page.cleanup();
  }
  result = {
    pages,
    truncated: pdf.numPages > maxPages,
    // Scanned documents have pages but next to no text.
    problem: pages.join('').replace(/\s/g, '').length < 40 ? 'NO_TEXT' : null,
  };
} catch (err) {
  const problem = (err as Error).name === 'PasswordException' ? 'ENCRYPTED' : 'DAMAGED';
  result = { pages: [], truncated: false, problem };
}
parentPort!.postMessage(result);
