'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { webcrypto } = require('node:crypto');

const ROOT = path.resolve(__dirname, '..');

function extractScript(relativePath) {
    const html = fs.readFileSync(path.join(ROOT, relativePath), 'utf8');
    const match = html.match(/<script>([\s\S]*?)<\/script>/);
    if (!match) {
        throw new Error(`No original browser script found in ${relativePath}`);
    }
    return match[1];
}

const browserConsole = {
    log() {},
    debug() {},
    error(...args) {
        throw new Error(`Original browser crypto failed: ${args.join(' ')}`);
    },
};

function browserGlobals(window) {
    return {
        window,
        crypto: webcrypto,
        ArrayBuffer,
        Uint8Array,
        Int8Array,
        atob,
        btoa,
        console: browserConsole,
    };
}

function createLoginDialog() {
    const window = { location: { hash: '' } };
    const context = vm.createContext(browserGlobals(window));
    vm.runInContext(
        extractScript(path.join('idp', 'static', 'ld.html')),
        context,
        { filename: 'idp/static/ld.html' }
    );

    let pending = null;
    context.createProxyIframe = function captureEncryptedIdentityAssertion(eia) {
        const stopped = process.hrtime.bigint();
        const active = pending;
        pending = null;
        if (!active) {
            throw new Error('Unexpected encrypted identity assertion');
        }
        active.resolve({ eia, durationNs: stopped - active.started });
    };

    return async function encryptIdentityAssertion(iaJson, values) {
        Object.assign(context, values);
        let resolveResult;
        const result = new Promise((resolve) => {
            resolveResult = resolve;
        });
        pending = {
            started: process.hrtime.bigint(),
            resolve: resolveResult,
        };
        try {
            context.encryptIdentityAssertion(iaJson);
        } catch (error) {
            pending = null;
            throw error;
        }
        return result;
    };
}

function createForwarder(rpOrigin) {
    let receiveMessage;
    let pending = null;
    const opener = {
        postMessage(message, origin) {
            if (message === 'ready-send-tag-key' && pending === null) {
                return;
            }
            const stopped = process.hrtime.bigint();
            const active = pending;
            pending = null;
            if (!active) {
                throw new Error('Unexpected forwarder output');
            }
            active.resolve({
                eia: message,
                targetOrigin: origin,
                durationNs: stopped - active.started,
            });
        },
    };
    const window = {
        location: { hash: '' },
        parent: { opener },
        addEventListener(type, listener) {
            if (type === 'message') {
                receiveMessage = listener;
            }
        },
    };
    const context = vm.createContext(browserGlobals(window));
    vm.runInContext(
        extractScript(path.join('fwd', 'static', 'index.html')),
        context,
        { filename: 'fwd/static/index.html' }
    );
    assert.equal(typeof receiveMessage, 'function');

    return async function onReceiveTagKey(tag, eia, tagKey) {
        context.tag = tag;
        context.eia = eia;
        let resolveResult;
        const result = new Promise((resolve) => {
            resolveResult = resolve;
        });
        pending = {
            started: process.hrtime.bigint(),
            resolve: resolveResult,
        };
        try {
            receiveMessage({
                source: opener,
                data: tagKey,
                origin: rpOrigin,
            });
        } catch (error) {
            pending = null;
            throw error;
        }
        return result;
    };
}

module.exports = { createLoginDialog, createForwarder };
