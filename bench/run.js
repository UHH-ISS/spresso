'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {
    EMAIL,
    FORWARDER_DOMAIN,
    RP_ORIGIN,
    idp,
    rp,
    publicKey,
    startRpLogin,
    signIdp,
    finishRpLogin,
} = require('./server_roles');
const { createLoginDialog, createForwarder } = require('./browser_roles');

const ROOT = path.resolve(__dirname, '..');
const PASSWORD = 'alice';

const encryptIdentityAssertion = createLoginDialog();
const forwardIdentityAssertion = createForwarder(RP_ORIGIN);

function assertFresh(previous, name, value) {
    assert.notEqual(value, previous[name], `${name} was reused across logins`);
    previous[name] = value;
}

function parseLoginFragment(loginUrl) {
    const parts = loginUrl.split('#');
    assert.equal(parts.length, 2);
    const values = parts[1].split('&').map(decodeURIComponent);
    assert.equal(values.length, 4);
    return {
        tag: values[0],
        email: values[1],
        ia_key: values[2],
        forwarder_domain: values[3],
    };
}

async function runCompleteLogin(previous = {}) {
    let loginSessionToken;
    let idpSessionId;
    let authenticatedSessionId;
    try {
        // RP start: from the cached IdP metadata response's end event to response.end().
        const started = await startRpLogin(EMAIL);
        loginSessionToken = started.start.login_session_token;
        const ldValues = parseLoginFragment(started.start.login_url);
        assert.equal(ldValues.email, EMAIL);
        assert.equal(ldValues.forwarder_domain, FORWARDER_DOMAIN);
        assert.equal(Buffer.from(ldValues.ia_key, 'base64').length, 32);
        assert.equal(Buffer.from(started.start.tag_key, 'base64').length, 32);
        assertFresh(previous, 'loginSessionToken', loginSessionToken);
        assertFresh(previous, 'iaKey', ldValues.ia_key);
        assertFresh(previous, 'tagKey', started.start.tag_key);
        assertFresh(previous, 'tag', ldValues.tag);

        // IdP: from completion of form parsing to response.end().
        const signed = await signIdp({
            tag: ldValues.tag,
            password: PASSWORD,
        });
        assert.equal(signed.result.statusCode, 200);
        const identityAssertion = JSON.parse(signed.result.body);
        assert.equal(typeof identityAssertion.ia_signature, 'string');
        idpSessionId = signed.sessionId;
        assertFresh(previous, 'idpSessionId', idpSessionId);

        // User (login dialog): from calling encryptIdentityAssertion to createProxyIframe.
        const encrypted = await encryptIdentityAssertion(
            signed.result.body,
            ldValues
        );
        assertFresh(previous, 'eia', encrypted.eia);
        const encryptedParts = JSON.parse(encrypted.eia);
        assert.equal(Buffer.from(encryptedParts.iv, 'base64').length, 12);
        assertFresh(previous, 'eiaIv', encryptedParts.iv);

        // User (forwarder): from delivering the tag key to postMessage with the assertion.
        const forwarded = await forwardIdentityAssertion(
            ldValues.tag,
            encrypted.eia,
            started.start.tag_key
        );
        assert.equal(forwarded.eia, encrypted.eia);
        assert.equal(forwarded.targetOrigin, RP_ORIGIN);

        // RP finish: from completion of form parsing to response.end().
        const finished = await finishRpLogin(loginSessionToken, forwarded.eia);
        assert.equal(finished.result.statusCode, 200);
        assert.equal(finished.result.body, EMAIL);
        authenticatedSessionId = finished.authenticatedSessionId;
        assertFresh(previous, 'authenticatedSessionId', authenticatedSessionId);

        // Check that the RP rejects reuse of the consumed login session outside the timer.
        const replay = await finishRpLogin(loginSessionToken, forwarded.eia, false);
        assert.equal(replay.result.statusCode, 404);

        return {
            user_ld: encrypted.durationNs,
            user_fwd: forwarded.durationNs,
            user: encrypted.durationNs + forwarded.durationNs,
            idp: signed.durationNs,
            rp_start: started.durationNs,
            rp_finish: finished.durationNs,
            rp: started.durationNs + finished.durationNs,
        };
    } finally {
        if (loginSessionToken) delete rp.login_sessions[loginSessionToken];
        if (idpSessionId) delete idp.sessions[idpSessionId];
        if (authenticatedSessionId) delete rp.authenticated_sessions[authenticatedSessionId];
    }
}

function parseCount(name, fallback, minimum) {
    const raw = process.env[name] || String(fallback);
    if (!/^\d+$/.test(raw) || Number(raw) < minimum || !Number.isSafeInteger(Number(raw))) {
        throw new Error(`${name} must be an integer >= ${minimum}, got ${raw}`);
    }
    return Number(raw);
}

function durationNumber(value) {
    assert.ok(value >= 0n && value <= BigInt(Number.MAX_SAFE_INTEGER));
    return Number(value);
}

async function asyncMain() {
    const iterations = parseCount('ITERATIONS', 100000, 1);
    const warmup = parseCount('WARMUP', 1000, 0);
    const outputDir = path.resolve(process.env.OUTPUT_DIR || path.join(ROOT, 'results'));
    const outputFile = path.join(outputDir, 'spresso.ndjson');
    fs.mkdirSync(outputDir, { recursive: true });
    const output = fs.openSync(outputFile, 'w');

    function writeRecord(record) {
        fs.writeSync(output, `${JSON.stringify(record)}\n`);
    }

    function writeSample(iteration, role, metric, durationNs) {
        writeRecord({
            type: 'sample',
            system: 'spresso',
            phase: 'SSO',
            metric,
            iteration,
            role,
            duration_ns: durationNumber(durationNs),
        });
    }

    const previous = {};
    try {
        writeRecord({
            type: 'run',
            system: 'spresso',
            phase: 'SSO',
            iterations,
            warmup,
            runtime: 'node',
            runtime_version: process.version,
            platform: process.platform,
            arch: process.arch,
            original_entry_points: [
                'serveStartLogin',
                'serveSign',
                'serveLogin',
                'encryptIdentityAssertion',
                'onReceiveTagKey',
            ],
        });
        for (let index = 0; index < warmup; index += 1) {
            await runCompleteLogin(previous);
        }
        for (let iteration = 0; iteration < iterations; iteration += 1) {
            const durations = await runCompleteLogin(previous);
            writeSample(iteration, 'User', 'login', durations.user);
            writeSample(iteration, 'IdP', 'login', durations.idp);
            writeSample(iteration, 'RP', 'login', durations.rp);
            writeSample(iteration, 'User', 'user_ld', durations.user_ld);
            writeSample(iteration, 'User', 'user_fwd', durations.user_fwd);
            writeSample(iteration, 'RP', 'rp_start', durations.rp_start);
            writeSample(iteration, 'RP', 'rp_finish', durations.rp_finish);
        }
    } finally {
        fs.closeSync(output);
    }
    process.stdout.write(`SPRESSO benchmark written to ${outputFile}\n`);
}

if (require.main === module) {
    asyncMain().catch((error) => {
        console.error(error);
        process.exitCode = 1;
    });
}

module.exports = {
    runCompleteLogin,
    startRpLogin,
    signIdp,
    finishRpLogin,
    encryptIdentityAssertion,
    forwardIdentityAssertion,
    idp,
    rp,
    publicKey,
};
