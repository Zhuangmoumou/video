(() => {
    const dialog = document.getElementById('credential-dialog');
    const form = document.getElementById('credential-form');
    const editor = document.getElementById('credential-editor');
    const site = document.getElementById('credential-site');
    const fields = document.getElementById('credential-fields');
    const status = document.getElementById('credential-status');
    const save = document.getElementById('save-credentials');
    const close = document.getElementById('close-credentials');
    const endpoint = '/api/ui/credentials';
    const browser = document.getElementById('credential-browser');
    const viewer = document.getElementById('credential-viewer');
    const overlay = document.getElementById('browser-dialog');
    const feedback = document.getElementById('viewer-feedback');
    let providers = new Map();
    let selected;
    let loading;
    let saving = false;

    function hideViewer() {
        if (overlay.open) overlay.close();
        feedback.textContent = '';
        viewer.removeAttribute('src');
    }

    function showBrowser(state) {
        if (state !== 'pending') hideViewer();
        browser.hidden = !state;
        document.getElementById('browser-site').textContent = providers.get(selected)?.label || '站点浏览器';
        document.getElementById('browser-state').textContent = ({
            closed: '站点浏览器已关闭', pending: '站点浏览器等待验证',
            closing: '站点浏览器正在关闭'
        })[state] || '';
        browser.querySelector('[data-browser="open"]').textContent = '打开站点浏览器';
        for (const panel of [browser, overlay]) {
            panel.querySelector('[data-browser="confirm"]').hidden = state !== 'pending';
        }
        browser.querySelector('[data-browser="close"]').hidden = state === 'closed';
    }

    async function browserAction(event) {
        const action = event.target.closest('[data-browser]')?.dataset.browser;
        if (!action || saving) return;
        if (action === 'back') {
            hideViewer();
            showBrowser(providers.get(selected).browserState);
            status.textContent = '';
            browser.querySelector('[data-browser="open"]').focus();
            return;
        }
        if (action === 'close' && !window.confirm('结束本站点的浏览器会话？下次使用时需要重新登录。')) return;
        if (action === 'open' && !window.isSecureContext) {
            status.textContent = '使用远程桌面需要通过 HTTPS 或本机回环地址打开控制台';
            return;
        }
        if (action === 'confirm' && !save.disabled && !window.confirm('用此次登录凭据替换本站点尚未保存的手动修改？')) return;
        saving = true;
        editor.disabled = close.disabled = true;
        if (action === 'open' && !overlay.open) overlay.showModal();
        const output = overlay.open ? feedback : status;
        overlay.querySelectorAll('button').forEach(button => { button.disabled = true; });
        output.textContent = action === 'open' ? '正在连接站点浏览器…' : '正在更新会话状态…';
        try {
            const response = await fetch(endpoint + '/' + encodeURIComponent(selected) + '/browser/' + action, {
                method: 'POST', credentials: 'same-origin', cache: 'no-store'
            });
            const result = await response.json();
            if (response.ok && action === 'open') {
                viewer.src = result.viewerUrl;
            }
            if (result.state) {
                providers.get(selected).browserState = result.state;
                showBrowser(result.state);
            }
            if (!response.ok) throw new ApiError(result.error || '浏览器请求失败', response.status, result.code);
            output.textContent = '';
            if (action === 'confirm') {
                const provider = providers.get(selected);
                const account = result.account ? '（' + result.account + '）' : '';
                provider.fields = result.fields;
                showProvider();
                const labels = result.fields.filter(field => field.configured).map(field => field.label);
                status.textContent = provider.label + account + ' 已保存' + labels.join('、') + '。' +
                    (result.warning || '站点浏览器已关闭。');
            }
        } catch (error) {
            if (!handleProtectedError(error)) (overlay.open ? feedback : status).textContent = error.message;
        } finally {
            saving = false;
            editor.disabled = close.disabled = false;
            overlay.querySelectorAll('button').forEach(button => { button.disabled = false; });
        }
    }
    browser.addEventListener('click', browserAction);
    overlay.addEventListener('click', browserAction);
    overlay.addEventListener('cancel', event => {
        event.preventDefault();
        if (!saving) hideViewer();
    });

    function changes() {
        const patch = {};
        for (const row of fields.children) {
            const input = row.querySelector('[data-key]');
            if (row.querySelector('input[type="checkbox"]')?.checked) patch[input.dataset.key] = null;
            else if (input.value.trim()) patch[input.dataset.key] = input.value;
        }
        return patch;
    }

    function updateSave() {
        save.disabled = !Object.keys(changes()).length;
    }

    function showProvider() {
        if (selected !== site.value) hideViewer();
        selected = site.value;
        fields.replaceChildren();
        const provider = providers.get(selected);
        showBrowser(provider?.browserState);
        status.textContent = provider?.error || '';
        for (const field of provider?.fields || []) {
            const row = document.createElement('div');
            row.className = 'credential-row';
            const label = document.createElement('label');
            label.className = 'field';
            const title = document.createElement('span');
            title.textContent = field.label + (field.configured ? ' · 已填写' : ' · 未填写');
            const input = document.createElement(field.formats?.includes('cookie-editor') ? 'textarea' : 'input');
            if (input.tagName === 'INPUT') input.type = field.type === 'text' ? 'text' : 'password';
            input.autocomplete = 'off';
            input.spellcheck = false;
            input.dataset.key = field.key;
            input.placeholder = field.configured ? '填写新值以替换' : '填写' + field.label;
            label.append(title, input);
            if (field.help) {
                const help = document.createElement('small');
                help.textContent = field.help;
                label.append(help);
            }
            row.append(label);
            if (field.configured) {
                const clear = document.createElement('label');
                clear.className = 'credential-clear';
                const checkbox = document.createElement('input');
                checkbox.type = 'checkbox';
                checkbox.setAttribute('aria-label', '清除' + field.label);
                input.addEventListener('input', () => {
                    checkbox.disabled = input.value.length > 0;
                });
                checkbox.addEventListener('change', () => {
                    input.disabled = checkbox.checked;
                    updateSave();
                });
                clear.append(checkbox, '保存时清除');
                row.append(clear);
            }
            fields.append(row);
        }
        updateSave();
    }

    document.getElementById('open-credentials').addEventListener('click', async () => {
        editor.disabled = true;
        status.textContent = '正在读取填写状态…';
        dialog.showModal();
        const controller = new AbortController();
        loading = controller;
        try {
            const list = await requestJson(endpoint, { signal: controller.signal });
            providers = new Map(list.map(provider => [provider.name, provider]));
            site.replaceChildren(...list.map(provider => new Option(provider.label, provider.name)));
            const taskMod = document.getElementById('mod-select').value;
            if (providers.has(taskMod)) site.value = taskMod;
            showProvider();
            if (!list.length) status.textContent = '当前插件均未声明凭据字段';
            editor.disabled = !list.length;
        } catch (error) {
            if (!controller.signal.aborted && !handleProtectedError(error)) status.textContent = error.message;
        }
    });
    site.addEventListener('change', () => {
        if (!save.disabled && !window.confirm('放弃当前站点尚未保存的修改？')) {
            site.value = selected;
            return;
        }
        showProvider();
    });
    fields.addEventListener('input', updateSave);
    close.addEventListener('click', () => dialog.close());
    dialog.addEventListener('cancel', event => {
        if (saving) event.preventDefault();
    });
    dialog.addEventListener('close', () => {
        loading?.abort();
        fields.replaceChildren();
        site.replaceChildren();
        providers.clear();
        showBrowser(null);
        status.textContent = '';
    });
    form.addEventListener('submit', async event => {
        event.preventDefault();
        if (save.disabled || saving) return;
        saving = true;
        editor.disabled = true;
        close.disabled = true;
        status.textContent = '正在保存…';
        try {
            const provider = await requestJson(endpoint + '/' + encodeURIComponent(selected), {
                method: 'PATCH',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(changes())
            });
            providers.set(selected, provider);
            showProvider();
            status.textContent = provider.label + '的凭据已保存';
        } catch (error) {
            if (!handleProtectedError(error)) status.textContent = error.message;
        } finally {
            saving = false;
            editor.disabled = false;
            close.disabled = false;
        }
    });
})();
