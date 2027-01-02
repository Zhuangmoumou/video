const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const express = require('express');
const createCredentialsRouter = require('../src/routes/credentials');
const { defineCredentials } = require('../src/modCredentials');
const { createMgnacgAuth } = require('../mod/lib/mgnacgAuth');

test('credential patches expose status only and take precedence over an in-flight renewal', async t => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'video-credentials-'));
    t.after(() => fs.rm(dir, { recursive: true, force: true }));
    const provider = defineCredentials('mgnacg', require('../mod/mgnacg').credentials);
    const auth = {
        requireUiAuth(req, res, next) { next(); },
        requireSameOrigin(req, res, next) { next(); }
    };
    const app = express();
    app.use('/credentials', createCredentialsRouter({ auth, configDir: dir, providers: new Map([[provider.name, provider]]) }));
    const server = await new Promise(resolve => {
        const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
    });
    t.after(() => new Promise(resolve => server.close(resolve)));
    const endpoint = 'http://127.0.0.1:' + server.address().port + '/credentials';
    const patch = body => fetch(endpoint + '/mgnacg', {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
    });

    const file = path.join(dir, 'mgnacg.json');
    await fs.writeFile(file, JSON.stringify({ refreshCookie: 'id=old', custom: 42 }));
    let markStarted;
    let finishRefresh;
    const started = new Promise(resolve => { markStarted = resolve; });
    const response = new Promise(resolve => { finishRefresh = resolve; });
    const pluginAuth = createMgnacgAuth(file, { request() { markStarted(); return response; } }, () => null);
    const previous = await pluginAuth.load('https://mgnacg.com');
    const renewal = pluginAuth.refresh(previous);
    await started;
    const edits = await Promise.all([patch({ refreshCookie: 'id=new-secret' }), patch({ userAgent: 'test' })]);
    for (const result of edits) {
        assert.equal(result.status, 200);
        assert.doesNotMatch(await result.text(), /id=(old|new-secret)/);
    }
    finishRefresh({ status: 200, data: { access_token: 'stale-token' } });
    assert.equal((await renewal).refreshCookie, 'id=new-secret');
    const read = async () => JSON.parse(await fs.readFile(file, 'utf8'));
    assert.deepEqual(await read(), { custom: 42, refreshCookie: 'id=new-secret', userAgent: 'test' });
    assert.equal((await fs.stat(file)).mode & 0o777, 0o600);
    const listing = await fetch(endpoint);
    assert.equal(listing.headers.get('cache-control'), 'no-store');
    const metadata = await listing.text();
    assert.ok(JSON.parse(metadata)[0].fields.find(item => item.key === 'refreshCookie').configured);
    assert.doesNotMatch(metadata, /new-secret/);
    for (const body of [{ custom: 0 }, { cookie: [] }, { accessToken: [] }, { accessToken: 'x\r\ny' }]) {
        assert.equal((await patch(body)).status, 400);
    }
    assert.equal((await patch({ refreshCookie: null })).status, 200);
    assert.deepEqual(await read(), { custom: 42, refreshCookie: '', userAgent: 'test' });
});
