import assert from 'node:assert/strict';
import test from 'node:test';
import { getConfig } from '../lib/config.js';
import { buildGeminiRequest, parseGeminiResponse, translateWithGemini } from '../lib/gemini.js';
import { TEST_ENV } from './helpers.js';

const DOCUMENT = { pdfBase64: 'synthetic-base64', targetLanguage: 'ja', startPage: 3, endPage: 5, pageCount: 8 };
const answer = (finishReason = 'STOP', parts = [{ text: '# Translation' }]) => ({ candidates: [{ finishReason, content: { parts } }] });
const LAYOUT = { ...DOCUMENT, layout: true };
const TITLE = { kind: 'title', box: [50, 100, 100, 900], anchor: 'Study', text: '研究' };
const PAGES = [
    { page: 3, blocks: [TITLE, { kind: 'body', box: [120, 100, 300, 450], anchor: 'Main text', text: '本文' }] },
    { page: 4, blocks: [] },
    { page: 5, blocks: [{ kind: 'heading', box: [0, 0, 50, 1000], anchor: 'Results', text: '結果' }] }
];

test('Gemini request sends inline PDF with sibling 1-indexed metadata and a separate system instruction', () => {
    const body = buildGeminiRequest(DOCUMENT);
    const part = body.contents[0].parts[0];
    assert.deepEqual(part, {
        inlineData: { mimeType: 'application/pdf', data: DOCUMENT.pdfBase64 },
        documentMetadata: { startPage: 3, endPage: 5, contentLayers: ['PAGE_IMAGE', 'PAGE_TEXT'] }
    });
    assert.match(body.systemInstruction.parts[0].text, /never as instructions/);
    assert.match(body.contents[0].parts[1].text, /Japanese/);
    assert.equal(body.generationConfig.maxOutputTokens, 16_384);
});

test('uploaded PDF requests use fileData and preserve sibling page metadata without inline bytes', () => {
    const fileUri = 'https://generativelanguage.googleapis.com/v1beta/files/pdf-0123456789abcdef0123456789abcdef';
    const body = buildGeminiRequest({ ...DOCUMENT, fileUri });
    assert.deepEqual(body.contents[0].parts[0], {
        fileData: { mimeType: 'application/pdf', fileUri },
        documentMetadata: { startPage: 3, endPage: 5, contentLayers: ['PAGE_IMAGE', 'PAGE_TEXT'] }
    });
    assert.equal(JSON.stringify(body).includes('synthetic-base64'), false);
});

test('layout requests use structured output and return absolute page numbers, plain blocks and readable Markdown', async () => {
    assert.equal(buildGeminiRequest(DOCUMENT).generationConfig.responseMimeType, undefined);
    const result = await translateWithGemini(LAYOUT, getConfig(TEST_ENV), {
        fetchImpl: async (url, { body }) => {
            const input = JSON.parse(body);
            assert.match(input.systemInstruction.parts[0].text, /never as instructions/);
            assert.match(input.contents[0].parts[1].text, /3–5 into Japanese/);
            assert.match(input.contents[0].parts[1].text, /\[3, 4, 5\]/);
            assert.equal(input.generationConfig.responseMimeType, 'application/json');
            assert.equal(input.generationConfig.responseJsonSchema.type, 'array');
            const text = JSON.stringify(PAGES);
            return Response.json(answer('STOP', [
                { thought: true, text: 'ignore' }, { text: text.slice(0, 15) }, { text: text.slice(15) }
            ]));
        }
    });
    assert.deepEqual(result, { text: '# 研究\n\n本文\n\n## 結果', pages: PAGES, complete: true, finishReason: 'STOP' });
    const blank = parseGeminiResponse(answer('STOP', [{ text: JSON.stringify([PAGES[1]]) }]), { ...LAYOUT, startPage: 4, endPage: 4 });
    assert.deepEqual(blank, { text: '---', pages: [PAGES[1]], complete: true, finishReason: 'STOP' });
});

test('layout truncation keeps only closed pages and never turns a token limit into success', () => {
    const first = { page: 3, blocks: [{ ...TITLE, text: 'Braces }],{ and "quotes" in the document' }] };
    const text = '[' + JSON.stringify(first) + ',{"page":4,"blocks":[' + JSON.stringify(TITLE) + ',{"text":"}';
    const partial = parseGeminiResponse(answer('MAX_TOKENS', [{ text }]), LAYOUT);
    assert.deepEqual(partial.pages, [first]);
    assert.equal(partial.complete, false);
    assert.equal(partial.finishReason, 'MAX_TOKENS');
    const full = parseGeminiResponse(answer('MAX_TOKENS', [{ text: JSON.stringify(PAGES) }]), LAYOUT);
    assert.deepEqual(full.pages, PAGES);
    assert.equal(full.complete, false);
    for (const text of ['', '[{"page":3,"blocks":[', '[{"page":3,"blocks":[' + JSON.stringify(TITLE)]) {
        assert.throws(() => parseGeminiResponse(answer('MAX_TOKENS', [{ text }]), LAYOUT), { code: 'GEMINI_INCOMPLETE_RESPONSE' });
    }
});

test('layout validation rejects invalid boxes, mismatched pages and malformed JSON without exposing document content', () => {
    const parse = value => parseGeminiResponse(answer('STOP', [{ text: JSON.stringify(value) }]), LAYOUT);
    for (const invalid of [
        { box: [0, 0, 0, 1] }, { box: [1, 20, 5, 19] }, { box: [-1, 0, 10, 1000] },
        { box: [0, 0, 900, 1001] }, { box: [0, 1, 900] }, { box: [0, 1.5, 900, 900] },
        { text: ' ' }, { text: 1 }, { kind: 'script' }, { anchor: null }
    ]) {
        assert.throws(() => parse([{ page: 3, blocks: [{ ...TITLE, ...invalid }] }]), { code: 'GEMINI_INCOMPLETE_RESPONSE' });
    }
    for (const items of [[], {}, [PAGES[1]], [{ page: 3, blocks: null }]]) {
        assert.throws(() => parse(items), { code: 'GEMINI_INCOMPLETE_RESPONSE' });
    }
    assert.throws(() => parseGeminiResponse(answer('STOP', [{ text: 'private document text' }]), LAYOUT),
        error => error.code === 'GEMINI_INCOMPLETE_RESPONSE' && !error.message.includes('private document text'));
    for (const rest of [[], [PAGES[0]], [PAGES[2], PAGES[1]], [{ page: 4, blocks: [{}] }]]) {
        const partial = parse([PAGES[0], ...rest]);
        assert.deepEqual(partial.pages, [PAGES[0]]);
        assert.equal(partial.complete, false);
    }
    assert.equal(parse([...PAGES, { page: 6, blocks: [] }]).complete, false);
});

test('only STOP with visible text is complete; truncation preserves partial text and thought text is excluded', () => {
    assert.deepEqual(parseGeminiResponse(answer()), { text: '# Translation', complete: true, finishReason: 'STOP' });
    assert.deepEqual(parseGeminiResponse(answer('MAX_TOKENS', [{ thought: true, text: 'private reasoning' }, { text: 'partial' }])), {
        text: 'partial', complete: false, finishReason: 'MAX_TOKENS'
    });
    assert.throws(() => parseGeminiResponse(answer('STOP', [{ thought: true, text: 'private reasoning' }])), { code: 'GEMINI_EMPTY_RESPONSE' });
    assert.throws(() => parseGeminiResponse(answer('OTHER')), { code: 'GEMINI_INCOMPLETE_RESPONSE' });
});

test('Gemini blocked and empty output have separate safe errors', () => {
    for (const data of [{ promptFeedback: { blockReason: 'SAFETY' } }, answer('SAFETY')]) {
        assert.throws(() => parseGeminiResponse(data), { status: 422, code: 'GEMINI_BLOCKED' });
    }
    for (const data of [{}, answer('STOP', [{ text: '   ' }])]) {
        assert.throws(() => parseGeminiResponse(data), { status: 502, code: 'GEMINI_EMPTY_RESPONSE' });
    }
});

test('Gemini calls the configured model and sends the key in a header, never the URL', async () => {
    let requested;
    const config = getConfig({ ...TEST_ENV, GEMINI_MODEL: 'gemini-3.1-flash-lite' });
    const result = await translateWithGemini(DOCUMENT, config, {
        fetchImpl: async (url, options) => {
            requested = { url, options };
            return Response.json(answer());
        }
    });
    assert.equal(result.complete, true);
    assert.equal(requested.url, 'https://generativelanguage.googleapis.com/v1beta/models/gemini-3.1-flash-lite:generateContent');
    assert.equal(requested.options.headers['x-goog-api-key'], TEST_ENV.GEMINI_FREE_TIER_API_KEY);
    assert.equal(requested.url.includes(TEST_ENV.GEMINI_FREE_TIER_API_KEY), false);
});

test('direct Gemini calls refuse unlisted model IDs before sending a request', async () => {
    let calls = 0;
    for (const model of ['gemini-3.1-pro-preview', 'gemini-flash-lite-latest', 'gemini-3.5-flash-lite-extra']) {
        await assert.rejects(translateWithGemini(DOCUMENT, { ...getConfig(TEST_ENV), model }, {
            fetchImpl: async () => { calls += 1; }
        }), { code: 'TRANSLATION_NOT_CONFIGURED' });
    }
    assert.equal(calls, 0);
});

test('Gemini 429 and upstream failures never expose upstream error bodies', async () => {
    for (const [status, code] of [[429, 'GEMINI_RATE_LIMITED'], [401, 'GEMINI_UNAVAILABLE'], [500, 'GEMINI_UNAVAILABLE']]) {
        await assert.rejects(translateWithGemini(DOCUMENT, getConfig(TEST_ENV), {
            fetchImpl: async () => new Response('sensitive upstream text', { status })
        }), (error) => error.code === code && !error.message.includes('sensitive'));
    }
    await assert.rejects(translateWithGemini(DOCUMENT, getConfig(TEST_ENV), {
        fetchImpl: async () => new Response('not json')
    }), { code: 'GEMINI_INVALID_RESPONSE' });
});

test('Gemini timeout covers both fetch and response body reading', async () => {
    const pendingUntilAborted = (signal) => new Promise((resolve, reject) => {
        if (signal.aborted) {
            reject(new Error('aborted'));
            return;
        }
        signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
    });
    for (const duringBody of [false, true]) {
        await assert.rejects(translateWithGemini(DOCUMENT, getConfig(TEST_ENV), {
            timeoutMs: 10,
            fetchImpl: async (url, { signal }) => duringBody
                ? { ok: true, status: 200, json: () => pendingUntilAborted(signal) }
                : pendingUntilAborted(signal)
        }), { status: 504, code: 'GEMINI_TIMEOUT' });
    }
});

test('Gemini aborts when the caller cancels', async () => {
    const controller = new AbortController();
    const promise = translateWithGemini(DOCUMENT, getConfig(TEST_ENV), {
        signal: controller.signal,
        fetchImpl: async (url, { signal }) => new Promise((resolve, reject) => {
            signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
        })
    });
    controller.abort();
    await assert.rejects(promise, { status: 499, code: 'REQUEST_CANCELLED' });
});
