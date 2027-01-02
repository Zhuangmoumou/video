class ApiError extends Error {
    constructor(message, status, code) {
        super(message);
        this.name = 'ApiError';
        this.status = status;
        this.code = code;
    }
}

const state = {
    originConfig: [],
    mods: ['none'],
    searchMods: [],
    downloadMods: [],
    resolutions: [],
    namingModes: [],
    selectedOrigin: '',
    selectedResolution: 'source',
    selectedNaming: '',
    namingTouched: false,
    files: [],
    busy: false,
    streamText: '正在初始化...',
    streamLock: false,
    timer: null,
    lastServerLogText: '',
    logHoldUntil: 0,
    catalogResults: [],
    episodeResults: [],
    expandedResultIndex: -1,
    selectedEpisodes: new Map(),
    catalogBusy: false,
    catalogController: null
};

const els = {
    logoutBtn: document.getElementById('logout-btn'),
    serverStatus: document.getElementById('server-status'),
    apiStatus: document.getElementById('api-status'),
    taskId: document.getElementById('task-id'),
    regenCode: document.getElementById('regen-code'),
    taskForm: document.getElementById('task-form'),
    searchMod: document.getElementById('search-mod'),
    searchForm: document.getElementById('search-form'),
    searchKeyword: document.getElementById('search-keyword'),
    searchSubmit: document.getElementById('search-submit'),
    searchSource: document.getElementById('search-source'),
    searchStatus: document.getElementById('search-status'),
    searchResults: document.getElementById('search-results'),
    episodeActions: document.getElementById('episode-actions'),
    selectedEpisodeCount: document.getElementById('selected-episode-count'),
    downloadSelected: document.getElementById('download-selected'),
    downloadCapabilityNote: document.getElementById('download-capability-note'),
    originSelect: document.getElementById('origin-select'),
    originField: document.querySelector('.origin-field'),
    inputText: document.getElementById('input-text'),
    fileInput: document.getElementById('file-input'),
    modSelect: document.getElementById('mod-select'),
    resolutionSelect: document.getElementById('resolution-select'),
    namingSelect: document.getElementById('naming-select'),
    sourcePreview: document.getElementById('source-preview'),
    sourceField: document.querySelector('.source-field'),
    stopBtn: document.getElementById('stop-btn'),
    clearLogBtn: document.getElementById('clear-log-btn'),
    clearOutputBtn: document.getElementById('clear-output-btn'),
    refreshState: document.getElementById('refresh-state'),
    refreshFiles: document.getElementById('refresh-files'),
    logView: document.getElementById('log-view'),
    fileList: document.getElementById('file-list'),
    fileStatus: document.getElementById('file-status'),
    templateList: document.getElementById('template-list'),
    templatesSection: document.querySelector('.templates-section')
};

const pages = [...document.querySelectorAll('[data-page]')];
const navigation = document.querySelector('.navigation');

function showPage(focusHeading = false) {
    const page = pages.find(item => item.dataset.page === location.hash.slice(1)) || pages[0];
    for (const item of pages) item.hidden = item !== page;
    const active = page.dataset.page === 'search' ? 'download' : page.dataset.page;
    navigation.dataset.active = active;
    taskMonitor.show(active === 'tasks');
    for (const link of navigation.querySelectorAll('a')) {
        if (link.hash === '#' + active) link.setAttribute('aria-current', page.dataset.page === 'search' ? 'location' : 'page');
        else link.removeAttribute('aria-current');
    }
    if (focusHeading) {
        page.querySelector('h1').focus({ preventScroll: true });
        window.scrollTo(0, 0);
    }
}

function isPluginMode() {
    const mod = els.modSelect.value;
    return Boolean(mod && mod !== 'none');
}

function syncTemplateMode() {
    const pluginMode = isPluginMode();
    document.body.classList.toggle('plugin-mode', pluginMode);
    els.originField.hidden = pluginMode;
    els.sourceField.hidden = pluginMode;
    els.templatesSection.hidden = pluginMode;
    els.originSelect.disabled = pluginMode || state.streamLock;
    if (pluginMode) els.sourcePreview.value = '';
    else renderTemplatePreview();
}

function esc(value) {
    return String(value ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function setLog(text) {
    const distanceFromBottom = els.logView.scrollHeight - els.logView.scrollTop - els.logView.clientHeight;
    const followLatest = state.streamLock || Date.now() < state.logHoldUntil || distanceFromBottom < 48;
    state.streamText = text || '等待提交...';
    els.logView.textContent = state.streamText;
    if (followLatest) {
        requestAnimationFrame(() => {
            els.logView.scrollTop = els.logView.scrollHeight;
        });
    }
}

function appendLog(text) {
    const next = state.streamText && state.streamText !== '等待提交...'
        ? `${state.streamText}\n\n${text}`
        : text;
    setLog(next);
}

function buildCode() {
    return String(Date.now()).slice(-6);
}

function stopAutoRefresh() {
    if (state.timer) {
        clearInterval(state.timer);
        state.timer = null;
    }
}

function startAutoRefresh() {
    stopAutoRefresh();
    state.timer = setInterval(() => {
        refreshAll().catch((error) => {
            if (!handleProtectedError(error)) {
                appendLog(`错误: ${error.message || error}`);
            }
        });
    }, 5000);
}

function readConfigSourceParts(value) {
    const raw = String(value || '').trim();
    if (!raw) return [];
    return raw.split('-').map((item) => item.trim()).filter(Boolean);
}

function applyTemplate(template, parts) {
    let output = String(template || '');
    for (let i = 0; i < 9; i += 1) {
        output = output.replaceAll(`{${i + 1}}`, parts[i] ?? '');
    }
    return output;
}

function renderOrigins(list = []) {
    state.originConfig = list;
    if (!list.length) {
        state.selectedOrigin = '';
        els.originSelect.innerHTML = '<option value="">未加载来源</option>';
        els.originSelect.value = '';
        els.sourcePreview.value = '';
        return;
    }

    const fallback = list.length ? '0' : '';
    const nextSelected = state.selectedOrigin !== '' && list[Number(state.selectedOrigin)] ? state.selectedOrigin : fallback;
    state.selectedOrigin = nextSelected;
    els.originSelect.innerHTML = list.map((item, index) => (
        `<option value="${esc(String(index))}">${esc(item.name)}</option>`
    )).join('');
    els.originSelect.value = nextSelected;
    renderTemplatePreview();
}

function renderTemplatePreview() {
    if (isPluginMode()) {
        els.sourcePreview.value = '';
        return;
    }
    const item = state.originConfig[Number(state.selectedOrigin)] || state.originConfig[0];
    if (!item) {
        els.sourcePreview.value = '';
        return;
    }

    const parts = readConfigSourceParts(els.inputText.value);
    els.sourcePreview.value = applyTemplate(item.url, parts);
}

function renderMods(mods = ['none']) {
    state.mods = mods.length ? mods : ['none'];
    state.downloadMods = state.mods.filter((mod) => mod && mod !== 'none');
    const nextSelected = state.mods.includes(els.modSelect.value)
        ? els.modSelect.value
        : (state.mods.includes('none') ? 'none' : state.mods[0]);
    const options = state.mods.map(mod => `<option value="${esc(mod)}">${mod === 'none' ? '未启用' : esc(mod)}</option>`).join('');
    for (const select of [els.modSelect, els.searchMod]) {
        select.innerHTML = options;
        select.value = nextSelected;
    }
    syncTemplateMode();
    updateSearchAvailability();
    updateEpisodeActions();
}

function renderSearchProviders(mods = []) {
    state.searchMods = Array.isArray(mods) ? mods.filter((mod) => typeof mod === 'string' && mod.trim()) : [];
    updateSearchAvailability();
}

function updateSearchAvailability(resetStatus = false) {
    const mod = els.modSelect.value;
    const selectedMod = mod && mod !== 'none';
    const supported = selectedMod && state.searchMods.includes(mod);
    els.searchSource.textContent = !selectedMod
        ? '尚未选择搜索插件'
        : `搜索站点：${mod}${supported ? '' : '（不支持搜索）'}`;
    els.searchSubmit.disabled = !supported || state.catalogBusy;
    els.searchForm.setAttribute('aria-busy', String(state.catalogBusy));
    if (resetStatus) {
        setCatalogStatus(supported ? '输入关键词后搜索。' : (selectedMod ? '当前插件不支持搜索。' : '请先选择支持搜索的插件。'));
    }
}

function renderResolutions(resolutions = []) {
    state.resolutions = resolutions;
    if (!resolutions.length) {
        state.selectedResolution = 'api-default';
        els.resolutionSelect.innerHTML = '<option value="api-default">未加载分辨率</option>';
        els.resolutionSelect.value = 'api-default';
        els.apiStatus.textContent = '等待加载';
        return;
    }

    els.resolutionSelect.innerHTML = resolutions
        .map((item) => `<option value="${esc(item.id)}">${esc(item.label)}</option>`)
        .join('');
    const selected = resolutions.find((item) => item.id === state.selectedResolution)
        ? state.selectedResolution
        : (resolutions[0]?.id || 'api-default');
    state.selectedResolution = selected;
    els.resolutionSelect.value = selected;
    els.apiStatus.textContent = els.resolutionSelect.selectedOptions[0]?.textContent || '等待加载';
}

function renderNamingModes(modes = [], defaultMode = 'default') {
    if (!els.namingSelect) return;
    const list = Array.isArray(modes) && modes.length
        ? modes
        : [
            { id: 'default', label: '默认命名' },
            { id: 'anime', label: '番剧名-集数-集名' }
        ];
    state.namingModes = list;
    els.namingSelect.innerHTML = list
        .map((item) => `<option value="${esc(item.id)}">${esc(item.label)}</option>`)
        .join('');
    const desired = state.namingTouched && state.selectedNaming
        ? state.selectedNaming
        : (defaultMode || 'default');
    const selected = list.find((item) => item.id === desired)
        ? desired
        : (list[0]?.id || 'default');
    state.selectedNaming = selected;
    els.namingSelect.value = selected;
}

function renderFiles(files = []) {
    document.getElementById('file-count').textContent = String(files.length);
    state.files = files;
    if (!files.length) {
        els.fileList.innerHTML = '<div class="empty-files"><svg class="icon" aria-hidden="true"><use href="/ui/glyphs.svg#folder"></use></svg>暂无输出文件</div>';
        return;
    }

    els.fileList.innerHTML = files.map((file) => `
        <div class="item file-item">
            <svg class="icon file-icon" aria-hidden="true"><use href="/ui/glyphs.svg#video"></use></svg>
            <strong>${esc(file.name)}</strong>
            <span>${esc(file.sizeText)} · ${esc(file.modifiedAtText || file.modifiedAt)}</span>
            <a href="${esc(file.href)}" target="_blank" rel="noreferrer">打开</a>
        </div>
    `).join('');
}

function renderTemplates() {
    if (!state.originConfig.length) {
        els.templateList.innerHTML = '<div class="item"><span>暂无模板</span></div>';
        return;
    }

    els.templateList.innerHTML = state.originConfig.map((item) => `
        <div class="item">
            <strong>${esc(item.name)}</strong>
            <span>${esc(item.url)}</span>
        </div>
    `).join('');
}

function setCatalogStatus(message) {
    els.searchStatus.textContent = message;
}

function cancelCatalogRequest() {
    if (state.catalogController) {
        state.catalogController.abort();
        state.catalogController = null;
    }
}

function episodeSelectionKey(episode) {
    return `${episode.mod}\u001f${episode.input}`;
}

function updateEpisodeActions() {
    const selected = [...state.selectedEpisodes.values()];
    const providers = [...new Set(selected.map((episode) => episode.mod))];
    const unavailable = providers.filter((mod) => !state.downloadMods.includes(mod));
    const canDownload = selected.length > 0
        && unavailable.length === 0
        && !state.busy
        && !state.streamLock;

    els.episodeActions.hidden = state.catalogResults.length === 0 && selected.length === 0;
    els.selectedEpisodeCount.textContent = `已选 ${selected.length} 集`;
    els.downloadSelected.disabled = !canDownload;
    els.downloadSelected.textContent = state.streamLock ? '任务处理中…' : `下载选中${selected.length ? ` (${selected.length})` : ''}`;
    els.downloadCapabilityNote.hidden = unavailable.length === 0;
    els.downloadCapabilityNote.textContent = unavailable.length
        ? `${unavailable.join('、')} 暂无下载插件`
        : '';
    const clearButton = els.episodeActions.querySelector('[data-catalog-action="clear-selection"]');
    if (clearButton) clearButton.disabled = selected.length === 0;
}

function renderEpisodeRows() {
    if (state.catalogBusy && state.expandedResultIndex >= 0 && !state.episodeResults.length) {
        return '<p class="episode-empty">正在解析分集…</p>';
    }
    if (!state.episodeResults.length) {
        return '<p class="episode-empty">没有解析到分集。</p>';
    }

    return `<div class="episode-list">${state.episodeResults.map((episode, index) => {
        const key = episodeSelectionKey(episode);
        const checked = state.selectedEpisodes.has(key);
        return `
            <label class="episode-item${checked ? ' is-selected' : ''}">
                <input type="checkbox" data-episode-index="${index}" ${checked ? 'checked' : ''}>
                <span class="episode-title">${esc(episode.title || episode.input)}</span>
                <span class="episode-code">${esc(episode.input)}</span>
            </label>
        `;
    }).join('')}</div>`;
}

function renderCatalogResults() {
    const empty = document.getElementById('catalog-empty');
    const panes = document.getElementById('catalog-panes');
    empty.hidden = state.catalogResults.length > 0;
    panes.hidden = !empty.hidden;
    empty.textContent = state.catalogBusy ? '正在搜索…' : '暂无搜索结果';
    const selected = state.catalogResults[state.expandedResultIndex];
    panes.classList.toggle('show-episodes', Boolean(selected));

    const list = document.getElementById('series-list');
    const buttons = state.catalogResults.map((item, index) => {
        const detail = [item.status, item.episodeCount == null ? '' : `${item.episodeCount} 集`, item.mod].filter(Boolean).join(' · ');
        return `<button type="button" class="series-toggle" data-catalog-action="toggle-series"
                    data-series-index="${index}" aria-expanded="${item === selected}" aria-controls="episode-results">
                    <span><strong>${esc(item.title || item.id)}</strong><small>${esc(detail)}</small></span>
                    <svg class="icon" aria-hidden="true"><use href="/ui/glyphs.svg#chevron"></use></svg>
                </button>`;
    }).join('');
    const focusedIndex = document.activeElement?.dataset.seriesIndex;
    list.innerHTML = buttons;
    if (focusedIndex != null) {
        const back = panes.querySelector('.return-series');
        if (selected && back.offsetWidth) back.focus();
        else list.children[Number(focusedIndex)]?.focus({ preventScroll: true });
    }
    document.getElementById('episode-title').textContent = selected?.title || selected?.id || '分集';
    panes.querySelector('[data-catalog-action="select-all"]').disabled = !state.episodeResults.length;
    document.getElementById('episode-results').innerHTML = selected
        ? renderEpisodeRows()
        : '<p class="episode-empty">选择作品查看分集</p>';
    updateEpisodeActions();
}

async function searchCatalog(event) {
    event.preventDefault();
    const keyword = els.searchKeyword.value.trim();
    const mod = els.modSelect.value;
    if (!keyword) {
        setCatalogStatus('请输入搜索关键词');
        els.searchKeyword.focus();
        return;
    }
    if (!mod || mod === 'none' || !state.searchMods.includes(mod)) {
        setCatalogStatus(mod && mod !== 'none' ? '当前插件不支持搜索。' : '请先选择支持搜索的插件。');
        return;
    }

    cancelCatalogRequest();
    state.catalogResults = [];
    state.episodeResults = [];
    state.expandedResultIndex = -1;
    state.selectedEpisodes.clear();
    state.catalogBusy = true;
    updateSearchAvailability();
    renderCatalogResults();
    setCatalogStatus(`正在搜索 ${mod}…`);
    const controller = new AbortController();
    state.catalogController = controller;

    try {
        const results = await requestJson('/api/ui/catalog', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ action: 'search', mod, keyword, limit: 20 }),
            signal: controller.signal
        });
        if (state.catalogController !== controller) return;
        if (!Array.isArray(results)) throw new Error('搜索响应格式无效');
        state.catalogResults = results.map((item) => ({
            ...item,
            id: String(item?.id ?? '').trim(),
            title: String(item?.title ?? '').trim(),
            mod: String(item?.mod || mod).trim()
        })).filter((item) => item.id);
        setCatalogStatus(state.catalogResults.length
            ? `搜索到 ${state.catalogResults.length} 个作品，展开作品查看分集。`
            : '没有找到作品。');
    } catch (error) {
        if (error.name === 'AbortError') return;
        if (!handleProtectedError(error)) setCatalogStatus(`搜索失败：${error.message || error}`);
    } finally {
        if (state.catalogController === controller) {
            state.catalogController = null;
            state.catalogBusy = false;
            updateSearchAvailability();
            renderCatalogResults();
        }
    }
}

async function toggleCatalogSeries(index) {
    if (state.expandedResultIndex === index) {
        cancelCatalogRequest();
        state.catalogBusy = false;
        state.expandedResultIndex = -1;
        state.episodeResults = [];
        updateSearchAvailability();
        renderCatalogResults();
        setCatalogStatus(`搜索到 ${state.catalogResults.length} 个作品。`);
        return;
    }

    const series = state.catalogResults[index];
    if (!series) return;
    cancelCatalogRequest();
    state.expandedResultIndex = index;
    state.episodeResults = [];
    state.catalogBusy = true;
    updateSearchAvailability();
    renderCatalogResults();
    setCatalogStatus(`正在解析「${series.title || series.id}」的分集…`);
    const controller = new AbortController();
    state.catalogController = controller;

    try {
        const result = await requestJson('/api/ui/catalog', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ action: 'episodes', mod: series.mod, series }),
            signal: controller.signal
        });
        if (state.catalogController !== controller) return;
        if (!result || !Array.isArray(result.episodes)) throw new Error('分集响应格式无效');
        const rawSeriesTitle = String(result.title || series.title || '').trim();
        const seriesTitle = rawSeriesTitle || String(series.id || '').trim();
        state.episodeResults = result.episodes.map((item) => {
            const input = String(item?.input ?? item?.id ?? '').trim();
            const rawEpisodeTitle = String(item?.title || '').trim();
            return {
                ...item,
                id: String(item?.id ?? input).trim(),
                input,
                title: rawEpisodeTitle || input,
                rawTitle: rawEpisodeTitle || null,
                mod: series.mod,
                seriesTitle,
                rawSeriesTitle: rawSeriesTitle || null
            };
        }).filter((item) => item.input);
        setCatalogStatus(result.truncated
            ? `解析到 ${state.episodeResults.length} 集，结果已截断。`
            : `已解析 ${state.episodeResults.length} 集。`);
    } catch (error) {
        if (error.name === 'AbortError') return;
        if (!handleProtectedError(error)) setCatalogStatus(`分集解析失败：${error.message || error}`);
    } finally {
        if (state.catalogController === controller) {
            state.catalogController = null;
            state.catalogBusy = false;
            updateSearchAvailability();
            renderCatalogResults();
        }
    }
}

function selectAllCurrentEpisodes() {
    for (const episode of state.episodeResults) {
        state.selectedEpisodes.set(episodeSelectionKey(episode), episode);
    }
    renderCatalogResults();
}

function clearSelectedEpisodes() {
    state.selectedEpisodes.clear();
    renderCatalogResults();
}

function onCatalogResultsChange(event) {
    const checkbox = event.target.closest('input[data-episode-index]');
    if (!checkbox) return;
    const episode = state.episodeResults[Number(checkbox.dataset.episodeIndex)];
    if (!episode) return;
    const key = episodeSelectionKey(episode);
    if (checkbox.checked) state.selectedEpisodes.set(key, episode);
    else state.selectedEpisodes.delete(key);
    checkbox.closest('.episode-item')?.classList.toggle('is-selected', checkbox.checked);
    updateEpisodeActions();
}

function onCatalogResultsClick(event) {
    const button = event.target.closest('[data-catalog-action]');
    if (!button) return;
    const action = button.dataset.catalogAction;
    if (action === 'toggle-series') toggleCatalogSeries(Number(button.dataset.seriesIndex));
    else if (action === 'return-series') {
        const index = state.expandedResultIndex;
        toggleCatalogSeries(index);
        document.querySelector(`[data-series-index="${index}"]`)?.focus();
    }
    else if (action === 'select-all') selectAllCurrentEpisodes();
    else if (action === 'clear-selection') clearSelectedEpisodes();
    else if (action === 'download') downloadSelectedEpisodes();
}

function renderState(data = {}) {
    state.busy = Boolean(data.busy);
    els.serverStatus.textContent = state.busy ? '忙碌' : '空闲';
    els.serverStatus.dataset.busy = String(state.busy);
    navigation.classList.toggle('has-task', state.busy);
    if (Array.isArray(data.logs) && data.logs.length) {
        state.lastServerLogText = data.logs.join('\n');
        if (!state.streamLock && Date.now() >= state.logHoldUntil) {
            setLog(state.lastServerLogText);
        }
    }
    if (!state.streamLock && state.streamText === '正在初始化...') setLog('暂无日志。');
    updateEpisodeActions();
}

async function readResponsePayload(response) {
    const text = await response.text();
    if (!text) return null;
    try {
        return JSON.parse(text);
    } catch (error) {
        return text;
    }
}

async function throwApiError(response) {
    const payload = await readResponsePayload(response);
    const errorMessage = payload && typeof payload === 'object' && payload.error
        ? payload.error
        : `请求失败: ${response.status}`;
    const errorCode = payload && typeof payload === 'object'
        ? payload.code
        : '';
    throw new ApiError(errorMessage, response.status, errorCode);
}

async function request(url, init = {}) {
    return fetch(url, {
        cache: 'no-store',
        credentials: 'same-origin',
        ...init
    });
}

async function requestJson(url, init = {}) {
    const response = await request(url, init);
    if (!response.ok) {
        await throwApiError(response);
    }
    return response.json();
}

async function requestNoContent(url, init = {}) {
    const response = await request(url, init);
    if (!response.ok) {
        await throwApiError(response);
    }
}

async function postLines(payload) {
    const response = await request('/api/task', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
    });
    if (!response.ok || !response.body) {
        await throwApiError(response);
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let streamError = '';
    const consumeLine = (line) => {
        const message = JSON.parse(line);
        if (message.type === 'error') streamError = message.error || '任务提交失败';
        handleStreamMessage(message);
    };

    while (true) {
        const { value, done } = await reader.read();
        buffer += decoder.decode(value || new Uint8Array(), { stream: !done });
        let idx = buffer.indexOf('\n');
        while (idx >= 0) {
            const line = buffer.slice(0, idx).trim();
            buffer = buffer.slice(idx + 1);
            if (line) consumeLine(line);
            idx = buffer.indexOf('\n');
        }
        if (done) break;
    }

    const tail = buffer.trim();
    if (tail) consumeLine(tail);
    return streamError;
}

function formatJsonBlock(value) {
    if (value == null) return '';
    if (typeof value === 'string') return value;
    try {
        return JSON.stringify(value, null, 2);
    } catch (error) {
        return String(value);
    }
}

function handleStreamMessage(message) {
    if (message.type === 'accepted') {
        taskMonitor.remember(message.taskId);
        return;
    }
    if (message.type === 'msg') {
        setLog(message.content);
        return;
    }
    if (message.type === 'error') {
        document.getElementById('request-details').open = true;
        appendLog(`错误: ${message.error}`);
        return;
    }
    if (message.type === 'url') {
        appendLog(`完成: ${message.title ? `${message.title}\n` : ''}${message.url}`);
        return;
    }
    if (message.type === 'stop') {
        state.logHoldUntil = Date.now() + 5000;
        appendLog(`任务已停止:\n${formatJsonBlock(message.stop)}`);
        return;
    }
    if (message.type === 'rm') {
        state.logHoldUntil = Date.now() + 5000;
        appendLog(`任务已停止并清理:\n${formatJsonBlock(message.stop)}\n\n已删除:\n${formatJsonBlock(message.del)}`);
        return;
    }
    if (message.type === 'log') {
        appendLog(`日志导出:\n${message.log}`);
    }
}

function lockForm(locked) {
    state.streamLock = locked;
    els.searchMod.disabled = locked;
    els.taskForm.querySelectorAll('input, select, textarea, button').forEach((el) => {
        el.disabled = locked && el !== els.stopBtn;
    });
    els.stopBtn.disabled = false;
    els.clearLogBtn.disabled = false;
    els.clearOutputBtn.disabled = false;
    syncTemplateMode();
    updateEpisodeActions();
}

function collectPayload() {
    const rawInput = els.inputText.value.trim();
    if (!rawInput) throw new Error('请输入编号或链接');
    const mod = els.modSelect.value;
    let input = rawInput;
    if (!mod || mod === 'none') {
        const origin = state.originConfig[Number(state.selectedOrigin)] || state.originConfig[0];
        if (!origin) throw new Error('未加载来源配置');
        input = applyTemplate(origin.url || '{1}', readConfigSourceParts(rawInput));
    }
    const displayedCode = Number(els.taskId.textContent.replace(/^#/, ''));
    const payload = {
        url: input,
        code: Number.isSafeInteger(displayedCode) && displayedCode > 0 ? displayedCode : Number(buildCode()),
        resolution: state.selectedResolution,
        naming: state.selectedNaming || 'default'
    };

    const file = els.fileInput.value.trim();
    const autoFile = payload.naming === 'anime' ? '' : buildAutoFileField(rawInput);
    if (file) {
        payload.file = file;
    } else if (autoFile) {
        payload.file = autoFile;
    }
    if (mod && mod !== 'none') payload.mod = mod;
    return payload;
}

function sanitizeAutoFileToken(value) {
    return String(value || '')
        .trim()
        .replace(/[^a-zA-Z0-9._-]+/g, '_')
        .replace(/^_+|_+$/g, '');
}

function buildAutoFileField(rawInput) {
    const tokens = String(rawInput || '')
        .split(',')
        .map((item) => item.trim());

    if (!tokens.some(Boolean)) return '';

    const names = tokens.map((item) => {
        if (!item || /^https?:\/\//i.test(item)) return '';
        return sanitizeAutoFileToken(item);
    });

    return names.some(Boolean) ? names.join(',') : '';
}

function buildEpisodeOutputName(episode, index, code) {
    const token = String(episode.input || episode.id || '')
        .trim()
        .replace(/[^a-zA-Z0-9._-]+/g, '_')
        .replace(/\.\.+/g, '_')
        .replace(/^[_.-]+|[_.-]+$/g, '')
        .slice(0, 48);
    return `search_${code}_${String(index + 1).padStart(3, '0')}_${token || 'episode'}`;
}

async function downloadSelectedEpisodes() {
    const selected = [...state.selectedEpisodes.values()];
    if (!selected.length) return;
    if (state.busy || state.streamLock) {
        setCatalogStatus('当前有下载任务正在运行，请稍后再提交。');
        return;
    }

    const providers = [...new Set(selected.map((episode) => episode.mod))];
    if (providers.length !== 1) {
        setCatalogStatus('请选择同一站点的分集后再提交。');
        return;
    }
    const mod = providers[0];
    if (!state.downloadMods.includes(mod)) {
        setCatalogStatus(`插件 ${mod} 仅支持搜索，当前没有对应的下载插件。`);
        return;
    }

    const inputs = selected.map((episode) => String(episode.input || '').trim());
    if (inputs.some((input) => !input || input.includes(','))) {
        setCatalogStatus('分集编号格式不支持批量提交，请检查插件返回的编号。');
        return;
    }

    const code = Number(buildCode());
    const useAnimeNaming = state.selectedNaming === 'anime';
    const payload = useAnimeNaming
        ? {
            code,
            resolution: state.selectedResolution,
            mod,
            naming: 'anime',
            items: selected.map((episode) => {
                const item = {
                    input: String(episode.input || '').trim(),
                    mod,
                    resolution: state.selectedResolution,
                    naming: 'anime'
                };
                if (episode.rawSeriesTitle) item.animeName = episode.rawSeriesTitle;
                if (episode.rawTitle) item.episodeName = episode.rawTitle;
                const epNumber = episode.episodeNumber ?? episode.epNo ?? episode.order;
                if (epNumber != null && epNumber !== '') item.episodeNumber = epNumber;
                return item;
            })
        }
        : {
            url: inputs.join(','),
            file: selected.map((episode, index) => buildEpisodeOutputName(episode, index, code)).join(','),
            code,
            resolution: state.selectedResolution,
            naming: state.selectedNaming || 'default',
            mod
        };
    els.taskId.textContent = `#${code}`;
    location.hash = 'tasks';
    setLog(`已提交搜索分集任务（${selected.length} 集）:\n${JSON.stringify(payload, null, 2)}`);
    setCatalogStatus(`正在下载 ${selected.length} 集…`);
    lockForm(true);
    try {
        const streamError = await postLines(payload);
        setCatalogStatus(streamError
            ? `下载任务未能提交：${streamError}`
            : `所选 ${selected.length} 集的任务已执行结束，请查看运行日志。`);
    } catch (error) {
        if (!handleProtectedError(error)) {
            appendLog(`错误: ${error.message || error}`);
            setCatalogStatus(`下载失败：${error.message || error}`);
        }
    } finally {
        lockForm(false);
        await refreshAll().catch((error) => {
            if (!handleProtectedError(error)) appendLog(`错误: ${error.message || error}`);
        });
    }
}

function redirectToLogin(reason = '') {
    stopAutoRefresh();
    const query = new URLSearchParams();
    if (reason === 'logout') query.set('logout', '1');
    if (reason === 'reauth') query.set('reauth', '1');
    const target = query.size ? `/?${query.toString()}` : '/';
    window.location.replace(target);
}

function isProtectedError(error) {
    return error instanceof ApiError
        && ['AUTH_REQUIRED', 'AUTH_NOT_CONFIGURED', 'AUTH_ORIGIN_DENIED'].includes(error.code);
}

function handleProtectedError(error) {
    if (!isProtectedError(error)) return false;
    redirectToLogin(error.code === 'AUTH_REQUIRED' ? 'reauth' : '');
    return true;
}

async function refreshAll() {
    const bootstrap = await requestJson('/api/ui/bootstrap');
    renderState(bootstrap);
    renderMods(bootstrap.mods || ['none']);
    renderSearchProviders(bootstrap.searchMods || []);
    renderResolutions(bootstrap.resolutions || []);
    renderNamingModes(bootstrap.namingModes || [], bootstrap.defaults?.naming || 'default');
    renderFiles(bootstrap.files || []);
    renderOrigins(bootstrap.origins || []);
    renderTemplates();
}

async function ensureAuthenticated() {
    const status = await requestJson('/api/auth/status');
    if (!status.configured) {
        redirectToLogin();
        return false;
    }
    if (!status.authenticated) {
        redirectToLogin('reauth');
        return false;
    }
    return true;
}

async function onSubmit(event) {
    event.preventDefault();
    let payload;
    try {
        payload = collectPayload();
    } catch (error) {
        els.inputText.setCustomValidity(error.message);
        els.inputText.reportValidity();
        els.inputText.setCustomValidity('');
        return;
    }

    location.hash = 'tasks';
    setLog(`已提交:\n${JSON.stringify(payload, null, 2)}`);
    lockForm(true);
    try {
        await postLines(payload);
    } catch (error) {
        if (!handleProtectedError(error)) {
            appendLog(`错误: ${error.message || error}`);
        }
    } finally {
        lockForm(false);
        await refreshAll().catch((error) => {
            if (!handleProtectedError(error)) {
                appendLog(`错误: ${error.message || error}`);
            }
        });
    }
}

async function onLogout() {
    try {
        await requestNoContent('/api/auth/logout', {
            method: 'POST'
        });
    } catch (error) {
        if (handleProtectedError(error)) return;
    }

    redirectToLogin('logout');
}

function bindEvents() {
    window.addEventListener('hashchange', () => showPage(true));
    showPage();
    els.logoutBtn.addEventListener('click', onLogout);
    els.searchForm.addEventListener('submit', searchCatalog);
    els.searchMod.addEventListener('change', () => {
        els.modSelect.value = els.searchMod.value;
        els.modSelect.dispatchEvent(new Event('change'));
    });
    els.modSelect.addEventListener('change', () => {
        els.searchMod.value = els.modSelect.value;
        syncTemplateMode();
        cancelCatalogRequest();
        state.catalogBusy = false;
        state.catalogResults = [];
        state.episodeResults = [];
        state.expandedResultIndex = -1;
        state.selectedEpisodes.clear();
        renderCatalogResults();
        updateSearchAvailability(true);
    });
    els.searchResults.addEventListener('click', onCatalogResultsClick);
    els.searchResults.addEventListener('change', onCatalogResultsChange);
    els.episodeActions.addEventListener('click', onCatalogResultsClick);
    els.originSelect.addEventListener('change', () => {
        state.selectedOrigin = els.originSelect.value;
        renderTemplatePreview();
    });
    els.inputText.addEventListener('input', renderTemplatePreview);
    els.resolutionSelect.addEventListener('change', () => {
        state.selectedResolution = els.resolutionSelect.value;
        els.apiStatus.textContent = els.resolutionSelect.selectedOptions[0].textContent;
    });
    if (els.namingSelect) {
        els.namingSelect.addEventListener('change', () => {
            state.selectedNaming = els.namingSelect.value;
            state.namingTouched = true;
        });
    }
    els.regenCode.addEventListener('click', () => {
        els.taskId.textContent = `#${buildCode()}`;
    });
    els.taskForm.addEventListener('submit', onSubmit);
    els.stopBtn.addEventListener('click', async () => {
        if (!window.confirm('停止服务端当前任务和剩余队列？')) return;
        let result = null;
        try {
            result = await requestJson('/api/task/stop', { method: 'POST' });
        } catch (error) {
            if (!handleProtectedError(error)) {
                appendLog(`错误: ${error.message || error}`);
            }
        } finally {
            lockForm(false);
            await refreshAll().catch((error) => {
                if (!handleProtectedError(error)) {
                    appendLog(`错误: ${error.message || error}`);
                }
            });
            if (result) handleStreamMessage(result);
        }
    });
    els.clearLogBtn.addEventListener('click', async () => {
        try {
            await requestNoContent('/api/ui/log/clear', { method: 'POST' });
            state.lastServerLogText = '';
            setLog('日志已清空。');
            taskMonitor.latest();
        } catch (error) {
            if (!handleProtectedError(error)) appendLog(`错误: ${error.message || error}`);
        }
    });
    els.clearOutputBtn.addEventListener('click', async () => {
        if (!window.confirm('停止服务端任务并删除全部输出文件？')) return;
        els.fileStatus.textContent = '正在清理…';
        try {
            const result = await requestJson('/api/task/clean', { method: 'POST' });
            handleStreamMessage(result);
            renderFiles(await requestJson('/api/ui/files'));
            els.fileStatus.textContent = '清理完成。';
        } catch (error) {
            if (!handleProtectedError(error)) els.fileStatus.textContent = `清理失败：${error.message || error}`;
        } finally {
            lockForm(false);
        }
    });
    els.refreshState.addEventListener('click', async () => {
        taskMonitor.latest();
        try {
            await refreshAll();
        } catch (error) {
            if (!handleProtectedError(error)) {
                appendLog(`错误: ${error.message || error}`);
            }
        }
    });
    els.refreshFiles.addEventListener('click', async () => {
        try {
            renderFiles(await requestJson('/api/ui/files'));
            els.fileStatus.textContent = '文件列表已刷新。';
        } catch (error) {
            if (!handleProtectedError(error)) {
                els.fileStatus.textContent = `刷新失败：${error.message || error}`;
            }
        }
    });
}

async function bootstrap() {
    bindEvents();
    const ready = await ensureAuthenticated();
    if (!ready) return;

    els.taskId.textContent = `#${buildCode()}`;
    await refreshAll();
    startAutoRefresh();
}

bootstrap().catch((error) => {
    if (!handleProtectedError(error)) {
        els.serverStatus.textContent = '初始化失败';
        location.hash = 'tasks';
        setLog(`初始化失败:\n${error.message || error}`);
    }
});
