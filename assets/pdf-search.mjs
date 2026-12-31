// Empty Type 3 glyphs leave the page image unchanged. ToUnicode maps their
// one-byte codes to UTF-16BE, including surrogate pairs, without system fonts.
function hex(number, digits) {
    return number.toString(16).padStart(digits, '0').toUpperCase();
}

function registerFont(context, codes, glyph) {
    const names = [];
    const mappings = [];
    for (const [character, code] of codes) {
        names.push('g' + code);
        const utf16 = character.split('').map(unit => hex(unit.charCodeAt(0), 4)).join('');
        mappings.push('<' + hex(code, 2) + '> <' + utf16 + '>');
    }
    const map = [
        '/CIDInit /ProcSet findresource begin', '12 dict begin', 'begincmap',
        '/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def',
        '/CMapName /Search-UCS def', '/CMapType 2 def',
        '1 begincodespacerange', '<00> <FF>', 'endcodespacerange',
        codes.size + ' beginbfchar', ...mappings, 'endbfchar',
        'endcmap', 'CMapName currentdict /CMap defineresource pop', 'end', 'end'
    ];
    return context.register(context.obj({
        Type: 'Font', Subtype: 'Type3',
        FontBBox: [0, -200, 1000, 800], FontMatrix: [0.001, 0, 0, 0.001, 0, 0],
        CharProcs: Object.fromEntries(names.map(name => [name, glyph])),
        Encoding: { Type: 'Encoding', Differences: [1, ...names] },
        FirstChar: 1, LastChar: codes.size, Widths: names.map(() => 1000),
        ToUnicode: context.register(context.flateStream(map.join('\n')))
    }));
}

export function addSearchLayer(pdf, page, lines, { x, width, height }) {
    const { context } = pdf;
    const codes = new Map();
    const operations = ['q', 'BT', '3 Tr'];
    let glyph;
    let fontIndex;
    function finishFont() {
        if (!codes.size) return;
        glyph ??= context.register(context.stream('1000 0 d0'));
        const font = page.node.newFontDictionary('Search', registerFont(context, codes, glyph));
        operations[fontIndex] = font + ' 1 Tf';
        codes.clear();
    }

    for (const { text, box } of lines) {
        const chars = Array.from(text.replace(/\s+/gu, ' ').trim());
        const [top, left, bottom, right] = box;
        if (!chars.length || !box.every(Number.isFinite) || bottom <= top || right <= left) continue;
        const advance = width * (right - left) / (1000 * chars.length);
        const size = height * (bottom - top) / 1000;
        const start = x + width * left / 1000;
        const baseline = height * (1 - bottom / 1000) + size * 0.2;
        operations.push([advance, 0, 0, size, start, baseline].map(v => v.toFixed(5)).join(' ') + ' Tm');
        let run = '';
        for (const char of chars) {
            // Each bfchar section in a CMap can hold up to 100 mappings.
            if (!codes.has(char) && codes.size === 100) {
                if (run) operations.push('<' + run + '> Tj');
                run = '';
                finishFont();
            }
            if (!codes.size) fontIndex = operations.push('') - 1;
            if (!codes.has(char)) codes.set(char, codes.size + 1);
            run += hex(codes.get(char), 2);
        }
        operations.push('<' + run + '> Tj');
    }
    if (!codes.size) return;
    finishFont();
    operations.push('ET', 'Q');
    page.node.addContentStream(context.register(context.flateStream(operations.join('\n'))));
}
