const taskMonitor = (() => {
    const byId = id => document.getElementById(id);
    const logs = byId('parsed-logs');
    const phases = { waiting: '等待执行', resolve: '解析媒体', download: '下载', compress: '压缩',
        merge: '拼接片段', output: '输出文件', ready: '成品就绪' };
    const outcomes = { completed: '已完成', failed: '失败', cancelled: '已取消', interrupted: '已中断', stopping: '正在停止' };
    const owns = id => {
        try { return !!localStorage.getItem('video.task.' + id); } catch { return false; }
    };
    let visible = false;
    let timer, request, historyRequest, segment;
    let records = [], history = null, signature = null;
    const valid = n => Number.isFinite(n) && n >= 0;
    function duration(seconds) {
        if (!valid(seconds)) return '估算中';
        const n = Math.ceil(seconds);
        return n >= 60 ? Math.floor(n / 60) + ' 分 ' + n % 60 + ' 秒' : n + ' 秒';
    }
    function estimate(task) {
        const d = task.download || {}, p = task.processing || {};
        const elapsed = task.phaseElapsedMs / 1000;
        const remaining = (left, speed) => left <= 0 ? 0 : speed > 0 ? left / speed : null;
        if (task.phase === 'download' && valid(d.totalBytes) && valid(d.downloadedBytes)) {
            segment = null;
            return remaining(d.totalBytes - d.downloadedBytes, d.bytesPerSecond);
        }
        if (task.phase === 'download' && d.percentBasis === 'segments' && d.totalSegments > 0 && valid(d.completedSegments)) {
            const key = [task.taskId, task.batch.index, task.phaseStartedAt, d.totalSegments].join('/');
            if (!segment || segment.key !== key || d.completedSegments < segment.last || elapsed < segment.start) {
                segment = { key, start: elapsed, count: d.completedSegments };
            }
            segment.last = d.completedSegments;
            const delta = elapsed - segment.start;
            return remaining(d.totalSegments - d.completedSegments, delta >= 1 ? (d.completedSegments - segment.count) / delta : 0);
        }
        segment = null;
        if (task.phase === 'compress' && valid(p.totalMediaMs) && valid(p.processedMediaMs)) {
            return remaining(p.totalMediaMs - p.processedMediaMs, elapsed >= 1 ? p.processedMediaMs / elapsed : 0);
        }
        return null;
    }
    function renderTask(summary) {
        const task = summary.task || summary.lastTask;
        const active = task?.status === 'running';
        const owner = byId('task-owner');
        owner.hidden = !task;
        const own = task && owns(task.taskId);
        owner.dataset.remote = String(!own);
        owner.textContent = task ? (own ? '本机任务' : '其他客户端任务') + ' · #' + task.code : '';
        byId('current-task').textContent = task?.title || (task ? '#' + task.code : '暂无任务');
        const d = task?.download || {}, p = task?.processing || {};
        const percent = task?.status === 'completed' ? 100 : task?.phase === 'download' ? d.percent : p.percent;
        const stage = outcomes[task?.status] || phases[task?.phase] || '等待执行';
        byId('current-progress').textContent = task ? stage + (valid(percent) ? ' · ' + Math.floor(percent) + '%' : '') : '—';
        const track = byId('progress-track');
        track.hidden = !task || (!active && !valid(percent));
        if (valid(percent)) track.value = percent;
        else track.removeAttribute('value');
        byId('task-eta').textContent = active && ['download','compress'].includes(task.phase) ? duration(estimate(task)) : '—';
        if (!active) segment = null;
        const metrics = [];
        if (valid(task?.elapsedMs)) metrics.push('已用 ' + duration(task.elapsedMs / 1000));
        const mib = n => (n / 1048576).toFixed(1) + ' MiB';
        if (task?.phase === 'download') {
            if (valid(d.downloadedBytes)) metrics.push(mib(d.downloadedBytes) + (valid(d.totalBytes) ? ' / ' + mib(d.totalBytes) : ''));
            if (valid(d.bytesPerSecond)) metrics.push(mib(d.bytesPerSecond) + '/s');
            if (valid(d.completedSegments)) metrics.push('分片 ' + d.completedSegments + ' / ' + d.totalSegments);
        } else if (valid(p.processedMediaMs)) metrics.push('已处理 ' + duration(p.processedMediaMs / 1000));
        if (task?.error || task?.message) metrics.push(task.error || task.message);
        byId('task-metrics').textContent = metrics.join(' · ') || '—';
        byId('current-queue').textContent = task?.batch ? '第 ' + task.batch.index + ' / ' + task.batch.total + ' 项' : '—';
    }
    const categories = [
        ['队列', /队列/], ['拼接', /拼接/], ['压缩', /压缩|原画直出/], ['下载', /下载|分片/],
        ['嗅探', /嗅探|命中/], ['解析', /页面|浏览器/], ['插件', /插件/],
        ['命名', /成品命名|同批次重名/], ['保存', /保存/], ['任务', /任务开始|任务完成/]
    ];
    function parseEntry(entry) {
        const modules = [];
        let code = entry.code;
        const message = entry.message.replace(/^(?:\[[^\]\n]+\]\s*)+/, prefix => {
            for (const [,tag] of prefix.matchAll(/\[([^\]]+)\]/g)) {
                if (/^T \d+$/.test(tag)) code ??= tag.slice(2);
                else if (tag !== '进程') modules.push(tag);
            }
            return '';
        });
        let level = entry.level;
        if (level !== 'ERROR' && /^(?:⚠|❕)|重试|切换到线路/.test(message)) level = 'WARN';
        else if (/^❌|任务失败|日志失败/.test(message)) level = 'ERROR';
        else if (level === 'INFO' && /^✅|任务完成|队列完成|已保存/.test(message)) level = 'SUCCESS';
        return { message, level, code, category: categories.find(([,pattern]) => pattern.test(message))?.[0] || modules.join(' / ') };
    }
    function renderLogs() {
        const entries = history?.entries || records;
        const filter = byId('log-source').value, issues = byId('issues-only').checked, raw = byId('raw-log').checked;
        const key = JSON.stringify([entries[0]?.id, entries.at(-1)?.id, entries.length, filter, issues, raw]);
        if (key === signature) return;
        signature = key;
        const following = !history && logs.scrollHeight - logs.clientHeight - logs.scrollTop < 48;
        const fragment = document.createDocumentFragment();
        for (const entry of entries) {
            const { message, level, code, category } = parseEntry(entry);
            const source = entry.taskId || code ? 'task' : 'server';
            const mine = entry.taskId && owns(entry.taskId);
            const matches = filter === 'all' || filter === source || (source === 'task' && filter === (mine ? 'mine' : 'others'));
            if (!matches || issues && !['WARN','WARNING','ERROR'].includes(level)) continue;
            const row = document.createElement('div');
            row.className = 'log-record';
            row.dataset.level = level;
            if (raw) row.textContent = entry.raw;
            else {
                const meta = document.createElement('small');
                const time = new Date(entry.time).toLocaleTimeString('zh-CN', {hour12:false});
                meta.textContent = [time, level, source === 'server' ? '服务端' : (mine ? '本机 #' : '其他 #') + (code ?? '—'), category].filter(Boolean).join(' · ');
                const msg = document.createElement('div');
                msg.textContent = message;
                row.append(meta, msg);
                const progress = entry.progressGroup && /(?:下载|压缩)[:：]\s*([\d.]+)%/.exec(msg.textContent);
                if (progress) {
                    const bar = document.createElement('progress');
                    bar.max = 100; bar.value = Number(progress[1]); bar.setAttribute('aria-label', '日志进度'); row.append(bar);
                }
            }
            fragment.append(row);
        }
        logs.replaceChildren(fragment.childNodes.length ? fragment : '暂无符合条件的日志');
        if (following) logs.scrollTop = logs.scrollHeight;
    }
    async function refresh() {
        if (!visible || document.hidden || request) return;
        const controller = new AbortController();
        request = controller;
        try {
            const data = await requestJson('/api/ui/monitor', { signal: controller.signal });
            if (controller.signal.aborted) return;
            records = data.records;
            renderTask(data.summary);
            renderLogs();
            if (!historyRequest) byId('monitor-feedback').textContent = '';
        } catch (e) {
            if (!controller.signal.aborted && !handleProtectedError(e)) byId('monitor-feedback').textContent = '监控刷新失败：' + e.message;
        } finally {
            if (request === controller) {
                request = null;
                if (visible && !document.hidden) timer = setTimeout(refresh, 1200);
            }
        }
    }
    function show(value) {
        visible = value;
        clearTimeout(timer);
        request?.abort();
        request = null;
        refresh();
    }
    function latest() {
        historyRequest?.abort();
        historyRequest = history = null;
        byId('log-latest').hidden = true;
        byId('log-history').disabled = false;
        renderLogs();
        logs.scrollTop = logs.scrollHeight;
        show(visible);
    }
    byId('log-history').addEventListener('click', async () => {
        const button = byId('log-history');
        button.disabled = true;
        const controller = new AbortController();
        historyRequest = controller;
        try {
            const before = history?.nextCursor || records[0]?.startCursor;
            const page = await requestJson('/api/ui/log/history' + (before ? '?before=' + encodeURIComponent(before) : ''), { signal:controller.signal });
            if (controller.signal.aborted) return;
            history = page;
            byId('log-latest').hidden = false;
            button.disabled = !page.hasMore;
            renderLogs();
            logs.scrollTop = 0;
        } catch (e) {
            if (!controller.signal.aborted && !handleProtectedError(e)) {
                byId('monitor-feedback').textContent = e.message;
                button.disabled = false;
            }
        } finally { if (controller === historyRequest) historyRequest = null; }
    });
    byId('log-export').addEventListener('click', async event => {
        const button = event.currentTarget;
        button.disabled = true;
        try {
            const file = await requestJson('/api/ui/log/export', { method: 'POST' });
            const link = document.createElement('a');
            link.href = file.href; link.download = file.name; link.click();
        } catch (error) {
            if (!handleProtectedError(error)) byId('monitor-feedback').textContent = error.message;
        } finally { button.disabled = false; }
    });
    byId('log-latest').addEventListener('click', latest);
    for (const id of ['log-source','issues-only','raw-log']) byId(id).addEventListener('change', renderLogs);
    document.addEventListener('visibilitychange', () => show(visible));
    return { show, latest, remember(id) {
        try { localStorage.setItem('video.task.' + id, '1'); } catch {}
        signature = null;
        show(visible);
    } };
})();
