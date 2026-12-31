const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '../assets/pdf-translator.js'), 'utf8');
const instant = Date.UTC(2026, 10, 19);
const owner = { name: 'Owner', email: 'owner@example.test', exp: instant / 1000 + 30 * 86400 };
const reply = (body, status = 200) => ({ ok: status >= 200 && status < 300, status, json: async () => body });
const unsigned = () => reply({ error: { code: 'AUTH_REQUIRED' } }, 401);
const flush = async () => { for (let turn = 0; turn < 4; turn++) await new Promise(setImmediate); };

function harness(session, translate) {
    const calls = [];
    const timers = new Map();
    const windowEvents = new Map();
    const documentEvents = new Map();
    const broadcasts = [];
    let receiveMessage;
    const elements = new Map();
    const clock = { now: instant };
    const google = { loads: 0, buttons: 0, callback: null };
    let timerId = 0;

    function element() {
        const events = new Map();
        return {
            hidden: false, disabled: false, value: '', checked: false, textContent: '', dataset: {}, files: [],
            classList: { toggle() {} }, style: { setProperty() {} }, focus() {}, scrollTo() {},
            setAttribute(name, value) { this[name] = value; },
            addEventListener(type, handler) { events.set(type, handler); },
            emit(type, event = {}) { return events.get(type)?.({ target: this, preventDefault() {}, ...event }); },
            removeAttribute(name) { delete this[name]; },
            replaceChildren(...children) { this.children = children; },
            append() {}, remove() {},
            getBoundingClientRect() { return { width: 260 }; }
        };
    }

    const byId = id => {
        if (!elements.has(id)) elements.set(id, element());
        return elements.get(id);
    };
    byId('page-mode').value = 'range';
    byId('page-start').value = '1';
    byId('page-end').value = '1';
    byId('batch-size').value = '1';
    byId('target-language').value = 'zh-CN';

    const window = {
        BroadcastChannel: class {
            postMessage(data) { broadcasts.push(data); }
            addEventListener(type, handler) { if (type === 'message') receiveMessage = handler; }
        },
        PDF_TRANSLATOR_CONFIG: { apiBaseUrl: 'https://owner-api.example.test' },
        addEventListener(type, handler) { windowEvents.set(type, handler); }
    };
    const document = {
        readyState: 'complete', visibilityState: 'visible',
        documentElement: { lang: 'en' },
        getElementById: byId,
        createElement: element,
        createDocumentFragment: element,
        createTextNode: text => ({ textContent: text }),
        addEventListener(type, handler) { documentEvents.set(type, handler); },
        head: { append(script) {
            google.loads++;
            queueMicrotask(() => {
                window.google = { accounts: { id: {
                    initialize(options) { google.callback = options.callback; },
                    renderButton() { google.buttons++; },
                    disableAutoSelect() {}
                } } };
                script.onload();
            });
        } }
    };
    class BrowserURL extends URL {}
    BrowserURL.createObjectURL = () => 'blob:local-document';
    BrowserURL.revokeObjectURL = () => {};
    class BrowserDate extends Date { static now() { return clock.now; } }
    class FileReader {
        readAsDataURL(file) {
            file.arrayBuffer().then(bytes => {
                this.result = `data:application/pdf;base64,${Buffer.from(bytes).toString('base64')}`;
                this.onload();
            });
        }
    }
    const config = { signInReady: true, googleClientId: 'public-client-id', translationReady: true, maxPdfBytes: 2097152, maxPagesPerBatch: 5 };
    vm.runInNewContext(source, {
        window, document, URL: BrowserURL, Date: BrowserDate, Blob, FileReader,
        AbortController, AbortSignal, DOMException,
        MutationObserver: class { observe() {} },
        localStorage: { getItem() { throw new Error('Auth must not use localStorage'); }, setItem() { throw new Error('Auth must not use localStorage'); } },
        setTimeout(callback, delay) { const id = ++timerId; timers.set(id, { callback, delay }); return id; },
        clearTimeout(id) { timers.delete(id); },
        async fetch(url, options) {
            const call = { path: new URL(url).pathname, options };
            calls.push(call);
            if (call.path === '/api/config') return reply(config);
            if (call.path === '/api/session') return session(call);
            if (call.path === '/api/translate') return translate ? translate(call) :
                reply({ pageCount: 1, endPage: 1, text: 'Translation', complete: true, finishReason: 'STOP' });
            throw new Error(`Unexpected request ${call.path}`);
        }
    });
    return { calls, timers, clock, google, byId, windowEvents, documentEvents, document, broadcasts, receiveMessage };
}

test('structured translations retain absolute pages, mode and zoom, then clear on sign-out in another tab', async () => {
    const app = harness(() => reply(owner), call => {
        const { startPage, endPage, layout } = JSON.parse(call.options.body);
        assert.equal(layout, true);
        assert.equal(startPage, endPage);
        return reply({
            startPage, endPage, pageCount: 8, text: 'Page ' + startPage, complete: true, finishReason: 'STOP',
            pages: [{ page: startPage, blocks: [{ kind: 'title', text: 'Chapter', anchor: 'Chapter', box: [30, 30, 70, 530] }] }]
        });
    });
    await flush();
    const file = new Blob(['%PDF-1.7\nfixture'], { type: 'application/pdf' });
    file.name = 'fixture.pdf';
    await app.byId('pdf-file').emit('change', { target: { files: [file] } });
    app.byId('page-start').value = '3';
    app.byId('page-end').value = '4';
    app.byId('privacy-consent').checked = true;
    await app.byId('translate-form').emit('submit');
    assert.equal(app.byId('reader-page').value, 3);
    assert.equal(app.byId('previous-page').disabled, true);
    assert.equal(app.byId('next-page').disabled, false);
    assert.equal(app.byId('download-bilingual').disabled, false);
    app.byId('mode-translated').emit('click');
    assert.equal(app.byId('source-page').hidden, true);
    app.byId('zoom-in').emit('click');
    assert.equal(app.byId('zoom-value').textContent, '125%');
    app.byId('mode-text').emit('click');
    assert.equal(app.byId('page-controls').hidden, false);
    await app.byId('next-page').emit('click');
    assert.equal(app.byId('reader-page').value, 4);
    assert.equal(app.byId('next-page').disabled, true);
    app.byId('mode-bilingual').emit('click');
    assert.equal(app.byId('source-page').hidden, false);
    assert.equal(app.byId('zoom-value').textContent, '125%');
    app.receiveMessage({ data: 'signout' });
    assert.equal(app.byId('private-workspace').hidden, true);
    assert.equal(app.byId('result-title').textContent, '');
    assert.equal(app.byId('translation-output').children.length, 0);
    assert.equal(app.broadcasts.length, 0);
});

test('restores the remembered owner before loading Google and caps a 30-day timer safely', async () => {
    const app = harness(() => reply(owner));
    assert.equal(app.byId('private-workspace').hidden, true);
    await flush();
    assert.equal(app.byId('private-workspace').hidden, false);
    assert.equal(app.google.loads, 0);
    assert.equal(app.calls.at(-1).options.credentials, 'include');
    assert.equal(app.calls.at(-1).options.headers.Authorization, undefined);
    assert.equal([...app.timers.values()][0].delay, 2147483647);
});

test('an anonymous restore is a normal sign-in state and Google bearer is used only for exchange', async () => {
    let signedIn = false;
    const app = harness(call => {
        if (call.options.headers.Authorization) signedIn = true;
        return signedIn ? reply(owner) : unsigned();
    });
    await flush();
    assert.equal(app.byId('private-workspace').hidden, true);
    assert.equal(app.byId('auth-note').textContent, 'Sign in with the site owner’s Google account.');
    assert.equal(app.byId('status-message').textContent, '');
    assert.equal(app.google.loads, 1);
    await app.google.callback({ credential: 'in-memory-google-token' });
    assert.equal(app.byId('private-workspace').hidden, false);
    const requests = app.calls.filter(call => call.path === '/api/session');
    assert.equal(requests.length, 3);
    assert.equal(requests[1].options.headers.Authorization, 'Bearer in-memory-google-token');
    assert.equal(requests[2].options.headers.Authorization, undefined);
    assert.ok(app.calls.every(call => call.options.credentials === 'include'));

    const file = new Blob(['%PDF-1.7\nfixture'], { type: 'application/pdf' });
    file.name = 'fixture.pdf';
    await app.byId('pdf-file').emit('change', { target: { files: [file] } });
    app.byId('privacy-consent').checked = true;
    await app.byId('translate-form').emit('submit');
    const translated = app.calls.find(call => call.path === '/api/translate');
    assert.ok(translated);
    assert.equal(JSON.parse(translated.options.body).layout, true);
    assert.equal(app.byId('mode-text')['aria-pressed'], 'true');
    assert.equal(app.byId('download-bilingual').disabled, true);
    assert.equal(app.byId('result-section').hidden, false);
    assert.equal(translated.options.credentials, 'include');
    assert.equal(translated.options.headers.Authorization, undefined);
});

test('cookie rejection and a forbidden Google account never reveal PDF tools', async () => {
    for (const status of [200, 403]) {
        const app = harness(call => call.options.headers.Authorization ? reply(status === 200 ? owner : { error: { code: 'ACCOUNT_NOT_ALLOWED' } }, status) : unsigned());
        await flush();
        await app.google.callback({ credential: 'in-memory-google-token' });
        assert.equal(app.byId('private-workspace').hidden, true);
        assert.equal(app.byId('translator-fields').disabled, true);
        assert.match(app.byId('auth-note').textContent, status === 200 ? /sign in/i : /not allowed/);
    }
});

test('sign-out clears local documents first and offers a retry when cookie removal fails', async () => {
    let attempts = 0;
    const app = harness(call => {
        if (JSON.parse(call.options.body).action !== 'signout') return reply(owner);
        if (++attempts === 1) throw new Error('offline');
        return reply({ signedOut: true });
    });
    await flush();
    app.byId('open-original').href = 'blob:old-preview';
    app.byId('source-scroll').replaceChildren('source');
    app.byId('translated-scroll').replaceChildren('translation');
    app.byId('sign-out').emit('click');
    assert.equal(app.byId('private-workspace').hidden, true);
    assert.equal(app.byId('open-original').href, undefined);
    assert.equal(app.byId('source-scroll').children.length, 0);
    assert.equal(app.byId('translated-scroll').children.length, 0);
    assert.equal(app.byId('result-section').hidden, true);
    await flush();
    assert.equal(app.byId('account-info').hidden, false);
    assert.equal(app.byId('sign-out').disabled, false);
    assert.equal(app.broadcasts.length, 0);
    assert.equal(app.google.loads, 0);
    assert.match(app.byId('auth-note').textContent, /select Sign out again/);
    app.byId('sign-out').emit('click');
    await flush();
    assert.equal(attempts, 2);
    assert.deepEqual(app.broadcasts, ['signout']);
    assert.equal(app.byId('account-info').hidden, true);
    assert.equal(app.google.loads, 1);
    assert.ok(app.calls.every(call => !call.options.headers.Authorization));
});

test('returning from bfcache revalidates the cookie without signing out or restoring old documents', async () => {
    let valid = true;
    const app = harness(() => valid ? reply(owner) : unsigned());
    await flush();
    app.byId('open-original').href = 'blob:old-preview';
    app.byId('source-scroll').replaceChildren('source');
    app.byId('translated-scroll').replaceChildren('translation');
    app.windowEvents.get('pagehide')();
    assert.equal(app.byId('private-workspace').hidden, true);
    assert.equal(app.byId('open-original').href, undefined);
    assert.equal(app.byId('source-scroll').children.length, 0);
    assert.equal(app.byId('translated-scroll').children.length, 0);
    assert.equal(app.byId('result-section').hidden, true);
    valid = false;
    app.windowEvents.get('pageshow')({ persisted: true });
    await flush();
    assert.equal(app.byId('private-workspace').hidden, true);
    assert.equal(app.google.loads, 1);
    assert.ok(app.calls.filter(call => call.path === '/api/session').every(call => JSON.parse(call.options.body).action !== 'signout'));
});

test('a late session response after pagehide cannot reveal private tools', async () => {
    let resolve;
    const app = harness(() => new Promise(done => { resolve = done; }));
    await flush();
    app.windowEvents.get('pagehide')();
    resolve(reply(owner));
    await flush();
    assert.equal(app.byId('private-workspace').hidden, true);
    assert.equal(app.google.loads, 0);
});

test('leaving during sign-out preserves a retry instead of silently restoring the cookie', async () => {
    let resolve;
    const app = harness(call => JSON.parse(call.options.body).action === 'signout' ? new Promise(done => { resolve = done; }) : reply(owner));
    await flush();
    app.byId('sign-out').emit('click');
    app.windowEvents.get('pagehide')();
    resolve(reply({ signedOut: true }));
    await flush();
    app.windowEvents.get('pageshow')({ persisted: true });
    await flush();
    assert.equal(app.byId('private-workspace').hidden, true);
    assert.equal(app.byId('account-info').hidden, false);
    assert.equal(app.byId('sign-out').disabled, false);
    assert.match(app.byId('auth-note').textContent, /select Sign out again/);
    assert.equal(app.calls.filter(call => call.path === '/api/session').length, 2);
});

test('30-day sessions rearm the timer then clear access on expiry', async () => {
    const app = harness(() => reply(owner));
    await flush();
    const first = [...app.timers.values()][0];
    app.clock.now += first.delay;
    first.callback();
    assert.equal(app.byId('private-workspace').hidden, false);
    const next = [...app.timers.values()][0];
    assert.equal(next.delay, owner.exp * 1000 - app.clock.now);
    app.clock.now = owner.exp * 1000;
    next.callback();
    await flush();
    assert.equal(app.byId('private-workspace').hidden, true);
    assert.ok(app.calls.some(call => JSON.parse(call.options.body || '{}').action === 'signout'));
});
