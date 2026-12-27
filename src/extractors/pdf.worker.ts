import { parentPort, workerData } from 'node:worker_threads';
import { getDocumentProxy, renderPageAsImage } from 'unpdf';
import type { PdfText } from './pdf.extractor.ts';

/** Runs in its own thread, with its own memory limit: a hostile file can only end this thread. */
const { bytes, maxPages, ocrPages, languageDir } = workerData as {
  bytes: Uint8Array;
  maxPages: number;
  ocrPages: number;
  languageDir: string;
};
/** Larger pictures are refused: 40 million pixels is an A4 page at 600 dpi. */
const MAX_IMAGE_PIXELS = 40_000_000;
/** Pages are drawn at 200 dpi, or less when that would need more than this. */
const MAX_CANVAS_PIXELS = 8_000_000;

interface Piece {
  str: string;
  left: number;
  right: number;
  bottom: number;
  size: number;
}

/** Some documents draw a page again and again in overlapping parts; keep the widest copy of each. */
function withoutRepeats(pieces: Piece[]): Piece[] {
  const kept: Piece[] = [];
  let repeats = 0;
  for (const p of [...pieces].sort((a, b) => b.right - b.left - (a.right - a.left))) {
    const isRepeat = kept.some(
      (k) =>
        Math.abs(k.bottom - p.bottom) < Math.min(k.size, p.size) / 3 &&
        Math.min(k.right, p.right) - Math.max(k.left, p.left) > (p.right - p.left) * 0.6,
    );
    if (isRepeat) repeats++;
    else kept.push(p);
  }
  // Bold print is often two copies; only a page that is really drawn twice loses its own order.
  if (repeats < 10 || repeats < pieces.length / 5) return pieces;
  return kept.sort((a, b) =>
    Math.abs(a.bottom - b.bottom) < Math.min(a.size, b.size) / 3
      ? a.left - b.left
      : b.bottom - a.bottom,
  );
}

/** Joins the text pieces of one printed line; a wide gap between them is a column border. */
function toLines(pieces: Piece[]): string[] {
  const lines: string[] = [];
  let line = '';
  let y = NaN;
  let end = 0;
  for (const { str, left, right, bottom, size } of pieces) {
    if (Math.abs(bottom - y) > size / 2 || left < end - size) {
      if (line) lines.push(line);
      line = '';
      y = bottom;
    } else if (line) {
      const gap = left - end;
      line += gap > size * 1.2 ? ' | ' : gap > size * 0.15 ? ' ' : '';
    }
    line += str;
    end = right;
  }
  if (line) lines.push(line);
  return lines;
}

const letters = (text: string) => text.replace(/\s/g, '').length;
/**
 * Hindi typed in an old font such as Kruti Dev is Latin letters that only look like Hindi. These are
 * its most common words: का की के है में से और नहीं.
 */
const LEGACY = /(?<![A-Za-z])(?:dk|dh|ds|gS|gSa|esa|ls|vkSj|ugha)(?![A-Za-z])/g;
const needsOcr = (text: string) => letters(text) < 20 || (text.match(LEGACY)?.length ?? 0) >= 5;

/** Replaces the text of the given pages by what recognition reads in their picture. */
async function recognise(
  pdf: Awaited<ReturnType<typeof getDocumentProxy>>,
  pages: string[],
  wanted: number[],
): Promise<void> {
  const { createWorker } = await import('tesseract.js');
  // English first: with Hindi first, digits are often misread.
  const reader = await createWorker(['eng', 'hin'], 1, {
    langPath: languageDir,
    cacheMethod: 'none',
  });
  for (const n of wanted) {
    const page = await pdf.getPage(n);
    const { width, height } = page.getViewport({ scale: 1 });
    const scale = Math.min(200 / 72, Math.sqrt(MAX_CANVAS_PIXELS / (width * height)));
    const picture = await renderPageAsImage(pdf, n, {
      canvasImport: () => import('@napi-rs/canvas'),
      scale,
      // The page itself, and what transparent parts of it need.
      maxCanvasPixels: MAX_CANVAS_PIXELS * 3,
    });
    page.cleanup();
    const { data } = await reader.recognize(
      Buffer.from(picture),
      {},
      { text: false, blocks: true },
    );
    const lines = (data.blocks ?? []).flatMap((b) => b.paragraphs.flatMap((p) => p.lines));
    pages[n - 1] = lines
      .flatMap(({ words, bbox }) =>
        toLines(
          words.map((w) => ({
            str: w.text,
            left: w.bbox.x0,
            right: w.bbox.x1,
            bottom: 0,
            size: bbox.y1 - bbox.y0,
          })),
        ),
      )
      .join('\n');
  }
  await reader.terminate();
}

const send = (result: PdfText, more = false) => parentPort!.postMessage({ result, more });
try {
  // Scripts, attachments and links in the file are never used.
  const pdf = await getDocumentProxy(bytes, { verbosity: 0, maxImageSize: MAX_IMAGE_PIXELS });
  const pages: string[] = [];
  for (let n = 1; n <= Math.min(pdf.numPages, maxPages); n++) {
    const page = await pdf.getPage(n);
    const { items } = await page.getTextContent();
    const pieces = items.flatMap((i) => {
      if (!('str' in i) || !i.str.trim()) return [];
      const [, , c = 0, d = 0, left = 0, bottom = 0] = i.transform as number[];
      return [{ str: i.str, left, right: left + i.width, bottom, size: Math.hypot(c, d) || 10 }];
    });
    pages.push(toLines(withoutRepeats(pieces)).join('\n'));
    page.cleanup();
  }
  const unread = pages.flatMap((text, i) => (needsOcr(text) ? [i + 1] : []));
  const result = (ocr: number[]): PdfText => ({
    // Old-font text that was not recognised is noise, not something to search for facts.
    pages: pages.map((text, i) => (unread.includes(i + 1) && !ocr.includes(i + 1) ? '' : text)),
    truncated: pdf.numPages > maxPages,
    problem: null,
    ocr: ocr.filter((n) => letters(pages[n - 1]!) >= 20),
    unread: unread.filter((n) => !ocr.includes(n)),
  });
  const judged = (r: PdfText): PdfText =>
    letters(r.pages.join('')) < 40 ? { ...r, pages: [], problem: 'NO_TEXT' } : r;
  const wanted = unread.slice(0, ocrPages);
  if (wanted.length) {
    // If recognition fails or takes too long, this much is known.
    send(judged(result([])), true);
    // Then the message above is the answer: this thread ends without another one.
    await recognise(pdf, pages, wanted).catch(() => process.exit());
  }
  send(judged(result(wanted)));
} catch (err) {
  const problem = (err as Error).name === 'PasswordException' ? 'ENCRYPTED' : 'DAMAGED';
  send({ pages: [], truncated: false, problem });
}
