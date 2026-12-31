import { paintTranslation } from './pdf-layout.mjs';

const base = new URL('./vendor/pdfjs-6.5.438/', import.meta.url).href;

// PDF.js may split a single line into runs at font, colour and spacing changes.
// Work in displayed page coordinates (including the crop box and rotation).
export function textLines({ items, styles }, viewport) {
    const lines = [];
    for (const item of items) {
        if (!item.str?.trim() || !item.width) continue;
        const [a, b, , , x, y] = item.transform;
        const [u, v, w, z] = viewport.transform;
        // Leave vertical labels and rotated artwork to the model's visual boxes.
        if (a * u + b * w <= 0 || Math.abs(a * v + b * z) > 0.1 * Math.hypot(a, b)) continue;
        const [left, baseline] = viewport.convertToViewportPoint(x, y);
        const scale = Math.hypot(u, v);
        const size = item.height * scale;
        if (!(size > 0)) continue;
        const style = styles[item.fontName] || {};
        const ascent = Math.min(1.1, Math.max(0.65, style.ascent || 0.82));
        const top = baseline - ascent * size;
        const right = left + item.width * scale;
        const bottom = baseline + size * 0.23;
        const bold = /bold|black|heavy/i.test(style.fontFamily || '');
        const prev = lines.at(-1);
        const gap = left - (prev?.right || 0);
        if (prev && Math.abs(prev.baseline - baseline) < size * 0.28 && gap >= -size * 0.25 && gap < size * 0.9) {
            prev.text += (gap > size * 0.15 && !prev.text.endsWith(' ') ? ' ' : '') + item.str;
            prev.right = right;
            prev.top = Math.min(prev.top, top);
            prev.bottom = Math.max(prev.bottom, bottom);
        } else {
            lines.push({ text: item.str, top, left, bottom, right, baseline, bold });
        }
    }
    const units = value => Math.max(0, Math.min(value * 1000, 1000));
    return lines.map(({ text, top, left, bottom, right, bold }) => ({
        text: text.trim(), bold,
        box: [units(top / viewport.height), units(left / viewport.width), units(bottom / viewport.height), units(right / viewport.width)]
    })).filter(({ box }) => box[2] > box[0] && box[3] > box[1]);
}

export async function openDocument(file, signal) {
    const pdfjs = await import(base + 'pdf.min.mjs');
    pdfjs.GlobalWorkerOptions.workerSrc = base + 'pdf.worker.min.mjs';
    const data = new Uint8Array(await file.arrayBuffer());
    signal.throwIfAborted();
    const task = pdfjs.getDocument({
        data, verbosity: 0,
        cMapUrl: base + 'cmaps/', cMapPacked: true,
        standardFontDataUrl: base + 'standard_fonts/',
        wasmUrl: base + 'wasm/', iccUrl: base + 'iccs/'
    });
    signal.addEventListener('abort', () => { void task.destroy().catch(() => {}); }, { once: true });
    return task.promise;
}

export async function renderPage(pdf, { page, blocks }, language, signal) {
    signal.throwIfAborted();
    const original = await pdf.getPage(page);
    signal.throwIfAborted();
    const view = original.getViewport({ scale: 1 });
    const { width, height } = view;
    // Cap memory even for poster-size or very long pages. Only the active
    // spread and (during export) one off-screen spread need a canvas.
    const scale = Math.min(4800 / Math.max(width, height), Math.sqrt(4_000_000 / (width * height)));
    const viewport = original.getViewport({ scale });
    const source = document.createElement('canvas');
    const translated = document.createElement('canvas');
    source.width = translated.width = Math.max(1, Math.round(viewport.width));
    source.height = translated.height = Math.max(1, Math.round(viewport.height));
    const canvasContext = source.getContext('2d', { alpha: false, willReadFrequently: true });
    const task = original.render({ canvasContext, viewport });
    const cancel = () => task.cancel();
    signal.addEventListener('abort', cancel, { once: true });
    try {
        const content = original.getTextContent().catch(() => null);
        await task.promise;
        const text = await content;
        signal.throwIfAborted();
        const lines = text ? textLines(text, view) : [];
        const translation = [];
        const warnings = paintTranslation(source, translated, blocks, lines, language, line => translation.push(line));
        return { source, translated, lines, translation, width, height, warnings };
    } finally {
        signal.removeEventListener('abort', cancel);
        original.cleanup();
    }
}

// Expose selectable text without inserting any model-provided markup.
export function paper(canvas, lines, language) {
    const sheet = document.createElement('div');
    sheet.className = 'paper';
    sheet.lang = language;
    canvas.setAttribute('aria-hidden', 'true');
    sheet.append(canvas);
    const metrics = document.createElement('canvas').getContext('2d');
    metrics.font = '100px sans-serif';
    for (const { text, box: [top, left, bottom, right] } of lines) {
        const line = document.createElement('span');
        line.textContent = text;
        const aspect = (right - left) * canvas.width / ((bottom - top) * canvas.height);
        const stretch = aspect * 100 / metrics.measureText(text).width;
        if (!(stretch > 0 && Number.isFinite(stretch))) continue;
        line.style.top = top / 10 + '%';
        line.style.left = left / 10 + '%';
        line.style.fontSize = (bottom - top) * canvas.height / canvas.width / 10 + 'cqw';
        line.style.transform = 'scaleX(' + stretch + ')';
        sheet.append(line);
    }
    return sheet;
}

async function jpeg(canvas) {
    const blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/jpeg', 0.94));
    if (!blob) throw new Error('PDF_EXPORT_FAILED');
    return blob.arrayBuffer();
}

export async function buildPdf(pdf, pages, language, bilingual, signal, progress) {
    const { PDFDocument, rgb } = await import('./vendor/pdf-lib-1.17.1.esm.min.js');
    const { addSearchLayer } = await import('./pdf-search.mjs');
    const output = await PDFDocument.create();
    const gap = 10;
    for (const [index, page] of pages.entries()) {
        signal.throwIfAborted();
        progress(index + 1, pages.length);
        const spread = await renderPage(pdf, page, language, signal);
        const { width, height } = spread;
        const offset = bilingual ? width + gap : 0;
        const result = output.addPage([width + offset, height]);
        const draw = async (canvas, lines, x) => {
            const bitmap = await output.embedJpg(await jpeg(canvas));
            signal.throwIfAborted();
            result.drawImage(bitmap, { x, y: 0, width, height });
            addSearchLayer(output, result, lines, { x, width, height });
            canvas.width = 0;
        };
        if (bilingual) {
            await draw(spread.source, spread.lines, 0);
            result.drawRectangle({ x: width, y: 0, width: gap, height, color: rgb(0.90, 0.92, 0.94) });
        } else {
            spread.source.width = 0;
        }
        await draw(spread.translated, spread.translation, offset);
    }
    signal.throwIfAborted();
    return new Blob([await output.save()], { type: 'application/pdf' });
}
