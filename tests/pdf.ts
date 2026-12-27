import { PDFDocument, PDFHexString, StandardFonts } from 'pdf-lib';

/** A page is a list of lines; a line is text or the cells of a table row. */
export async function makePdf(pages: (string | string[])[][], encrypted = false): Promise<Buffer> {
  const pdf = await PDFDocument.create();
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  for (const lines of pages) {
    const page = pdf.addPage([800, 800]);
    lines.forEach((line, row) =>
      [line].flat().forEach((text, column) => {
        page.drawText(text, { x: 40 + column * 150, y: 760 - row * 20, size: 10, font });
      }),
    );
  }
  if (encrypted) {
    const { context } = pdf;
    const hex = (n: number) => PDFHexString.of('ab'.repeat(n));
    const lock = { Filter: 'Standard', V: 1, R: 2, O: hex(32), U: hex(32), P: -4 };
    context.trailerInfo.Encrypt = context.register(context.obj(lock));
    context.trailerInfo.ID = context.obj([hex(16), hex(16)]);
  }
  return Buffer.from(await pdf.save({ useObjectStreams: false }));
}

/** A scan: each page is only a picture. */
export async function makeScan(...pngs: Buffer[]): Promise<Buffer> {
  const pdf = await PDFDocument.create();
  for (const png of pngs) {
    const image = await pdf.embedPng(png);
    pdf.addPage([595, 842]).drawImage(image, { x: 0, y: 0, width: 595, height: 842 });
  }
  return Buffer.from(await pdf.save());
}
