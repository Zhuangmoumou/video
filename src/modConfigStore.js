const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

const queues = new Map();

// All consumers of the same file share the queue, including reloaded plugins.
function createModConfigStore(file, label, fileSystem = fs) {
    const key = path.resolve(file);
    async function read() {
        let raw;
        try {
            raw = await fileSystem.readFile(key, 'utf8');
        } catch (error) {
            if (error.code === 'ENOENT') return {};
            throw new Error('无法读取 ' + label + '（' + (error.code || '未知错误') + '）');
        }
        let config;
        try {
            config = JSON.parse(raw.replace(/^\uFEFF/, ''));
        } catch {
            throw new Error(label + ' 不是有效的 JSON');
        }
        if (!config || typeof config !== 'object' || Array.isArray(config)) {
            throw new Error(label + ' 必须是 JSON 对象');
        }
        return config;
    }

    async function write(config) {
        const temporary = key + '.' + randomUUID() + '.tmp';
        try {
            await fileSystem.writeFile(temporary, JSON.stringify(config, null, 4) + '\n', { flag: 'wx', mode: 0o600 });
            await fileSystem.rename(temporary, key);
        } finally {
            await fileSystem.unlink(temporary).catch(() => {});
        }
    }

    async function transaction(work) {
        const previous = queues.get(key) || Promise.resolve();
        const result = previous.then(() => work({ read, write }));
        const tail = result.catch(() => {});
        queues.set(key, tail);
        try {
            return await result;
        } finally {
            if (queues.get(key) === tail) queues.delete(key);
        }
    }
    return { read, transaction };
}

module.exports = { createModConfigStore };
