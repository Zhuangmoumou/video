const { sanitizeModName } = require('./utils/validation');
const { raceWithAbort } = require('./utils/abort');

function createCatalogService(modLoader) {
    const fail = (message, status = 400) => { const error = new Error(message); error.status = status;
        error.reason = status === 400 ? 'INVALID_PARAMS' : status === 404 ? 'MOD_NOT_FOUND' : 'MOD_UNAVAILABLE'; return error; };
    const searchMod = (provider) => {
        try { return modLoader.getSearch(sanitizeModName(provider)); }
        catch (error) { throw fail(error.message, 404); }
    };
    async function execute(body, { signal, onProvider } = {}) {
        const action = String(body.action || body.operation || 'search').trim().toLowerCase();
        const provider = String(body.mod ?? body.provider ?? body.source ?? body.engine ?? '').trim();
        if (action === 'search') {
            const keyword = [body.keyword, body.query, body.q, body.wd, body.search, body.url]
                .find((value) => typeof value === 'string' && value.trim())?.trim();
            if (!keyword) throw fail('缺少搜索关键词（keyword/query/q/wd）');
            if (keyword.length > 100) throw fail('搜索关键词不能超过 100 个字符');
            const rawLimit = body.limit == null ? 20 : Number(body.limit);
            if (!Number.isInteger(rawLimit) || rawLimit < 1) throw fail('limit 必须是正整数');
            const limit = Math.min(rawLimit, 50);
            const providers = provider ? [searchMod(provider)] : [...modLoader.searchMods.values()];
            if (!providers.length) throw fail('当前没有可用的搜索能力', 503);
            const settled = await Promise.allSettled(providers.map(async (mod) => {
                const results = await raceWithAbort(Promise.resolve().then(() => mod.search(keyword, { limit, signal })), signal);
                if (!Array.isArray(results)) throw new Error(`${mod.name} 搜索结果必须是数组`);
                const normalized = results.map((result) => ({ ...result, mod: mod.name }));
                onProvider?.(mod.name, normalized);
                return normalized;
            }));
            const results = [];
            const errors = [];
            settled.forEach((result, index) => {
                if (result.status === 'fulfilled') results.push(...result.value);
                else {
                    const message = result.reason?.message || String(result.reason);
                    errors.push(`${providers[index].name}: ${message}`);
                    console.error(`[Mod API] action=search provider=${providers[index].name} failed:`, result.reason?.stack || message);
                }
            });
            if (!results.length && errors.length) {
                const error = fail(errors.join('; '), 502); error.providerFailuresLogged = true; throw error;
            }
            return results;
        }
        if (['episodes', 'episode-list', 'list-episodes'].includes(action)) {
            if (!provider) throw fail('解析分集时必须提供 mod（mgnacg 或 sorani）');
            const mod = searchMod(provider);
            if (typeof mod.episodes !== 'function') throw fail(`插件 ${mod.name} 未提供分集编号解析能力`, 501);
            const input = body.series ?? body.id ?? body.seriesId ?? body.videoId ?? body.url;
            if (input == null || input === '') throw fail('缺少作品编号或作品 URL');
            const maxEpisodes = body.maxEpisodes == null ? 300 : Number(body.maxEpisodes);
            if (!Number.isInteger(maxEpisodes) || maxEpisodes < 1 || maxEpisodes > 500) {
                throw fail('maxEpisodes 必须是 1 到 500 之间的整数');
            }
            return raceWithAbort(Promise.resolve().then(() => mod.episodes(input, { signal, maxEpisodes })), signal);
        }
        throw fail('action 仅支持 search 或 episodes');
    }
    return { execute };
}

module.exports = { createCatalogService };
