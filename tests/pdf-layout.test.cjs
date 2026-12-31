const test = require('node:test');
const assert = require('node:assert/strict');
const { paintTranslation } = require('../assets/pdf-layout.mjs');

// Record canvas operations with stable text metrics independent of installed fonts.
function render(blocks, lines = [], shade = 255) {
    const calls = [];
    const selection = [];
    const pixels = new Uint8ClampedArray(1000 * 800 * 4).fill(shade);
    if (shade !== 255) {
        for (let i = 3; i < pixels.length; i += 4) pixels[i] = 255;
    }
    const source = { getContext: () => ({ getImageData: () => ({ data: pixels }) }) };
    const ctx = {
        drawImage(image) { assert.equal(image, source); calls.push({ type: 'copy' }); },
        save() {},
        restore() {},
        measureText(text) {
            const size = Number(this.font.match(/([\d.]+)px/)[1]);
            return { width: Array.from(text).reduce((n, ch) => n + (ch.codePointAt(0) < 128 ? size / 2 : size), 0) };
        },
        fillRect(x, y, w, h) { calls.push({ type: 'mask', x, y, w, h, color: this.fillStyle }); },
        fillText(text, x, y) { calls.push({ type: 'text', text, x, y, color: this.fillStyle, font: this.font }); }
    };
    const target = { width: 1000, height: 800, getContext: () => ctx };
    const warnings = paintTranslation(source, target, blocks, lines, 'zh-CN', row => selection.push(row));
    assert.equal(calls[0].type, 'copy');
    const masks = calls.filter(call => call.type === 'mask');
    const drawn = calls.filter(call => call.type === 'text');
    assert.deepEqual(calls.slice(1), [...masks, ...drawn]);
    assert.deepEqual(selection.map(row => row.text), drawn.map(row => row.text));
    return { masks, drawn, selection, warnings };
}

test('an image-only page survives unchanged', () => {
    assert.deepEqual(render([]), { masks: [], drawn: [], selection: [], warnings: 0 });
});

test('PDF line anchors correct vertical drift, retaining figures and column boundaries', () => {
    const { masks, drawn, selection, warnings } = render([
        { kind: 'title', box: [30, 110, 65, 890], anchor: 'ＮＥＷ: results', text: '最新结果' },
        { kind: 'body', box: [155, 90, 193, 510], anchor: 'A paragraph', text: '左栏正文' },
        { kind: 'body', box: [204, 540, 223, 900], anchor: 'Other', text: '右栏正文' }
    ], [
        { text: 'New results', box: [80, 100, 115, 900] },
        { text: 'A paragraph', box: [200, 100, 218, 465] },
        { text: 'Other', box: [200, 540, 218, 900] },
        { text: 'ending here.', box: [221, 100, 239, 260] },
        { text: 'Plot labels', box: [250, 300, 266, 540] }
    ]);
    assert.equal(warnings, 0);
    assert.equal(masks.length, 4);
    assert.ok(masks.every(mask => mask.y + mask.h < 200));
    assert.match(drawn[0].font, /^700 /);
    const [title, left, right] = selection;
    assert.equal(title.box[0], 80);
    assert.equal(title.box[1] + title.box[3], 1000);
    assert.equal(left.box[1], 100);
    assert.equal(right.box[1], 540);
});

test('scanned pages use normalized boxes and contrast text against local paper', () => {
    const { masks, drawn, selection } = render([
        { kind: 'body', box: [100, 90, 150, 420], text: '<script>literal</script>' }
    ], [], 24);
    assert.deepEqual(masks, [{ type: 'mask', x: 90, y: 80, w: 330, h: 40, color: 'rgb(24,24,24)' }]);
    assert.equal(drawn[0].color, '#fff');
    assert.equal(selection[0].text, '<script>literal</script>');
});

test('slightly short list boxes capture the final line but leave following artwork alone', () => {
    const { masks, selection } = render([
        { kind: 'list', box: [150, 100, 178, 400], anchor: 'Item text', text: '• 列表标题\n换行后有缩进' }
    ], [
        { text: '• Item text', box: [150, 100, 170, 400] },
        { text: 'continued', box: [175, 120, 195, 280] },
        { text: 'y = 2x', box: [200, 100, 220, 200] }
    ]);
    assert.equal(masks.length, 2);
    assert.equal(selection[0].box[1], 100);
    assert.equal(selection[1].box[1], 120);
});

test('CJK lines and long identifiers fit in their block without truncation', () => {
    const text = '研究方法，结果与讨论。\n' + 'Identifier'.repeat(10) + '研究😀'.repeat(8);
    const { selection, warnings } = render([{ kind: 'table', box: [300, 100, 320, 160], text }]);
    assert.equal(warnings, 1);
    assert.equal(selection.map(line => line.text).join(''), text.replace('\n', ''));
    assert.ok(selection.every(({ box: [top, left, bottom, right] }) =>
        top >= 300 && left >= 100 && bottom <= 320 && right <= 160));
});

test('CJK punctuation stays with the preceding character on a line break', () => {
    const { selection } = render([{ kind: 'body', box: [100, 20, 132, 49], text: '甲乙丙，丁' }]);
    assert.deepEqual(selection.map(row => row.text), ['甲乙', '丙，丁']);
});

test('overlapping model regions are separated and flagged for review', () => {
    const { warnings, selection: [a, b] } = render([
        { kind: 'body', box: [500, 100, 520, 900], text: '第一行' },
        { kind: 'body', box: [505, 100, 530, 900], text: '第二行' }
    ]);
    assert.equal(warnings, 2);
    assert.ok(a.box[2] <= b.box[0]);
});
