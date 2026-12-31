// Geometry from both Gemini and the PDF text layer uses [top, left, bottom, right]
// in thousandths of the displayed page. Work in pixels until emitting selection boxes.
function rect([top, left, bottom, right], width, height) {
    return { x: left * width / 1000, y: top * height / 1000, r: right * width / 1000, b: bottom * height / 1000 };
}

function normalize(text) {
    return (text || '').normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
}

function intersection(a, b) {
    const w = Math.min(a.r, b.r) - Math.max(a.x, b.x);
    const h = Math.min(a.b, b.b) - Math.max(a.y, b.y);
    return w > 0 && h > 0 ? w * h : 0;
}

function alignBlocks(blocks, lines, width, height) {
    const rows = lines.map(line => ({ ...rect(line.box, width, height), key: normalize(line.text), bold: line.bold }));
    const regions = blocks.map(block => {
        const area = rect(block.box, width, height);
        const anchor = normalize(block.anchor).slice(0, 20);
        // A paragraph's opening words are more reliable than estimated geometry.
        // Limit the search to its neighbourhood to disambiguate repeated text.
        let first;
        let distance = 0.12;
        for (const row of rows) {
            const n = Math.min(anchor.length, row.key.length);
            if (!n || (n < 4 && anchor !== row.key) || !row.key.startsWith(anchor.slice(0, n))) continue;
            const d = Math.abs(row.x - area.x) / width + Math.abs(row.y - area.y) / height;
            if (d >= distance) continue;
            distance = d;
            first = row;
        }
        if (first) {
            area.b += first.y - area.y;
            area.y = first.y;
            area.x = Math.min(first.x, area.x);
            area.r = Math.max(first.r, area.r);
        }
        return { ...block, area, first, rows: [] };
    });

    // Assign each PDF line once. Independent per-paragraph lookups can erase a
    // caption twice, or pull a neighbouring column into the wrong paragraph.
    for (const row of rows.sort((a, b) => a.y - b.y || a.x - b.x)) {
        let owner;
        let best = 0.42;
        for (const region of regions) {
            const fraction = intersection(region.area, row) / ((row.r - row.x) * (row.b - row.y));
            const score = region.first === row ? 2 : fraction;
            if (score > best) {
                best = score;
                owner = region;
            }
        }
        // A box ending a fraction of a line too early would otherwise leave
        // the last sentence in the original language. Admit only a contiguous
        // run at the same margin and size, after other blocks have first pick.
        if (!owner && row.key) {
            const h = row.b - row.y;
            owner = regions.find(({ area, rows, kind }) => {
                const prev = rows.at(-1);
                return (kind === 'body' || kind === 'list' || kind === 'caption') && prev &&
                    row.y >= prev.b - h * 0.2 && row.y <= prev.b + h * 0.55 &&
                    row.y < area.b && Math.abs(prev.b - prev.y - h) < h * 0.2 &&
                    Math.abs(area.x - row.x) < h * 2 && row.r <= area.r + h * 2;
            });
        }
        if (owner) owner.rows.push(row);
    }
    for (const region of regions) {
        if (!region.rows.length) continue; // Scanned text has no PDF coordinates.
        const area = { x: width, r: 0, y: height, b: 0 };
        for (const row of region.rows) {
            area.x = Math.min(area.x, row.x);
            area.r = Math.max(area.r, row.r);
            area.y = Math.min(area.y, row.y);
            area.b = Math.max(area.b, row.b);
        }
        region.area = area;
    }
    return regions;
}

function separateOverlaps(regions) {
    for (let i = 0; i < regions.length; i++) {
        const a = regions[i].area;
        for (let j = i + 1; j < regions.length; j++) {
            const b = regions[j].area;
            const overlap = intersection(a, b);
            if (!overlap) continue;
            if (overlap > 0.2 * Math.min((a.r - a.x) * (a.b - a.y), (b.r - b.x) * (b.b - b.y))) {
                regions[i].dense = regions[j].dense = true;
            }
            const dx = Math.abs(a.x + a.r - b.x - b.r) / (a.r - a.x + b.r - b.x);
            const dy = Math.abs(a.y + a.b - b.y - b.b) / (a.b - a.y + b.b - b.y);
            const [start, end] = dx > dy ? ['x', 'r'] : ['y', 'b'];
            const [before, after] = a[start] + a[end] <= b[start] + b[end] ? [a, b] : [b, a];
            const split = (Math.max(a[start], b[start]) + Math.min(a[end], b[end])) / 2;
            before[end] = after[start] = split;
        }
    }
}

// Sample both paper and ink locally to retain coloured headings and dark panels.
function palette(data, width, area) {
    const counts = new Map();
    let paper = { count: 0, color: '#fff', light: 255 };
    for (let i = 0; i < 48; i++) {
        const x = Math.floor(area.x + (area.r - area.x) * (i + 0.5) / 48);
        for (let j = 0; j < 12; j++) {
            const y = Math.floor(area.y + (area.b - area.y) * (j + 0.5) / 12);
            const pos = (y * width + x) * 4;
            if (data[pos + 3] !== 255) continue;
            const r = data[pos], g = data[pos + 1], b = data[pos + 2];
            const key = (r >> 4) * 256 + (g >> 4) * 16 + (b >> 4);
            if (!counts.has(key)) {
                counts.set(key, { count: 0, color: `rgb(${r},${g},${b})`, light: 0.299 * r + 0.587 * g + 0.114 * b });
            }
            const shade = counts.get(key);
            if (++shade.count > paper.count) paper = shade;
        }
    }
    let contrast = 110;
    let ink = paper.light < 137 ? '#fff' : '#151923';
    let total = 0;
    for (const shade of counts.values()) {
        const diff = Math.abs(shade.light - paper.light);
        total += diff * shade.count;
        if (shade.count >= 3 && diff > contrast) {
            ink = shade.color;
            contrast = diff;
        }
    }
    return { paper: paper.color, ink, coverage: total / (48 * 12 * contrast) };
}

function erase(ctx, data, width, region) {
    // Only remove text runs when available; keep rules, illustrations, and
    // white space around short final lines intact. Scans use the estimated box.
    const masks = region.rows.length ? region.rows : [region.area];
    for (const area of masks) {
        const { paper, ink, coverage } = palette(data, width, area);
        region.ink ??= ink;
        // PDF.js may expose only a generic family even for embedded bold fonts.
        if (coverage > 0.245 && /\p{Script=Latin}{4}/u.test(area.key || '')) area.bold = true;
        ctx.fillStyle = paper;
        const pad = region.rows.length ? (area.b - area.y) * 0.06 : 0;
        // Ink can extend beyond a run's advance, notably the end of an italic f.
        const x = Math.floor(area.x - pad * 2);
        const y = Math.floor(area.y - pad);
        ctx.fillRect(x, y, Math.ceil(area.r + pad * 2) - x, Math.ceil(area.b + pad) - y);
    }
}

const scales = { title: 0.029, heading: 0.018, body: 0.012, list: 0.012, table: 0.011, caption: 0.0105, footer: 0.01 };
const families = {
    'zh-CN': '"Microsoft YaHei", "PingFang SC", "Noto Sans CJK SC"',
    ja: '"Yu Gothic", "Hiragino Sans", "Noto Sans CJK JP"',
    ko: '"Malgun Gothic", "Apple SD Gothic Neo", "Noto Sans CJK KR"'
};

function wrap(tokens, limit, measure) {
    const lines = [];
    let line = '';
    let used = 0;
    function flush() {
        lines.push(line.trimEnd());
        line = '';
        used = 0;
    }
    function append(word) {
        const length = measure(word);
        if (line && used + length > limit) flush();
        if (!line && !word.trim()) return;
        line += word;
        used += length;
    }
    for (const word of tokens) {
        if (word === '\n') flush();
        else if (measure(word) > limit) {
            for (const character of word) append(character);
        } else append(word);
    }
    if (line) flush();
    return lines;
}

function typeset(ctx, region, width, height, language, onLine) {
    const { kind, rows, area, text } = region;
    const indent = kind === 'list' && rows.length > 1 ? Math.min(rows[1].x - area.x, (area.r - area.x) * 0.15) : 0;
    const w = area.r - area.x - indent;
    const h = area.b - area.y;
    if (w <= 0 || h <= 0) return 1;
    const bold = kind === 'title' || kind === 'heading' || rows.filter(row => row.bold).length > rows.length / 2;
    const fallback = families[language] ? families[language] + ', ' : '';
    const font = size => `${bold ? 700 : 400} ${size}px Arial, ${fallback}sans-serif`;
    const sizes = rows.map(row => row.b - row.y).sort((a, b) => a - b);
    const ideal = sizes.length ? sizes[Math.floor(sizes.length / 2)] : height * scales[kind];
    const leading = 1.23;
    // Measure once at a reference scale, then search for the largest size
    // that fits the whole translation. Never cut a paragraph off at the margin.
    ctx.font = font(100);
    const cache = new Map();
    const measure = word => {
        if (!cache.has(word)) cache.set(word, ctx.measureText(word).width / 100);
        return cache.get(word);
    };
    // Preserve Latin words, pair CJK punctuation with its neighbouring glyph,
    // and keep explicit line breaks (e.g. a multi-line table cell).
    const tokens = text.trim().match(/\n|[^\S\n]+|[“‘（【《「『(]?(?:[\p{Script=Latin}\p{M}\p{N}'’]+|.)[。、,，；;：:！？!?.%）】」』”’》)]*/gu) || [];
    let size = 0;
    let max = Math.min(ideal, h);
    let lines;
    for (let attempt = 0; attempt < 12; attempt++) {
        const candidate = attempt === 0 ? max : (size + max) / 2;
        const test = wrap(tokens, w / candidate, measure);
        if (candidate * (1 + leading * (test.length - 1)) <= h) {
            size = candidate;
            lines = test;
            if (!attempt) break;
        } else max = candidate;
    }
    if (!lines) {
        // An exceptionally narrow box can require more than 12 halvings.
        size = h / (leading * text.length);
        lines = wrap(tokens, w / size, measure);
    }
    ctx.fillStyle = region.ink;
    ctx.font = font(size);
    const center = Math.abs(area.x + area.r - width) < width * 0.06 && ['title', 'heading', 'caption', 'footer'].includes(kind);
    let y = area.y;
    if (lines.length === 1 && rows.length <= 1) y += (h - size) / 2;
    for (const [index, line] of lines.entries()) {
        if (line) {
            const length = Math.min(w, ctx.measureText(line).width);
            const x = center ? area.x + (w - length) / 2 : area.x + (index ? indent : 0);
            ctx.fillText(line, x, y + size / 2, w);
            onLine({ text: line, box: [y * 1000 / height, x * 1000 / width, (y + size) * 1000 / height, (x + length) * 1000 / width] });
        }
        y += size * leading;
    }
    return Number(region.dense || size < ideal * 0.62 || size < height * 0.007);
}

export function paintTranslation(sourceCanvas, targetCanvas, blocks, lines, language, onLine = () => {}) {
    const { width, height } = targetCanvas;
    const ctx = targetCanvas.getContext('2d');
    ctx.drawImage(sourceCanvas, 0, 0, width, height);
    if (!blocks.length) return 0;
    const regions = alignBlocks(blocks, lines, width, height);
    const { data } = sourceCanvas.getContext('2d').getImageData(0, 0, width, height);
    ctx.save();
    try {
        // Complete every mask before drawing so later masks never cover translations.
        for (const region of regions) erase(ctx, data, width, region);
        separateOverlaps(regions);
        ctx.textAlign = 'left';
        ctx.textBaseline = 'middle';
        let dense = 0;
        for (const region of regions) dense += typeset(ctx, region, width, height, language, onLine);
        return dense;
    } finally {
        ctx.restore();
    }
}
