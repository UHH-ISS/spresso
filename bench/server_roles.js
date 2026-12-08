'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const { EventEmitter } = require('node:events');
const Module = require('node:module');
const path = require('node:path');
const querystring = require('node:querystring');
const vm = require('node:vm');
const { createRequire } = require('node:module');

const ROOT = path.resolve(__dirname, '..');
let cachedSpressoInfo;
const EMAIL = 'alice@idp.spresso.me';
const IDP_DOMAIN = 'idp.spresso.me';
const IDP_ORIGIN = 'https://idp.spresso.me';
const RP_ORIGIN = 'https://rp.spresso.me';
const FORWARDER_DOMAIN = 'fwd.spresso.me';

process.env.NODE_PATH = [
    path.join(__dirname, 'node_modules'),
    process.env.NODE_PATH,
].filter(Boolean).join(path.delimiter);
Module._initPaths();

function loadOriginal(relativePath) {
    const filename = path.join(ROOT, relativePath);
    const originalRequire = createRequire(filename);
    const applicationConsole = { log() {}, error() {}, warn() {} };
    let context;
    const lazyRequire = (name) => {
        if (name === 'querystring') {
            return Object.assign(Object.create(querystring), {
                parse(value) {
                    const parsed = querystring.parse(value);
                    if (context._afterBodyParse) context._afterBodyParse();
                    return parsed;
                },
            });
        }
        if (name === 'http') {
            return {
                createServer() {
                    return { listen() { return this; } };
                },
            };
        }
        if (name === 'https') {
            return {
                get(options, responseHandler) {
                    assert.equal(options.hostname, IDP_DOMAIN);
                    const request = new EventEmitter();
                    const response = new EventEmitter();
                    process.nextTick(() => {
                        responseHandler(response);
                        response.emit('data', cachedSpressoInfo);
                        if (context._beforeMetadataEnd) context._beforeMetadataEnd();
                        response.emit('end');
                    });
                    return request;
                },
            };
        }
        return originalRequire(name);
    };

    context = vm.createContext({
        require: lazyRequire,
        module: { exports: {} },
        exports: {},
        __filename: filename,
        __dirname: path.dirname(filename),
        process,
        Buffer,
        console: applicationConsole,
        setTimeout,
        clearTimeout,
        setImmediate,
        clearImmediate,
    });
    const previousCwd = process.cwd();
    try {
        process.chdir(path.dirname(filename));
        vm.runInContext(fs.readFileSync(filename, 'utf8'), context, { filename });
    } finally {
        process.chdir(previousCwd);
    }
    assert.equal(typeof context.serveStartLogin === 'function' ||
        typeof context.serveSign === 'function', true);
    return context;
}

const publicKey = fs.readFileSync(
    path.join(ROOT, 'idp', 'static', 'serverkey.pub.pem'),
    'ascii'
);
const idp = loadOriginal(path.join('idp', 'app.js'));
const discoveryResponse = createMockResponse(null);
idp.serveWellKnown(discoveryResponse.response);
assert.equal(discoveryResponse.response.statusCode, 200);
cachedSpressoInfo = discoveryResponse.response.body;
const rp = loadOriginal(path.join('rp', 'app.js'));
assert.equal(typeof idp.serveSign, 'function');
assert.equal(typeof rp.serveStartLogin, 'function');
assert.equal(typeof rp.serveLogin, 'function');

function createTimer() {
    return {
        started: null,
        durationNs: null,
        start() {
            assert.equal(this.started, null, 'Role timer started twice');
            this.started = process.hrtime.bigint();
        },
        stop() {
            assert.notEqual(this.started, null, 'Original role did not reach its timer boundary');
            assert.equal(this.durationNs, null, 'Role timer stopped twice');
            this.durationNs = process.hrtime.bigint() - this.started;
        },
    };
}

function createFormRequest(origin, cookie) {
    const request = new EventEmitter();
    request.method = 'POST';
    request.headers = { origin };
    if (cookie !== undefined) request.headers.cookie = cookie;
    request.connection = {
        destroy() {
            throw new Error('Original request body limit was exceeded');
        },
    };
    return request;
}

function createMockResponse(timer) {
    let resolveResult;
    const promise = new Promise((resolve) => { resolveResult = resolve; });
    const response = {
        statusCode: undefined,
        headers: {},
        body: '',
        ended: false,
        writeHead(statusCode, headers) {
            this.statusCode = statusCode;
            this.headers = headers || {};
        },
        write(chunk) {
            this.body += String(chunk);
        },
        end() {
            if (this.ended) throw new Error('Original response ended twice');
            this.ended = true;
            if (timer) timer.stop();
            resolveResult(this);
        },
    };
    return { response, promise };
}

function newSessionKey(store, previousKeys) {
    const added = Object.keys(store).filter((key) => !previousKeys.has(key));
    assert.equal(added.length, 1, 'Original login should add exactly one session');
    return added[0];
}

function emitForm(request, body) {
    request.emit('data', body);
    request.emit('end');
}

async function startRpLogin(email) {
    const timer = createTimer();
    const request = createFormRequest(RP_ORIGIN);
    const { response, promise } = createMockResponse(timer);
    rp._beforeMetadataEnd = () => timer.start();
    try {
        rp.serveStartLogin(request, response);
        emitForm(request, querystring.stringify({ email }));
        const result = await promise;
        assert.equal(result.statusCode, 200);
        const start = JSON.parse(result.body);
        assert.ok(rp.login_sessions[start.login_session_token]);
        return { result, start, durationNs: timer.durationNs };
    } finally {
        delete rp._beforeMetadataEnd;
    }
}

async function signIdp(values, sessionCookie) {
    const timer = createTimer();
    const request = createFormRequest(IDP_ORIGIN, sessionCookie);
    const { response, promise } = createMockResponse(timer);
    const previousSessions = new Set(Object.keys(idp.sessions));
    idp._afterBodyParse = () => timer.start();
    try {
        idp.serveSign(request, response);
        emitForm(request, querystring.stringify({
            tag: values.tag,
            email: EMAIL,
            password: values.password,
            forwarder_domain: FORWARDER_DOMAIN,
        }));
        const result = await promise;
        let sessionId;
        if (result.statusCode === 200) {
            sessionId = newSessionKey(idp.sessions, previousSessions);
            assert.equal(idp.sessions[sessionId].email, EMAIL);
        }
        return { result, sessionId, durationNs: timer.durationNs };
    } finally {
        delete idp._afterBodyParse;
    }
}

async function finishRpLogin(loginSessionToken, eia, measure = true) {
    const timer = measure ? createTimer() : null;
    const request = createFormRequest(RP_ORIGIN);
    const { response, promise } = createMockResponse(timer);
    const previousSessions = new Set(Object.keys(rp.authenticated_sessions));
    if (timer) rp._afterBodyParse = () => timer.start();
    try {
        rp.serveLogin(request, response);
        emitForm(request, querystring.stringify({
            login_session_token: loginSessionToken,
            eia,
        }));
        const result = await promise;
        let authenticatedSessionId;
        if (result.statusCode === 200) {
            authenticatedSessionId = newSessionKey(rp.authenticated_sessions, previousSessions);
            assert.equal(rp.authenticated_sessions[authenticatedSessionId], EMAIL);
            assert.equal(rp.login_sessions[loginSessionToken], undefined);
        }
        return {
            result,
            authenticatedSessionId,
            durationNs: timer ? timer.durationNs : null,
        };
    } finally {
        delete rp._afterBodyParse;
    }
}

module.exports = {
    EMAIL,
    FORWARDER_DOMAIN,
    RP_ORIGIN,
    idp,
    rp,
    publicKey,
    startRpLogin,
    signIdp,
    finishRpLogin,
};
