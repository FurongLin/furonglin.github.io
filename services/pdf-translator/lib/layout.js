import { ApiError } from './errors.js';

const KINDS = ['title', 'heading', 'body', 'caption', 'table', 'list', 'footer'];

export const LAYOUT_INSTRUCTION = [
    'Return a JSON array of pages in the exact order requested, including blank pages. Use absolute one-based PDF page indices, ignoring printed page numbers.',
    'Use both the page image and text layer. Read scanned text from the image. Translate each visible text block once, in reading order.',
    'Use separate blocks for titles, headings, paragraphs, list items, captions, footnotes and individual table cells. Do not split a paragraph at every line break or combine columns or pages.',
    'Draw a tight non-overlapping box around each original text block. Measure against the entire displayed page including margins, after rotation.',
    'Keep figures, plots, standalone equations and table borders outside all boxes. They remain visible in the original page background. Do translate their surrounding captions.',
    'For pages with no translatable text use an empty blocks array. Use only plain translated text, without Markdown, HTML, explanations or commentary.'
].join(' ');

const blockSchema = {
    type: 'object',
    properties: {
        box: {
            type: 'array', minItems: 4, maxItems: 4,
            items: { type: 'integer', minimum: 0, maximum: 1000 },
            description: '[top, left, bottom, right], normalized to 0–1000, measured from the top-left of this page.'
        },
        kind: { type: 'string', enum: KINDS },
        anchor: { type: 'string', description: 'Copy the first 4–6 original words (or first 12 characters for CJK) verbatim, shorter for short blocks. Empty if illegible.' },
        text: { type: 'string', description: 'Complete plain text translation of this block.' }
    },
    required: ['box', 'kind', 'anchor', 'text']
};

export const LAYOUT_SCHEMA = {
    type: 'array',
    items: {
        type: 'object',
        properties: {
            page: { type: 'integer' },
            blocks: { type: 'array', items: blockSchema }
        },
        required: ['page', 'blocks']
    }
};

// A token limit may cut the last object in half. Only close the outer array
// after a whole page, ignoring braces in quoted or escaped document text.
function closedPages(text) {
    let depth = 0;
    let quoted = false;
    let end = 0;
    for (let i = 0; i < text.length; i++) {
        const char = text[i];
        if (quoted && char === '\\') i++;
        else if (char === '"') quoted = !quoted;
        else if (!quoted && char === '{') depth++;
        else if (!quoted && char === '}') {
            depth--;
            if (depth === 0) end = i + 1;
        }
    }
    return end ? JSON.parse(text.slice(0, end) + ']') : [];
}

function validBlock(block) {
    const box = block?.box;
    return Array.isArray(box) && box.length === 4 &&
        box.every(value => Number.isInteger(value) && value >= 0 && value <= 1000) &&
        box[0] < box[2] && box[1] < box[3] &&
        KINDS.includes(block.kind) && typeof block.anchor === 'string' && block.anchor.length <= 256 &&
        typeof block.text === 'string' && block.text.trim() && block.text.length <= 32_768;
}

function markdown({ kind, text }) {
    if (kind === 'title') return '# ' + text;
    if (kind === 'heading') return '## ' + text;
    if (kind === 'list' && !/^([-*+] |\d+[.)] )/.test(text)) return '- ' + text;
    return text;
}

export function parseLayout(text, finishReason, { startPage, endPage }) {
    const incomplete = new ApiError(502, 'GEMINI_INCOMPLETE_RESPONSE', 'Gemini could not finish the page layout. Try fewer pages.');
    let items;
    try {
        items = finishReason === 'MAX_TOKENS' ? closedPages(text) : JSON.parse(text);
    } catch {
        throw incomplete;
    }
    if (!Array.isArray(items)) throw incomplete;

    const pages = [];
    const expected = endPage - startPage + 1;
    for (const item of items) {
        if (pages.length >= expected || item?.page !== startPage + pages.length ||
            !Array.isArray(item.blocks) || !item.blocks.every(validBlock)) break;
        const blocks = item.blocks.map(({ box, kind, anchor, text }) => ({
            box, kind, anchor: anchor.trim(), text: text.trim()
        }));
        pages.push({ page: item.page, blocks });
    }
    if (!pages.length) throw incomplete;
    return {
        pages,
        text: pages.flatMap(page => page.blocks.map(markdown)).join('\n\n') || '---',
        complete: finishReason === 'STOP' && pages.length === expected && items.length === expected,
        finishReason
    };
}
