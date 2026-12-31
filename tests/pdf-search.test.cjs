const test = require('node:test');
const assert = require('node:assert/strict');
const { pathToFileURL } = require('node:url');
const { join } = require('node:path');

test('image PDF search preserves text and offsets in each column', async () => {
    const { PDFDocument } = await import('../assets/vendor/pdf-lib-1.17.1.esm.min.js');
    const { addSearchLayer } = await import('../assets/pdf-search.mjs');
    const pdf = await PDFDocument.create();
    const page = pdf.addPage([1200, 800]);
    const longText = Array.from({ length: 158 }, (_, i) => String.fromCodePoint(0x4e00 + i)).join('');
    const box = [100, 50, 130, 680];
    const text = 'Search (PDF) <#1> / 研究 𠀀';
    addSearchLayer(pdf, page, [{ box, text }], { x: 0, width: 600, height: 800 });
    addSearchLayer(pdf, page, [
        { box, text: '简体中文' },
        { box: [200, 50, 205, 930], text: longText }
    ], { x: 600, width: 600, height: 800 });

    // PDF.js references these browser constructors at import time. Text
    // extraction works in Node without a drawing surface or native canvas.
    globalThis.DOMMatrix ??= class {};
    globalThis.ImageData ??= class {};
    globalThis.Path2D ??= class {};
    const pdfjs = await import('../assets/vendor/pdfjs-6.5.438/pdf.min.mjs');
    const worker = join(__dirname, '../assets/vendor/pdfjs-6.5.438/pdf.worker.min.mjs');
    pdfjs.GlobalWorkerOptions.workerSrc = pathToFileURL(worker).href;
    const task = pdfjs.getDocument({ data: await pdf.save() });
    try {
        const doc = await task.promise;
        const firstPage = await doc.getPage(1);
        const { items } = await firstPage.getTextContent();
        const extract = right => items.filter(item => (item.transform[4] >= 600) === right)
            .map(item => item.str).join('').trim();
        assert.equal(extract(false), text);
        assert.equal(extract(true), '简体中文' + longText);
        const chinese = items.find(item => item.str === '简体中文');
        assert.equal(chinese.transform[4], 630);
        assert.equal(chinese.width, 378);
        assert.equal(chinese.height, 24);
    } finally {
        await task.destroy();
    }
});
