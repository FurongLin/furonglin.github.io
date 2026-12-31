const test = require('node:test');
const assert = require('node:assert/strict');
const client = require('../assets/pdf-translator.js');

test('only fixed HTTPS API origins or local development origins are accepted', () => {
    assert.equal(client.normaliseApiBase('https://owner-api.vercel.app/'), 'https://owner-api.vercel.app');
    assert.equal(client.normaliseApiBase('http://localhost:8787'), 'http://localhost:8787');
    for (const value of ['http://evil.example', 'https://user:secret@example.com', 'https://example.com/?token=x', 'javascript:alert(1)', 'https://example.com/path', '']) {
        assert.throws(() => client.normaliseApiBase(value));
    }
});

test('all-page mode and inclusive ranges make bounded translation steps', () => {
    assert.deepEqual(client.validateSelection('all', '', '', 2), { start: 1, end: Infinity, batchSize: 2 });
    assert.deepEqual(client.validateSelection('range', '3', '9', '5'), { start: 3, end: 9, batchSize: 5 });
    for (const values of [['range', 0, 3, 2], ['range', 4, 3, 2], ['range', 1.1, 3, 2], ['range', 1, 101, 2], ['all', 1, 5, 6], ['other', 1, 5, 2]]) {
        assert.throws(() => client.validateSelection(...values));
    }
});

test('PDF signature checking rejects renamed HTML files', () => {
    assert.equal(client.isPdfHeader(new TextEncoder().encode('%PDF-1.7\n')), true);
    assert.equal(client.isPdfHeader(new TextEncoder().encode('<html>not a PDF</html>')), false);
    assert.equal(client.isPdfHeader(new TextEncoder().encode('<!doctype html><!-- %PDF- --><script>bad()</script>')), false);
});

test('preview always uses a PDF MIME type, independently of the original file type', async () => {
    const source = new Blob(['%PDF-1.7\nfixture'], { type: 'text/html' });
    const preview = client.makePreviewBlob(source);
    assert.equal(preview.type, 'application/pdf');
    assert.equal(await preview.text(), await source.text());
});

test('reader shows the source first and does not execute an embedded PDF', () => {
    const html = require('node:fs').readFileSync(require('node:path').join(__dirname, '../account/index.html'), 'utf8');
    assert.doesNotMatch(html, /<(?:iframe|embed|object)\b/i);
    assert.match(html, /id="private-workspace" hidden[\s\S]*id="source-scroll"[\s\S]*id="translated-scroll"/);
    assert.match(html, /id="open-original" target="_blank" rel="noopener noreferrer"/);
});

test('partial results use a distinct, safe filename', () => {
    assert.equal(client.downloadName('my/paper.pdf', 'zh-CN', false), 'my_paper.zh-CN.partial.md');
    assert.equal(client.downloadName('paper.pdf', 'en', true), 'paper.en.md');
    assert.equal(client.downloadName('bad\nname.pdf', 'en', true), 'bad_name.en.md');
    assert.equal(client.pdfName('my/paper.pdf', 'zh-CN', false, true), 'my_paper.zh-CN.partial.bilingual.pdf');
    assert.equal(client.pdfName('report.PDF', 'ja', true, false), 'report.ja.translated.pdf');
});

test('page layout requires matching indices and respects truncated and clamped ranges', () => {
    const result = {
        pageCount: 4, startPage: 3, endPage: 4, text: 'Example', complete: true, finishReason: 'STOP',
        pages: [{ page: 3, blocks: [] }, { page: 4, blocks: [] }]
    };
    assert.equal(client.checkBatch(result, 3, 7).complete, true);
    assert.equal(client.checkBatch({ ...result, finishReason: 'MAX_TOKENS' }, 3, 7).complete, false);
    assert.equal(client.checkBatch({ ...result, endPage: 3, pages: result.pages.slice(0, 1) }, 3, 4).complete, false);
    assert.throws(() => client.checkBatch({ ...result, pages: result.pages.toReversed() }, 3, 4));
    assert.throws(() => client.checkBatch(result, 3, 4, 5));
    assert.throws(() => client.checkBatch(result, 2, 4));
});

test('PDF text runs combine on a baseline while preserving column boundaries and coordinates', async () => {
    const { textLines } = await import('../assets/pdf-reader.mjs');
    const run = (x, str) => ({ str, transform: [10, 0, 0, 10, x, 700], width: 30, height: 10, fontName: 'f' });
    const content = {
        items: [run(20, 'First'), run(53, 'line'), run(185, 'Right')],
        styles: { f: { ascent: 0.8, fontFamily: 'Bold' } }
    };
    const view = { width: 250, height: 800, transform: [1, 0, 0, -1, 0, 800], convertToViewportPoint: (x, y) => [x, 800 - y] };
    const lines = textLines(content, view);
    assert.deepEqual(lines.map(line => line.text), ['First line', 'Right']);
    assert.equal(lines[0].box[1], 80);
    assert.equal(lines[0].box[0], 115);
    assert.equal(lines[1].bold, true);
});

test('completed and partial chunks keep their page references and raw text', () => {
    const chunks = [{startPage: 1, endPage: 2, text: '# Translation\n\n<script>literal</script>'}];
    assert.match(client.combineChunks(chunks, 'zh-CN'), /第 1–2 页/);
    assert.match(client.combineChunks(chunks, 'en'), /Pages 1–2/);
    assert.match(client.combineChunks(chunks, 'en'), /<script>literal<\/script>/);
});
