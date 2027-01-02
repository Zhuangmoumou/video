const express = require('express');
const path = require('node:path');
const { createModConfigStore } = require('../modConfigStore');
const { describeCredentials, credentialPatch } = require('../modCredentials');

module.exports = function createCredentialsRouter({ auth, providers, configDir, siteBrowsers }) {
    const router = express.Router();
    function store(name) {
        const label = 'mod/config/' + name + '.json';
        return createModConfigStore(path.join(configDir, name + '.json'), label);
    }

    router.use((req, res, next) => {
        res.setHeader('Cache-Control', 'no-store');
        next();
    }, auth.requireUiAuth);
    function describe(provider, config) {
        const result = describeCredentials(provider, config);
        if (provider.browser?.saveLogin && siteBrowsers) {
            result.browserState = siteBrowsers.state(provider.name);
            result.canSaveBrowserLogin = provider.browser.saveLogin;
        }
        return result;
    }
    router.get('/', async (req, res) => {
        const result = await Promise.all(Array.from(providers.values(), async provider => {
            try {
                return describe(provider, await store(provider.name).read());
            } catch {
                return { name: provider.name, label: provider.label, fields: [], error: '读取配置失败，请检查配置文件格式和权限' };
            }
        }));
        res.json(result);
    });
    router.post('/:mod/browser/:action', auth.requireSameOrigin, express.json({ limit: '32kb' }), async (req, res) => {
        const provider = providers.get(req.params.mod);
        if (!provider?.browser?.saveLogin || !siteBrowsers) return res.status(404).json({ error: '站点未声明浏览器会话' });
        try {
            let viewer;
            const owner = req.auth.session.id;
            switch (req.params.action) {
            case 'text': await siteBrowsers.insertText(provider.name, owner, req.body?.text, req.body?.viewerId); return res.sendStatus(204);
            case 'keyboard': return res.json(await siteBrowsers.keyboard(provider.name, owner));
            case 'resize': await siteBrowsers.resize(provider.name, owner, req.body?.width, req.body?.height); return res.sendStatus(204);
            case 'open': viewer = await siteBrowsers.start(provider, owner); break;
            case 'confirm': {
                let saved;
                const persist = async fields => {
                    const patch = credentialPatch(provider, fields);
                    saved = await store(provider.name).transaction(async ({ read, write }) => {
                        const next = { ...await read(), ...patch };
                        await write(next);
                        return describeCredentials(provider, next);
                    }).catch(() => {
                        throw Object.assign(new Error('凭据保存失败，请检查配置文件格式和目录权限后重试'), { status: 500 });
                    });
                };
                const result = await siteBrowsers.confirm(provider.name, owner, persist);
                viewer = { ...result, fields: saved.fields };
                break;
            }
            case 'close': await siteBrowsers.stop(provider.name, owner); break;
            default: return res.sendStatus(404);
            }
            res.json({ state: siteBrowsers.state(provider.name), ...viewer });
        } catch (error) {
            res.status(error.status || 500).json({ error: error.status ? error.message : '站点浏览器操作失败', state: siteBrowsers.state(provider.name) });
        }
    });
    router.patch('/:mod', auth.requireSameOrigin, express.json({ limit: '256kb' }), async (req, res) => {
        const provider = providers.get(req.params.mod);
        if (!provider) return res.status(404).json({ error: '站点未注册凭据' });
        const patch = credentialPatch(provider, req.body);
        const config = await store(provider.name).transaction(async ({ read, write }) => {
            const next = { ...await read(), ...patch };
            await write(next);
            return next;
        });
        res.json(describe(provider, config));
    });
    // Parser errors may carry submitted secrets. Never pass them to the default error handler.
    router.use((error, req, res, next) => {
        if (error.type === 'entity.parse.failed') return res.status(400).json({ error: '请求体必须是有效的 JSON' });
        if (error.status === 413) return res.status(413).json({ error: '凭据内容过大' });
        if (error.status === 400 && !error.type) return res.status(400).json({ error: error.message });
        res.status(500).json({ error: '保存失败，请检查配置文件格式和目录权限' });
    });
    return router;
};
