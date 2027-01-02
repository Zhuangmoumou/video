const express = require('express');
const path = require('node:path');
const { createModConfigStore } = require('../modConfigStore');
const { describeCredentials, credentialPatch } = require('../modCredentials');

module.exports = function createCredentialsRouter({ auth, providers, configDir }) {
    const router = express.Router();
    function store(name) {
        const label = 'mod/config/' + name + '.json';
        return createModConfigStore(path.join(configDir, name + '.json'), label);
    }

    router.use((req, res, next) => {
        res.setHeader('Cache-Control', 'no-store');
        next();
    }, auth.requireUiAuth);
    router.get('/', async (req, res) => {
        const result = await Promise.all(Array.from(providers.values(), async provider => {
            try {
                return describeCredentials(provider, await store(provider.name).read());
            } catch {
                return { name: provider.name, label: provider.label, fields: [], error: '读取配置失败，请检查配置文件格式和权限' };
            }
        }));
        res.json(result);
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
        res.json(describeCredentials(provider, config));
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
