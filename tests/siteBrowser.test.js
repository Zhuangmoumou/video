const test = require('node:test');
const assert = require('node:assert/strict');
const { createSiteBrowsers } = require('../src/siteBrowser');
const { defineCredentials } = require('../src/modCredentials');
const whiteBird = require('../mod/bainiaoshe');

const provider = defineCredentials('bainiaoshe', whiteBird.credentials);
const config = { siteBrowsers: { bainiaoshe: { driverPort: 4444, vncPort: 5900 } } };

test('WebDriver login is isolated and a failed shutdown can be retried without saving twice', async t => {
    let opened = 0;
    let deletes = 0;
    let writes = 0;
    const browsers = createSiteBrowsers({
        readConfig: async () => config,
        async request(url, init) {
            const path = new URL(url).pathname;
            let value = null;
            if (path === '/session') value = { sessionId: String(++opened) };
            if (path.endsWith('/execute/async')) value = { authenticated: true };
            if (path.endsWith('/goog/cdp/execute')) value = { cookies: [{ name: 'jms_session_v1', value: 'synthetic' }] };
            if (init.method === 'DELETE') {
                assert.equal(writes, 1);
                if (++deletes === 1) throw new Error('driver unavailable');
            }
            return Response.json({ value });
        }
    });
    t.after(() => browsers.close());
    await Promise.all([browsers.start(provider, 'owner'), browsers.start(provider, 'owner')]);
    assert.equal(opened, 1);
    await assert.rejects(browsers.start(provider, 'other'), { status: 409 });
    const viewer = browsers.viewer(provider.name, 'owner');
    assert.equal(viewer.port, 5900);
    const save = async () => { writes++; };
    const result = await browsers.confirm(provider.name, 'owner', save);
    assert.match(result.warning, /已保存/);
    assert.ok(viewer.signal.aborted);
    assert.equal(browsers.state(provider.name), 'closing');
    await assert.rejects(browsers.confirm(provider.name, 'owner', save), { status: 409 });
    await assert.rejects(browsers.stop(provider.name, 'other'), { status: 409 });
    await browsers.stop(provider.name, 'owner');
    assert.equal(browsers.state(provider.name), 'closed');
    await browsers.start(provider, 'other');
    assert.equal(opened, 2);
});

test('sites require separate driver ports and may declare just a browser', async t => {
    assert.deepEqual(defineCredentials('test', { label: 'test', browser: whiteBird.credentials.browser }).fields, []);
    const shared = { ...config.siteBrowsers, other: config.siteBrowsers.bainiaoshe };
    const browsers = createSiteBrowsers({ readConfig: async () => ({ siteBrowsers: shared }) });
    t.after(() => browsers.close());
    await assert.rejects(browsers.start(provider), /独立的 WebDriver 端口/);
});

test('unconfigured sites start a local instance and revoke its viewer on exit', async t => {
    const instances = [];
    const browsers = createSiteBrowsers({
        readConfig: async () => ({}),
        request: () => assert.fail('unexpected WebDriver command'),
        async launchLocal(url, onClosed) {
            assert.equal(url, provider.browser.loginUrl);
            const local = {
                socketPath: '/private/test.sock', close: onClosed
            };
            instances.push(local);
            return local;
        }
    });
    t.after(() => browsers.close());
    await Promise.all([browsers.start(provider, 'owner'), browsers.start(provider, 'owner')]);
    assert.equal(instances.length, 1);
    const viewer = browsers.viewer(provider.name, 'owner');
    assert.equal(viewer.socketPath, instances[0].socketPath);
    assert.equal(browsers.viewer(provider.name, 'other'), null);
    await instances[0].close();
    assert.ok(viewer.signal.aborted);
    assert.equal(browsers.state(provider.name), 'closed');
    await browsers.start(provider, 'owner');
    const nextViewer = browsers.viewer(provider.name, 'owner');
    await browsers.stop(provider.name, 'owner');
    assert.ok(nextViewer.signal.aborted);
    assert.equal(instances.length, 2);
});


test('mobile text commits are scoped to the active viewer on both browser backends', async t => {
    for (const local of [false, true]) {
        const commits = [];
        const browsers = createSiteBrowsers({
            readConfig: async () => local ? {} : config,
            launchLocal: async () => ({ viewport: (cmd, params) => commits.push({ cmd, params }), close() {} }),
            async request(url, init) {
                if (url.endsWith('/goog/cdp/execute')) commits.push(JSON.parse(init.body));
                return Response.json({ value: url.endsWith('/session') ? { sessionId: 'session' } : null });
            }
        });
        t.after(() => browsers.close());
        const open = async () => new URL((await browsers.start(provider, 'owner')).viewerUrl, 'https://example.org').searchParams.get('view');
        const first = await open();
        const second = await open();
        await assert.rejects(browsers.insertText(provider.name, 'owner', 'old', first), { status: 409 });
        await assert.rejects(browsers.insertText(provider.name, 'other', 'x', second), { status: 409 });
        await browsers.insertText(provider.name, 'owner', '中文a', second);
        await browsers.stop(provider.name, 'owner');
        await assert.rejects(browsers.insertText(provider.name, 'owner', 'x', second), { status: 409 });
        assert.deepEqual(commits, [{ cmd: 'Input.insertText', params: { text: '中文a' } }]);
    }
});

test('verified credentials are committed before browser shutdown and never returned to the client', async t => {
    let authenticated = false;
    let closes = 0;
    const cookies = [{ name: 'jms_session_v1', value: 'synthetic-session' }, { name: 'other', value: 'unrelated' }];
    const browsers = createSiteBrowsers({
        readConfig: async () => ({}),
        launchLocal: async () => ({
            close() { closes++; },
            evaluate: async () => ({ authenticated, account: 'test account' }),
            viewport: async (cmd, { urls }) => {
                assert.equal(cmd, 'Network.getCookies');
                assert.deepEqual(urls, ['https://bainiaoshe.com/api/auth']);
                return { cookies };
            }
        })
    });
    t.after(() => browsers.close());
    await browsers.start(provider, 'owner');
    const viewer = browsers.viewer(provider.name, 'owner');
    let writes = 0;
    const persist = async fields => {
        writes++;
        assert.equal(fields.cookie, 'jms_session_v1=synthetic-session');
    };
    await assert.rejects(browsers.confirm(provider.name, 'owner', persist), { status: 409 });
    authenticated = true;
    await assert.rejects(browsers.confirm(provider.name, 'another owner', persist), { status: 409 });
    assert.equal(writes, 0);
    await assert.rejects(browsers.confirm(provider.name, 'owner', async () => { throw new Error('write failed'); }), /write failed/);
    assert.equal(browsers.state(provider.name), 'pending');
    assert.equal(viewer.signal.aborted, false);
    assert.equal(closes, 0);
    assert.deepEqual(await browsers.confirm(provider.name, 'owner', persist), { account: 'test account' });
    assert.equal(writes, 1);
    assert.equal(closes, 1);
    assert.equal(browsers.state(provider.name), 'closed');
    assert.equal(viewer.signal.aborted, true);
    await assert.rejects(browsers.confirm(provider.name, 'owner', persist), { status: 409 });
});
