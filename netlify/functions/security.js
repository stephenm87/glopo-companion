const crypto = require('node:crypto');

let cachedBlobsModulePromise = null;
async function loadBlobsModule() {
    if (!cachedBlobsModulePromise) {
        cachedBlobsModulePromise = import('@netlify/blobs');
    }
    return cachedBlobsModulePromise;
}

const RATE_LIMIT_STORE_NAME = 'glopo-companion-rate-limits';
const RATE_WINDOW_MS = 15 * 60 * 1000;
const BAD_TOKEN_WINDOW_MS = 15 * 60 * 1000;
const BAD_TOKEN_MAX_CHECKS = 60;
const DEFAULT_MAX_BODY_BYTES = 64 * 1024;
const DEFAULT_GLOBAL_DAILY_CAP = 500;
const ACCOUNT_NOT_ALLOWED_MESSAGE = 'This account is not authorized to use AI study tools. Contact your teacher or administrator.';

const DEFAULT_ALLOWED_ORIGINS = [
    'https://glopocompanion.netlify.app',
    'http://localhost:3000',
    'http://localhost:5173',
    'http://localhost:8888',
];
const DEPLOY_PREVIEW_ORIGIN = /^https:\/\/deploy-preview-\d+--glopocompanion\.netlify\.app$/;

const badTokenBuckets = new Map();
let lastBadTokenPrunedAt = 0;

function readEnv(name, env = process.env) {
    if (env === process.env && typeof globalThis.Netlify?.env?.get === 'function') {
        const value = globalThis.Netlify.env.get(name);
        if (typeof value === 'string') return value;
    }
    return env?.[name];
}

function getHeader(event, name) {
    const headers = event?.headers || {};
    if (typeof headers.get === 'function') {
        return headers.get(name) || headers.get(name.toLowerCase()) || '';
    }
    return headers[name] || headers[name.toLowerCase()] || headers[name.toUpperCase()] || '';
}

function getClientIp(event) {
    return getHeader(event, 'x-nf-client-connection-ip')
        || getHeader(event, 'client-ip')
        || getHeader(event, 'x-forwarded-for').split(',')[0]?.trim()
        || '';
}

function hashIdentifier(value) {
    return crypto.createHash('sha256').update(String(value || '')).digest('hex').slice(0, 16);
}

function allowedOrigins(env = process.env) {
    const raw = readEnv('ALLOWED_ORIGINS', env) || '';
    const configured = raw
        .split(',')
        .map(origin => origin.trim())
        .filter(Boolean);
    return new Set([...DEFAULT_ALLOWED_ORIGINS, ...configured]);
}

function isAllowedOrigin(origin, env = process.env) {
    return !origin || allowedOrigins(env).has(origin) || DEPLOY_PREVIEW_ORIGIN.test(origin);
}

function responseHeaders(event, env = process.env) {
    const origin = getHeader(event, 'origin');
    const headers = {
        'Content-Type': 'application/json',
        'Cache-Control': 'private, no-store',
        'Vary': 'Authorization, Origin',
    };

    if (origin && isAllowedOrigin(origin, env)) {
        headers['Access-Control-Allow-Origin'] = origin;
        headers['Access-Control-Allow-Headers'] = 'Authorization, Content-Type';
        headers['Access-Control-Allow-Methods'] = 'POST, OPTIONS';
    }

    return headers;
}

function jsonResponse(event, statusCode, message, extraHeaders = {}, extraBody = {}, env = process.env) {
    return {
        statusCode,
        headers: { ...responseHeaders(event, env), ...extraHeaders },
        body: JSON.stringify({ error: message, ...extraBody }),
    };
}

function parseAllowList(env = process.env) {
    const rawEmails = (readEnv('ALLOWED_SIGNIN_EMAILS', env) || '').trim();
    const rawDomains = (readEnv('ALLOWED_SIGNIN_DOMAINS', env) || '').trim();
    const emails = new Set(
        rawEmails
            .split(/[\s,;]+/)
            .map(item => item.trim().toLowerCase())
            .filter(Boolean),
    );
    const domains = new Set(
        rawDomains
            .split(/[\s,;]+/)
            .map(item => item.trim().toLowerCase().replace(/^@/, ''))
            .filter(Boolean),
    );
    return {
        enabled: emails.size > 0 || domains.size > 0,
        emails,
        domains,
    };
}

function isEmailAllowed(email, allowList) {
    if (!allowList?.enabled) return true;
    const normalized = String(email || '').trim().toLowerCase();
    if (!normalized || !normalized.includes('@')) return false;
    if (allowList.emails.has(normalized)) return true;
    const domain = normalized.split('@').pop();
    return Boolean(domain && allowList.domains.has(domain));
}

function resolveDeployContext(env = process.env) {
    return String(readEnv('CONTEXT', env) || '').trim().toLowerCase();
}

function isProductionContext(env = process.env) {
    return resolveDeployContext(env) === 'production';
}

function resolveDailyCap(envName, fallbackCap, env = process.env) {
    const raw = envName ? readEnv(envName, env) : undefined;
    if (raw === undefined || String(raw).trim() === '') {
        return Number.isInteger(fallbackCap) && fallbackCap >= 0 ? fallbackCap : null;
    }
    const trimmed = String(raw).trim();
    if (!/^\d+$/.test(trimmed)) return null;
    const parsed = Number.parseInt(trimmed, 10);
    return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
}

function secondsUntilNextUtcMidnight(now = Date.now()) {
    const d = new Date(now);
    const nextMidnight = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1, 0, 0, 0);
    return Math.max(1, Math.ceil((nextMidnight - now) / 1000));
}

async function resolveRateLimitStore({
    event = null,
    env = process.env,
    store = null,
    connectLambdaFn = null,
    getStoreFn = null,
    getDeployStoreFn = null,
} = {}) {
    if (store) return store;
    const blobs = (!connectLambdaFn || !getStoreFn || !getDeployStoreFn)
        ? await loadBlobsModule()
        : null;
    const connectFn = connectLambdaFn || blobs?.connectLambda;
    const prodStoreFn = getStoreFn || blobs?.getStore;
    const deployStoreFn = getDeployStoreFn || blobs?.getDeployStore;
    if (event && event.blobs && typeof connectFn === 'function') {
        connectFn(event);
    }
    if (isProductionContext(env)) {
        return prodStoreFn(RATE_LIMIT_STORE_NAME);
    }
    return deployStoreFn(RATE_LIMIT_STORE_NAME);
}

function checkBadTokenLimit(key, now = Date.now()) {
    if (now - lastBadTokenPrunedAt > 60_000) {
        const pruneCutoff = now - BAD_TOKEN_WINDOW_MS;
        for (const [k, timestamps] of badTokenBuckets.entries()) {
            const active = timestamps.filter(ts => ts > pruneCutoff);
            if (active.length === 0) badTokenBuckets.delete(k);
            else badTokenBuckets.set(k, active);
        }
        lastBadTokenPrunedAt = now;
    }
    const cutoff = now - BAD_TOKEN_WINDOW_MS;
    const active = (badTokenBuckets.get(key) || []).filter(ts => ts > cutoff);
    badTokenBuckets.set(key, active);
    return active.length < BAD_TOKEN_MAX_CHECKS;
}

function recordBadToken(key, now = Date.now()) {
    const cutoff = now - BAD_TOKEN_WINDOW_MS;
    const active = (badTokenBuckets.get(key) || []).filter(ts => ts > cutoff);
    active.push(now);
    badTokenBuckets.set(key, active);
}

function checkBodySize(event, maxBodyBytes) {
    if (!Number.isFinite(maxBodyBytes) || maxBodyBytes <= 0) return { ok: true };
    const contentLengthHeader = getHeader(event, 'content-length');
    if (contentLengthHeader) {
        const declared = Number.parseInt(contentLengthHeader, 10);
        if (Number.isFinite(declared) && declared > maxBodyBytes) {
            return { ok: false, statusCode: 413, message: 'Request payload is too large.' };
        }
    }
    if (typeof event?.body === 'string' && event.body.length > 0) {
        const encoding = event.isBase64Encoded ? 'base64' : 'utf8';
        const actualBytes = Buffer.byteLength(event.body, encoding);
        if (actualBytes > maxBodyBytes) {
            return { ok: false, statusCode: 413, message: 'Request payload is too large.' };
        }
    }
    return { ok: true };
}

async function protectEndpoint(event, {
    methods = ['POST'],
    maxRequests = 20,
    scope = 'default',
    dailyCapEnv = 'GLOPO_AI_DAILY_CAP',
    defaultDailyCap = DEFAULT_GLOBAL_DAILY_CAP,
    dailyScope = 'global-ai',
    maxBodyBytes = DEFAULT_MAX_BODY_BYTES,
    env = process.env,
    store = null,
    connectLambdaFn = null,
    getStoreFn = null,
    getDeployStoreFn = null,
    now = Date.now(),
} = {}) {
    const origin = getHeader(event, 'origin');
    if (origin && !isAllowedOrigin(origin, env)) {
        return { response: jsonResponse(event, 403, 'Origin not allowed.', {}, {}, env) };
    }

    if (event.httpMethod === 'OPTIONS') {
        return { response: { statusCode: 204, headers: responseHeaders(event, env), body: '' } };
    }

    if (!methods.includes(event.httpMethod)) {
        return { response: jsonResponse(event, 405, 'Method not allowed.', {}, {}, env) };
    }

    const authorization = getHeader(event, 'authorization');
    const tokenMatch = authorization.match(/^Bearer\s+(.+)$/i);
    if (!tokenMatch) {
        return { response: jsonResponse(event, 401, 'Sign in to use this service.', {}, {}, env) };
    }

    const clientIp = getClientIp(event);
    const badTokenKey = `bad:${scope}:${clientIp ? hashIdentifier(clientIp) : 'unknown'}`;
    if (!checkBadTokenLimit(badTokenKey, now)) {
        return {
            response: jsonResponse(
                event,
                429,
                'Too many invalid sign-in attempts. Please wait a few minutes and try again.',
                { 'Retry-After': String(Math.ceil(BAD_TOKEN_WINDOW_MS / 1000)) },
                {},
                env,
            ),
        };
    }

    const supabaseUrl = readEnv('SUPABASE_URL', env);
    const publishableKey = readEnv('SUPABASE_PUBLISHABLE_KEY', env) || readEnv('SUPABASE_ANON_KEY', env);
    if (!supabaseUrl || !publishableKey) {
        return { response: jsonResponse(event, 503, 'Authentication service is not configured.', {}, {}, env) };
    }

    let authResponse;
    try {
        authResponse = await fetch(`${supabaseUrl.replace(/\/$/, '')}/auth/v1/user`, {
            headers: {
                apikey: publishableKey,
                Authorization: `Bearer ${tokenMatch[1]}`,
            },
        });
    } catch {
        return { response: jsonResponse(event, 503, 'Authentication service is temporarily unavailable.', {}, {}, env) };
    }

    if (!authResponse.ok) {
        recordBadToken(badTokenKey, now);
        return { response: jsonResponse(event, 401, 'Your session is invalid or expired. Please sign in again.', {}, {}, env) };
    }

    let user;
    try {
        user = await authResponse.json();
    } catch {
        return { response: jsonResponse(event, 503, 'Authentication service returned an unreadable response.', {}, {}, env) };
    }
    if (!user?.id) {
        recordBadToken(badTokenKey, now);
        return { response: jsonResponse(event, 401, 'The authenticated user response is invalid.', {}, {}, env) };
    }

    const allowList = parseAllowList(env);
    const hasConfirmedEmail = Boolean(user.email_confirmed_at || user.confirmed_at);
    if (allowList.enabled && (!hasConfirmedEmail || !isEmailAllowed(user.email, allowList))) {
        console.warn('[security] Allow-list denied access', {
            userHash: hashIdentifier(user.id),
            scope,
        });
        return {
            response: jsonResponse(
                event,
                403,
                ACCOUNT_NOT_ALLOWED_MESSAGE,
                {},
                { code: 'account_not_allowed' },
                env,
            ),
        };
    }

    if (!['GET', 'HEAD', 'OPTIONS'].includes(event.httpMethod)) {
        const sizeCheck = checkBodySize(event, maxBodyBytes);
        if (!sizeCheck.ok) {
            return { response: jsonResponse(event, sizeCheck.statusCode, sizeCheck.message, {}, {}, env) };
        }
    }

    const hasDailyCap = Boolean(dailyCapEnv) || defaultDailyCap !== undefined;
    const dailyCap = hasDailyCap ? resolveDailyCap(dailyCapEnv, defaultDailyCap, env) : undefined;
    if (hasDailyCap && dailyCap === null) {
        console.error(`[security] Invalid integer value configured for ${dailyCapEnv || 'dailyCap'}`);
        return { response: jsonResponse(event, 503, 'Service limit configuration is invalid.', {}, {}, env) };
    }

    let rateStore;
    try {
        rateStore = await resolveRateLimitStore({
            event,
            env,
            store,
            connectLambdaFn,
            getStoreFn,
            getDeployStoreFn,
        });
    } catch (error) {
        console.error(`[security] Rate-limit store initialization failed (${scope}):`, error?.name || 'Error');
        return {
            response: jsonResponse(
                event,
                503,
                'Rate limit service is temporarily unavailable. Please try again later.',
                {},
                {},
                env,
            ),
        };
    }

    const cutoff = now - RATE_WINDOW_MS;
    const windowId = Math.floor(now / RATE_WINDOW_MS);
    const utcDate = new Date(now).toISOString().slice(0, 10);

    const userKey = `user/${scope}/${hashIdentifier(user.id)}`;
    const ipKey = clientIp ? `ip/${scope}/${hashIdentifier(clientIp)}` : null;
    const dailyKey = hasDailyCap ? `daily/${dailyScope || scope}/${utcDate}` : null;

    let userDoc;
    let ipDoc;
    let dailyDoc;
    try {
        [userDoc, ipDoc, dailyDoc] = await Promise.all([
            rateStore.get(userKey, { type: 'json', consistency: 'strong' }),
            ipKey ? rateStore.get(ipKey, { type: 'json', consistency: 'strong' }) : Promise.resolve(null),
            dailyKey ? rateStore.get(dailyKey, { type: 'json', consistency: 'strong' }) : Promise.resolve(null),
        ]);
    } catch (error) {
        console.error(`[security] Rate-limit store read failed (${scope}):`, error?.name || 'Error');
        return {
            response: jsonResponse(
                event,
                503,
                'Rate limit service is temporarily unavailable. Please try again later.',
                {},
                {},
                env,
            ),
        };
    }

    const currentDailyCount = (dailyDoc?.date === utcDate && Number.isFinite(dailyDoc?.count) && dailyDoc.count >= 0)
        ? dailyDoc.count
        : 0;
    if (hasDailyCap && currentDailyCount >= dailyCap) {
        return {
            response: jsonResponse(
                event,
                429,
                'Daily usage limit reached for this service. Please try again tomorrow.',
                { 'Retry-After': String(secondsUntilNextUtcMidnight(now)) },
                {},
                env,
            ),
        };
    }

    const activeUserTimestamps = Array.isArray(userDoc?.timestamps)
        ? userDoc.timestamps.filter(ts => Number.isFinite(ts) && ts > cutoff)
        : [];
    if (activeUserTimestamps.length >= maxRequests) {
        return {
            response: jsonResponse(
                event,
                429,
                'Rate limit exceeded. Try again in a few minutes.',
                { 'Retry-After': String(Math.ceil(RATE_WINDOW_MS / 1000)) },
                {},
                env,
            ),
        };
    }

    const ipCeiling = Math.max(maxRequests * 40, 600);
    const currentIpCount = (ipDoc?.windowId === windowId && Number.isFinite(ipDoc?.count) && ipDoc.count >= 0)
        ? ipDoc.count
        : 0;
    if (ipKey && currentIpCount >= ipCeiling) {
        return {
            response: jsonResponse(
                event,
                429,
                'Network rate limit exceeded. Try again in a few minutes.',
                { 'Retry-After': String(Math.ceil(RATE_WINDOW_MS / 1000)) },
                {},
                env,
            ),
        };
    }

    const nowIso = new Date(now).toISOString();
    try {
        const writes = [
            rateStore.setJSON(userKey, { timestamps: [...activeUserTimestamps, now], updatedAt: nowIso }),
        ];
        if (ipKey) {
            writes.push(rateStore.setJSON(ipKey, { windowId, count: currentIpCount + 1, updatedAt: nowIso }));
        }
        if (dailyKey) {
            writes.push(rateStore.setJSON(dailyKey, { date: utcDate, count: currentDailyCount + 1, updatedAt: nowIso }));
        }
        await Promise.all(writes);
    } catch (error) {
        console.error(`[security] Rate-limit store write failed (${scope}):`, error?.name || 'Error');
        return {
            response: jsonResponse(
                event,
                503,
                'Rate limit service is temporarily unavailable. Please try again later.',
                {},
                {},
                env,
            ),
        };
    }

    return { user, headers: responseHeaders(event, env) };
}

module.exports = {
    RATE_LIMIT_STORE_NAME,
    RATE_WINDOW_MS,
    DEFAULT_MAX_BODY_BYTES,
    DEFAULT_GLOBAL_DAILY_CAP,
    ACCOUNT_NOT_ALLOWED_MESSAGE,
    readEnv,
    hashIdentifier,
    parseAllowList,
    isEmailAllowed,
    isAllowedOrigin,
    responseHeaders,
    resolveDeployContext,
    isProductionContext,
    resolveDailyCap,
    resolveRateLimitStore,
    checkBodySize,
    protectEndpoint,
};
