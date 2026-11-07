import { PDFDocument, PageSizes, degrees } from 'pdf-lib';

export async function arrangeLabels(labels, layout = 'center') {
  if (!['center', 'pair'].includes(layout) || !labels.length || labels.length > 10) throw new Error('Choose one to ten labels.');
  const output = await PDFDocument.create();
  const slots = layout === 'pair' ? 2 : 1;
  let target, index = 0;
  for (const label of labels) {
    const bytes = Buffer.from(label, 'base64');
    if (bytes.length > 18_000_000 || bytes.subarray(0, 5).toString() !== '%PDF-') throw new Error('Invalid PDF label.');
    const source = await PDFDocument.load(bytes);
    if (source.getPageCount() > 10) throw new Error('A label PDF has too many pages.');
    for (const page of source.getPages()) {
      if (index % slots === 0) target = output.addPage(PageSizes.A4);
      const embedded = await output.embedPage(page);
      const [width, height] = PageSizes.A4;
      const availableWidth = layout === 'center' ? 360 : width - 48;
      const availableHeight = layout === 'center' ? 500 : height / 2 - 48;
      const rotation = ((page.getRotation().angle % 360) + 360) % 360;
      if (![0, 90, 180, 270].includes(rotation)) throw new Error('Unsupported label rotation.');
      const rotated = rotation === 90 || rotation === 270;
      const labelWidth = rotated ? embedded.height : embedded.width;
      const labelHeight = rotated ? embedded.width : embedded.height;
      const scale = Math.min(1, availableWidth / labelWidth, availableHeight / labelHeight);
      const slotBottom = slots === 2 && index % 2 === 0 ? height / 2 : 0;
      const slotHeight = height / slots;
      const offsets = { 0: [0, 0], 90: [0, embedded.width * scale],
        180: [embedded.width * scale, embedded.height * scale], 270: [embedded.height * scale, 0] };
      target.drawPage(embedded, { x: (width - labelWidth * scale) / 2 + offsets[rotation][0],
        y: slotBottom + (slotHeight - labelHeight * scale) / 2 + offsets[rotation][1],
        width: embedded.width * scale, height: embedded.height * scale, rotate: degrees(-rotation) });
      index++;
    }
  }
  if (output.getPageCount() > 20) throw new Error('Too many output pages.');
  return Buffer.from(await output.save());
}
