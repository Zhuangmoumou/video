const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const express = require('express');
const { defineCredentials } = require('../src/modCredentials');
const { createSiteBrowsers } = require('../src/siteBrowser');
const createCredentialsRouter = require('../src/routes/credentials');

const fixtures = {
    bainiaoshe: { credentials: { userAgent: 'test', accessToken: null }, cookie: { name: 'jms_session_v1', value: 'synthetic-cookie' } },
    mgnacg: { credentials: { accessToken: 'synthetic-access', userAgent: 'test' },
        cookie: { name: 'refresh', value: 'synthetic-cookie', path: '/api/v1/auth', httpOnly: true } },
    sorani: { credentials: { accessToken: 'synthetic-access', refreshToken: 'synthetic-refresh', expireTime: '123', userAgent: 'test' } },
    xifan: { credentials: { accessToken: 'synthetic-access', refreshToken: 'synthetic-refresh', expireTime: '123' } }
};

for (const [name, fixture] of Object.entries(fixtures)) {
    test(name + ' confirm saves credentials on disk and closes the browser before responding', async t => {
        const provider = defineCredentials(name, require('../mod/' + name).credentials);
        const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'site-login-'));
        const file = path.join(dir, name + '.json');
        t.after(() => fs.rm(dir, { recursive: true, force: true }));
        const expected = Object.fromEntries(Object.entries(fixture.credentials).map(([key, value]) => [key, value ?? '']));
        if (fixture.cookie) expected[provider.browser.loginCookie.field] = fixture.cookie.name + '=' + fixture.cookie.value;
        let closed = false;
        const browsers = createSiteBrowsers({
            readConfig: async () => ({}),
            launchLocal: async () => ({
                async close() {
                    assert.deepEqual(JSON.parse(await fs.readFile(file, 'utf8')), expected);
                    closed = true;
                },
                async evaluate(_fn, options) {
                    assert.equal(options.url, new URL(provider.browser.check.path, provider.browser.apiOrigin).href);
                    return { authenticated: true, credentials: fixture.credentials };
                },
                viewport: async () => ({ cookies: [fixture.cookie] })
            })
        });
        t.after(() => browsers.close());

        const auth = {
            requireUiAuth(req, res, next) { req.auth = { session: { id: 'owner' } }; next(); },
            requireSameOrigin(req, res, next) { next(); }
        };
        const app = express();
        app.use('/credentials', createCredentialsRouter({
            auth, configDir: dir, providers: new Map([[name, provider]]), siteBrowsers: browsers
        }));
        const server = await new Promise(resolve => {
            const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
        });
        t.after(() => new Promise(resolve => server.close(resolve)));
        const base = 'http://127.0.0.1:' + server.address().port + '/credentials';
        const post = action => fetch(base + '/' + name + '/browser/' + action, { method: 'POST' });
        assert.equal((await post('open')).status, 200);
        const response = await post('confirm');
        assert.equal(response.status, 200);
        const body = await response.text();
        assert.doesNotMatch(body, /synthetic-/);
        const { state, fields, warning } = JSON.parse(body);
        assert.equal(state, 'closed');
        assert.equal(warning, undefined);
        assert.ok(closed);
        assert.deepEqual(fields.filter(f => f.configured).map(f => f.key).sort(),
            Object.keys(expected).filter(k => expected[k]).sort());
        const [listing] = await (await fetch(base)).json();
        assert.equal(listing.browserState, 'closed');
        assert.deepEqual(listing.fields, fields);
        assert.equal((await post('confirm')).status, 409);
    });
}
