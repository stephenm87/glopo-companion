const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ORIGINAL_ENV = {
    SUPABASE_URL: process.env.SUPABASE_URL,
    SUPABASE_PUBLISHABLE_KEY: process.env.SUPABASE_PUBLISHABLE_KEY,
};
const originalFetch = global.fetch;

function createMemoryStore(backing = new Map(), { throwOnGet = false, throwOnSet = false } = {}) {
    return {
        async get(key) {
            if (throwOnGet) throw new Error('Blobs get error');
            return backing.has(key) ? JSON.parse(JSON.stringify(backing.get(key))) : null;
        },
        async setJSON(key, value) {
            if (throwOnSet) throw new Error('Blobs set error');
            backing.set(key, JSON.parse(JSON.stringify(value)));
        },
    };
}

function event(overrides = {}) {
    return {
        httpMethod: 'POST',
        headers: {},
        body: '{}',
        ...overrides,
    };
}

test.beforeEach(() => {
    process.env.SUPABASE_URL = 'https://example.supabase.co';
    process.env.SUPABASE_PUBLISHABLE_KEY = 'publishable-key';
});

test.afterEach(() => {
    global.fetch = originalFetch;
});

test.after(() => {
    if (ORIGINAL_ENV.SUPABASE_URL === undefined) delete process.env.SUPABASE_URL;
    else process.env.SUPABASE_URL = ORIGINAL_ENV.SUPABASE_URL;
    if (ORIGINAL_ENV.SUPABASE_PUBLISHABLE_KEY === undefined) delete process.env.SUPABASE_PUBLISHABLE_KEY;
    else process.env.SUPABASE_PUBLISHABLE_KEY = ORIGINAL_ENV.SUPABASE_PUBLISHABLE_KEY;
});

test('rejects requests without a bearer token', async () => {
    const { protectEndpoint } = require('../security');
    const result = await protectEndpoint(event(), { store: createMemoryStore() });

    assert.equal(result.response.statusCode, 401);
});

test('rejects unsupported methods before authentication', async () => {
    const { protectEndpoint } = require('../security');
    const result = await protectEndpoint(event({ httpMethod: 'DELETE' }), { store: createMemoryStore() });

    assert.equal(result.response.statusCode, 405);
});

test('answers approved-origin preflight requests with authorization headers', async () => {
    const { protectEndpoint } = require('../security');
    const result = await protectEndpoint(event({
        httpMethod: 'OPTIONS',
        headers: { origin: 'http://localhost:3000' },
    }));

    assert.equal(result.response.statusCode, 204);
    assert.equal(result.response.headers['Access-Control-Allow-Origin'], 'http://localhost:3000');
    assert.match(result.response.headers['Access-Control-Allow-Headers'], /Authorization/);
});

test('validates the bearer token with Supabase Auth and writes durable Blobs quota', async () => {
    let request;
    global.fetch = async (url, init) => {
        request = { url, init };
        return {
            ok: true,
            json: async () => ({ id: 'user-1', email: 'user@example.com', email_confirmed_at: '2026-01-01T00:00:00Z' }),
        };
    };

    const backing = new Map();
    const { protectEndpoint } = require('../security');
    const result = await protectEndpoint(event({
        headers: { authorization: 'Bearer access-token' },
    }), { scope: 'analyze-essay', store: createMemoryStore(backing) });

    assert.equal(result.user.email, 'user@example.com');
    assert.equal(request.url, 'https://example.supabase.co/auth/v1/user');
    assert.equal(request.init.headers.Authorization, 'Bearer access-token');
    assert.equal(request.init.headers.apikey, 'publishable-key');
    assert.ok([...backing.keys()].some(k => k.startsWith('user/analyze-essay/')));
    assert.ok([...backing.keys()].some(k => k.startsWith('daily/global-ai/')));
});

test('rejects invalid tokens reported by Supabase Auth', async () => {
    global.fetch = async () => ({
        ok: false,
    });

    const { protectEndpoint } = require('../security');
    const result = await protectEndpoint(event({
        headers: { authorization: 'Bearer access-token' },
    }), { store: createMemoryStore() });

    assert.equal(result.response.statusCode, 401);
});

test('rejects unapproved browser origins while allowing deploy previews', async () => {
    const { protectEndpoint } = require('../security');
    const blocked = await protectEndpoint(event({
        headers: { origin: 'https://attacker.example' },
    }));
    assert.equal(blocked.response.statusCode, 403);

    const preview = await protectEndpoint(event({
        httpMethod: 'OPTIONS',
        headers: { origin: 'https://deploy-preview-24--glopocompanion.netlify.app' },
    }));
    assert.equal(preview.response.statusCode, 204);
    assert.equal(preview.response.headers['Access-Control-Allow-Origin'], 'https://deploy-preview-24--glopocompanion.netlify.app');
});

test('rate limits repeated requests across durable Blobs store and enforces UTC daily spend cap', async () => {
    global.fetch = async () => ({
        ok: true,
        json: async () => ({ id: 'rate-test-user', email: 'user@example.com' }),
    });

    const backing = new Map();
    const { protectEndpoint } = require('../security');
    const authenticatedEvent = event({
        headers: { authorization: 'Bearer access-token' },
    });

    const first = await protectEndpoint(authenticatedEvent, {
        maxRequests: 1,
        scope: 'opvl-score',
        store: createMemoryStore(backing),
    });
    const second = await protectEndpoint(authenticatedEvent, {
        maxRequests: 1,
        scope: 'opvl-score',
        store: createMemoryStore(backing),
    });

    assert.equal(first.user.id, 'rate-test-user');
    assert.equal(second.response.statusCode, 429);
    assert.ok(second.response.headers['Retry-After']);

    // Daily cap refuses even a fresh user across another endpoint when cap reached
    global.fetch = async () => ({
        ok: true,
        json: async () => ({ id: 'second-user', email: 'student2@example.com' }),
    });
    const capped = await protectEndpoint(authenticatedEvent, {
        maxRequests: 20,
        scope: 'peel-review',
        env: { ...process.env, GLOPO_AI_DAILY_CAP: '1' },
        store: createMemoryStore(backing),
    });
    assert.equal(capped.response.statusCode, 429);
    assert.match(capped.response.body, /Daily usage limit/i);
});

test('fails closed with 503 when Blobs store is unavailable and isolates production vs deploy-preview stores', async () => {
    global.fetch = async () => ({
        ok: true,
        json: async () => ({ id: 'u-blobs', email: 'u@example.com' }),
    });

    const { protectEndpoint, resolveRateLimitStore } = require('../security');
    const readFail = await protectEndpoint(event({
        headers: { authorization: 'Bearer tok' },
    }), { store: createMemoryStore(new Map(), { throwOnGet: true }) });
    assert.equal(readFail.response.statusCode, 503);

    const writeFail = await protectEndpoint(event({
        headers: { authorization: 'Bearer tok' },
    }), { store: createMemoryStore(new Map(), { throwOnSet: true }) });
    assert.equal(writeFail.response.statusCode, 503);

    let prodCalls = 0;
    let previewCalls = 0;
    let connected = 0;
    await resolveRateLimitStore({
        event: { blobs: 'encoded-context' },
        env: { CONTEXT: 'production' },
        connectLambdaFn: () => { connected += 1; },
        getStoreFn: () => { prodCalls += 1; return createMemoryStore(); },
        getDeployStoreFn: () => { previewCalls += 1; return createMemoryStore(); },
    });
    await resolveRateLimitStore({
        event: { blobs: 'encoded-context' },
        env: { CONTEXT: 'deploy-preview' },
        connectLambdaFn: () => { connected += 1; },
        getStoreFn: () => { prodCalls += 1; return createMemoryStore(); },
        getDeployStoreFn: () => { previewCalls += 1; return createMemoryStore(); },
    });
    assert.equal(connected, 2);
    assert.equal(prodCalls, 1);
    assert.equal(previewCalls, 1);
});

test('enforces pre-parse body byte limit (413) and optional email/domain allow-list with hashed logs', async () => {
    const origWarn = console.warn;
    const warnings = [];
    console.warn = (...args) => warnings.push(JSON.stringify(args));

    try {
        global.fetch = async () => ({
            ok: true,
            json: async () => ({ id: 'u-oversize', email: 'student@school.edu', email_confirmed_at: '2026-01-01T00:00:00Z' }),
        });
        const { protectEndpoint } = require('../security');
        const oversized = await protectEndpoint(event({
            headers: { authorization: 'Bearer tok' },
            body: 'x'.repeat(2048),
        }), { maxBodyBytes: 1024, store: createMemoryStore() });
        assert.equal(oversized.response.statusCode, 413);

        // Allow-list rejects unconfirmed or unlisted accounts without logging raw email
        global.fetch = async () => ({
            ok: true,
            json: async () => ({ id: 'u-denied', email: 'secret-student@blocked.example', email_confirmed_at: '2026-01-01T00:00:00Z' }),
        });
        const denied = await protectEndpoint(event({
            headers: { authorization: 'Bearer tok' },
        }), {
            scope: 'analyze-essay',
            env: { ...process.env, ALLOWED_SIGNIN_DOMAINS: 'school.edu' },
            store: createMemoryStore(),
        });
        assert.equal(denied.response.statusCode, 403);
        assert.ok(!warnings.join('\n').includes('secret-student@blocked.example'));
        assert.ok(warnings.join('\n').includes('userHash'));
    } finally {
        console.warn = origWarn;
    }
});

test('every paid endpoint passes an explicit scope to protectEndpoint', () => {
    const fnDir = path.resolve(__dirname, '..');
    const paidEndpoints = [
        'analyze-essay.js',
        'analyze-image-essay.js',
        'command-term-check.js',
        'compare-research.js',
        'find-cases.js',
        'generate-intro.js',
        'grammar-check.js',
        'opvl-score.js',
        'peel-review.js',
        'semantic-search.js',
        'solution-research.js',
    ];
    for (const file of paidEndpoints) {
        const src = fs.readFileSync(path.join(fnDir, file), 'utf8');
        const expectedScope = file.replace(/\.js$/, '');
        assert.ok(
            src.includes(`scope: '${expectedScope}'`),
            `${file} must pass scope: '${expectedScope}' to protectEndpoint`,
        );
    }
});
