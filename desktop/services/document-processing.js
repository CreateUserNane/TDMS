const fs = require('node:fs/promises');
const path = require('node:path');
const mammoth = require('mammoth');
const sharp = require('sharp');
const { createWorker } = require('tesseract.js');

let ocrWorker;

async function pdfText(filePath, ocrScanned = false) {
  const { getDocument } = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const data = new Uint8Array(await fs.readFile(filePath));
  const pdf = await getDocument({ data, useSystemFonts: true }).promise;
  const pages = [];
  for (let pageNo = 1; pageNo <= pdf.numPages; pageNo++) {
    const page = await pdf.getPage(pageNo);
    const content = await page.getTextContent();
    let pageText = '';
    let previousY;
    for (const item of content.items) {
      const y = item.transform?.[5];
      if (pageText) pageText += item.hasEOL || (y !== undefined && previousY !== undefined && Math.abs(y - previousY) > 2) ? '\n' : ' ';
      pageText += item.str || '';
      if (y !== undefined) previousY = y;
    }
    pages.push(pageText);
  }
  const embedded = pages.join('\n').trim();
  if (embedded || !ocrScanned) return { text: embedded, confidence: null, status: embedded ? 'complete' : 'no-text' };
  const { createCanvas } = require('@napi-rs/canvas');
  const worker = await getOcrWorker();
  const ocrPages = [], confidence = [];
  for (let pageNo = 1; pageNo <= pdf.numPages; pageNo++) {
    const page = await pdf.getPage(pageNo);
    const viewport = page.getViewport({ scale: 1.6 });
    const canvas = createCanvas(Math.ceil(viewport.width), Math.ceil(viewport.height));
    await page.render({ canvasContext: canvas.getContext('2d'), viewport }).promise;
    const result = await worker.recognize(canvas.toBuffer('image/png'));
    ocrPages.push(result.data.text.trim());
    if (Number.isFinite(result.data.confidence)) confidence.push(result.data.confidence);
  }
  const text = ocrPages.join('\n').trim();
  return { text, confidence: confidence.length ? confidence.reduce((sum, value) => sum + value, 0) / confidence.length : null, status: text ? 'complete' : 'no-text' };
}

async function docxText(filePath) {
  const result = await mammoth.extractRawText({ path: filePath });
  return result.value.trim();
}

async function getOcrWorker() {
  if (ocrWorker) return ocrWorker;
  const packageRoot = path.dirname(require.resolve('tesseract.js/package.json'));
  const dataRoot = path.dirname(require.resolve('@tesseract.js-data/eng/package.json'));
  ocrWorker = await createWorker('eng', 1, {
    workerPath: path.join(packageRoot, 'src', 'worker-script', 'node', 'index.js'),
    corePath: path.dirname(require.resolve('tesseract.js-core/tesseract-core-simd-lstm.wasm.js')),
    langPath: path.join(dataRoot, '4.0.0_best_int'),
    cacheMethod: 'none'
  });
  return ocrWorker;
}

async function imageText(filePath) {
  const image = await fs.readFile(filePath);
  const metadata = await sharp(image, { animated: true }).metadata();
  const pageCount = metadata.pages || 1;
  const worker = await getOcrWorker();
  const pages = [];
  const confidence = [];
  for (let page = 0; page < pageCount; page++) {
    const png = await sharp(image, { page }).rotate().png().toBuffer();
    const result = await worker.recognize(png);
    pages.push(result.data.text.trim());
    if (Number.isFinite(result.data.confidence)) confidence.push(result.data.confidence);
  }
  return { text: pages.join('\n').trim(), confidence: confidence.length ? confidence.reduce((sum, value) => sum + value, 0) / confidence.length : null };
}

async function extractDocument(filePath, extension, options = {}) {
  let text;
  switch (extension.toLowerCase()) {
    case '.pdf': return pdfText(filePath, options.ocrScannedPdf === true);
    case '.docx': text = await docxText(filePath); return { text, confidence: null, status: text ? 'complete' : 'no-text' };
    case '.tif': case '.tiff': case '.jpg': case '.jpeg': case '.png': {
      const result = await imageText(filePath); return { ...result, status: result.text ? 'complete' : 'no-text' };
    }
    default: throw new Error(`Unsupported document type: ${extension}`);
  }
}

async function closeOcrWorker() {
  if (ocrWorker) { await ocrWorker.terminate(); ocrWorker = undefined; }
}

module.exports = { extractDocument, closeOcrWorker };
