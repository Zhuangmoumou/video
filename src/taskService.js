const fs = require('fs-extra');
const path = require('path');
const crypto = require('crypto');
const { pipeline } = require('stream/promises');
const {
    ROOT_DIR, OUT_DIR, API_DEFAULT_RESOLUTION, FRONTEND_DEFAULT_RESOLUTION, RESOLUTION_PRESETS,
    DEFAULT_NAMING_MODE, getUiResolutionOptions, getCompressionProfile,
    normalizeNamingMode, getDefaultNamingMode, getUiNamingOptions
} = require('./config');
const { sanitizeModName, sanitizeTaskFileBase, resolveInsideDir, splitTaskFiles, splitTaskUrls, parseTaskCode } = require('./utils/validation');
const { extractNamingMeta, mergeNamingMeta, buildAnimeFileName, disambiguateFileName } = require('./utils/filename');
const { createProgressLimiter, createSpeedAverager } = require('./utils/progress');
const { isAbortError, throwIfAborted } = require('./utils/abort');
const { MAX_DOWNLOAD_ATTEMPTS, retryDownload } = require('./utils/retry');
const { downloadM3U8 } = require('./download/m3u8');
const { downloadMp4WithRedirects, getAxiosProxyConfig, formatSpeed } = require('./download/mp4');
const { compressVideo, formatCutRange } = require('./videoProcessor');

const formatChinaTime = (date) => {
    const chinaTime = new Date(date.getTime() + 8 * 60 * 60 * 1000);
    const pad = (value) => String(value).padStart(2, '0');
    return [
        chinaTime.getUTCFullYear(),
        pad(chinaTime.getUTCMonth() + 1),
        pad(chinaTime.getUTCDate())
    ].join('-') + ' ' + [
        pad(chinaTime.getUTCHours()),
        pad(chinaTime.getUTCMinutes()),
        pad(chinaTime.getUTCSeconds())
    ].join(':');
};

function createTaskService({ taskManager, modLoader, logStore, mediaResolver }) {
    const state = taskManager.state;
    const { resolveByMod, resolveMediaByBrowser, buildBasicHeaders, isMgnacgUrl } = mediaResolver;
    const { mods } = modLoader;
    const getQueueStatusLine = taskManager.queueStatus;
    const getVideoTaskLockStatusLine = taskManager.lockStatus;
    const shortenText = taskManager.shortenText;

    const getQueueFileName = (files, index, total) => {
        const names = Array.isArray(files) ? files : splitTaskFiles(files);
        if (!names.length) return null;
        if (names.length > 1) return names[index] || null;
        const file = names[0];
        if (!file || total <= 1) return file || null;
        return `${file}_${index + 1}`;
    };
const formatBytes = (bytes) => {
    const value = Number(bytes);
    if (!Number.isFinite(value) || value < 0) return '0 B';
    if (value >= 1024 ** 3) return `${(value / 1024 ** 3).toFixed(2)} GB`;
    if (value >= 1024 ** 2) return `${(value / 1024 ** 2).toFixed(2)} MB`;
    if (value >= 1024) return `${(value / 1024).toFixed(1)} KB`;
    return `${Math.round(value)} B`;
};

const getDownloadEntries = async () => {
    const files = await fs.readdir(OUT_DIR).catch(() => []);
    const entries = await Promise.all(files.map(async (file) => {
        if (file === 'log.txt') return null;
        const filePath = path.join(OUT_DIR, file);
        try {
            const stat = await fs.stat(filePath);
            if (!stat.isFile()) return null;
            return {
                name: file,
                href: `/dl/${encodeURIComponent(file)}`,
                bytes: stat.size,
                sizeText: formatBytes(stat.size),
                modifiedAt: stat.mtime.toISOString(),
                modifiedAtText: formatChinaTime(stat.mtime)
            };
        } catch (e) {
            return null;
        }
    }));

    return entries
        .filter(Boolean)
        .sort((a, b) => new Date(b.modifiedAt).getTime() - new Date(a.modifiedAt).getTime());
};

const buildUiState = () => {
    const activeTaskLock = taskManager.lock.getState();
    return {
        busy: state.isBusy || Boolean(activeTaskLock),
        code: state.currentCode || activeTaskLock?.code || null,
        task: state.currentTask || null,
        progress: state.progressStr || null,
        queue: state.queue || null,
        lock: getVideoTaskLockStatusLine(),
        queueStatus: getQueueStatusLine(),
        logs: logStore.recent(18),
        mods: ['none', ...mods.keys()],
        resolutions: getUiResolutionOptions(),
        namingModes: getUiNamingOptions(),
        defaults: {
            apiResolution: API_DEFAULT_RESOLUTION,
            frontendResolution: FRONTEND_DEFAULT_RESOLUTION,
            naming: DEFAULT_NAMING_MODE
        }
    };
};
const forceCleanFiles = async () => {
    const deletedFiles = [];
    const rootFiles = await fs.readdir(ROOT_DIR);
    for (const file of rootFiles) {
        const filePath = path.join(ROOT_DIR, file);
        const stat = await fs.stat(filePath);
        if (stat.isFile() || (stat.isDirectory() && file.startsWith('m3u8_tmp_'))) {
            await fs.remove(filePath);
            deletedFiles.push(file);
        }
    }
    const outFiles = await fs.readdir(OUT_DIR);
    for (const file of outFiles) {
        await fs.remove(path.join(OUT_DIR, file)); deletedFiles.push(`out/${file}`);
    }
    taskManager.store.publish('files', 'files.cleared', { deleted: deletedFiles });
    return deletedFiles;
};
    const resolveDefaultFileName = (urlFragment, file, code, isHttpUrl) => {
        if (!file) {
            if (isHttpUrl) {
                try {
                    const urlObj = new URL(urlFragment);
                    const pathName = urlObj.pathname.split('/').pop() || 'video';
                    return `${code}_${pathName.replace(/[^a-z0-9]/gi, '_')}.mp4`;
                } catch (e) {
                    return `${code}_video.mp4`;
                }
            }
            const safe = String(urlFragment).replace(/[^a-z0-9._-]/gi, '_').replace(/\.\.+/g, '_');
            return `${safe || code}.mp4`;
        }
        return `${sanitizeTaskFileBase(file)}.mp4`;
    };

    const resolveModOption = (value, fallback = null) => {
        if (value == null) return fallback;
        const trimmed = String(value).trim();
        if (!trimmed) return fallback;
        if (trimmed.toLowerCase() === 'none') return null;
        return sanitizeModName(trimmed);
    };

    const pickFirstDefinedOption = (...values) => {
        for (const value of values) {
            if (value == null) continue;
            if (typeof value === 'string' && value.trim() === '') continue;
            return value;
        }
        return undefined;
    };

    const normalizeTaskPayload = async (body, { allowMissingModCheck = false } = {}) => {
        const files = splitTaskFiles(body.file);
        const defaultMod = resolveModOption(body.mod, null);
        if (!allowMissingModCheck && defaultMod && !mods.has(defaultMod)) {
            throw new Error(`未找到插件: ${defaultMod}（已加载: ${[...mods.keys()].join(', ') || '无'}）`);
        }
        const defaultResolution = getCompressionProfile(body.resolution, API_DEFAULT_RESOLUTION).id;
        const fallbackNaming = await getDefaultNamingMode();
        const topNamingInput = pickFirstDefinedOption(body.naming, body.namingMode, body.saveByEpisode);
        const explicitTopNaming = topNamingInput !== undefined
            ? normalizeNamingMode(topNamingInput, fallbackNaming)
            : undefined;
        const defaultNaming = explicitTopNaming ?? fallbackNaming;
        const topMeta = extractNamingMeta(body);
        const values = Array.isArray(body.items) ? body.items : splitTaskUrls(body.url || body.input || '');
        if (!values.length || values.length > 500) throw new Error('必须提供 1 到 500 个任务输入');

        const isSingle = values.length === 1;
        const items = [];
        const hashItems = [];
        values.forEach((value, index) => {
            const raw = typeof value === 'string' ? { input: value } : value;
            if (!raw || typeof raw !== 'object') throw new Error('任务输入无效');
            const input = String(raw.input || raw.url || '').trim();
            if (!input || input.length > 8192) throw new Error('任务输入不能为空或过长');
            const mod = resolveModOption(raw.mod, defaultMod);
            if (!allowMissingModCheck && mod && !mods.has(mod)) {
                throw new Error(`未找到插件: ${mod}（已加载: ${[...mods.keys()].join(', ') || '无'}）`);
            }
            const itemNamingInput = pickFirstDefinedOption(raw.naming, raw.namingMode, raw.saveByEpisode);
            const explicitItemNaming = itemNamingInput !== undefined
                ? normalizeNamingMode(itemNamingInput, defaultNaming)
                : explicitTopNaming;
            const naming = explicitItemNaming ?? defaultNaming;
            const rawMeta = extractNamingMeta(raw);
            const namingMeta = {
                animeName: rawMeta.animeName ?? topMeta.animeName ?? null,
                episodeName: rawMeta.episodeName ?? (isSingle ? topMeta.episodeName : null) ?? null,
                episodeNumber: rawMeta.episodeNumber ?? (isSingle ? topMeta.episodeNumber : null) ?? null
            };
            const item = {
                input,
                mod,
                file: raw.file ? sanitizeTaskFileBase(raw.file) : getQueueFileName(files, index, values.length),
                resolution: getCompressionProfile(raw.resolution || defaultResolution, API_DEFAULT_RESOLUTION).id,
                naming
            };
            const hashItem = {
                input: item.input,
                mod: item.mod,
                file: item.file,
                resolution: item.resolution
            };
            if (explicitItemNaming !== undefined) hashItem.naming = explicitItemNaming;
            if (namingMeta.animeName) {
                item.animeName = namingMeta.animeName;
                hashItem.animeName = namingMeta.animeName;
            }
            if (namingMeta.episodeName) {
                item.episodeName = namingMeta.episodeName;
                hashItem.episodeName = namingMeta.episodeName;
            }
            if (namingMeta.episodeNumber != null) {
                item.episodeNumber = namingMeta.episodeNumber;
                hashItem.episodeNumber = namingMeta.episodeNumber;
            }
            items.push(item);
            hashItems.push(hashItem);
        });
        return { items, hashItems };
    };

    const normalizeTaskItems = async (body, options = {}) => (await normalizeTaskPayload(body, options)).items;

const processTask = async (urlFragment, file = null, code, res, modName = null, options = {}) => {
    const isHttpUrl = typeof urlFragment === 'string' && /^https?:\/\//i.test(urlFragment);
    const requestedMod = modName ? sanitizeModName(modName) : null;
    const useDefaultMgnacg = !requestedMod && (!isHttpUrl || isMgnacgUrl(urlFragment));
    const queueMode = Boolean(options.queueMode);
    const queueLabel = options.total > 1 ? ` [${options.index + 1}/${options.total}]` : '';
    const compressionProfile = options.compressionProfile || RESOLUTION_PRESETS[API_DEFAULT_RESOLUTION];
    const namingMode = normalizeNamingMode(options.naming, DEFAULT_NAMING_MODE);
    const providedMeta = extractNamingMeta(options.namingMeta || options);
    const useAnimeNaming = !file && namingMode === 'anime';
    const needPluginMeta = useAnimeNaming
        && (!providedMeta.animeName || !providedMeta.episodeName || providedMeta.episodeNumber == null);

    // 默认 mgnacg 编号路径 / mgnacg 完整 URL / 显式插件 / 直接打开页面
    let fullUrl;
    if (isHttpUrl) {
        fullUrl = urlFragment;
    } else if (!requestedMod) {
        fullUrl = `https://www.mgnacg.com/bangumi/${urlFragment}`;
    } else {
        fullUrl = null; // 用户指定插件时，url 可能不是 http
    }

    const itemIndex = options.index || 0;
    const defaultFileName = resolveDefaultFileName(urlFragment, file, code, isHttpUrl);
    const downloadFileName = useAnimeNaming ? `${code}_${itemIndex + 1}_raw.mp4` : defaultFileName;
    const downloadPath = resolveInsideDir(ROOT_DIR, downloadFileName);
    taskManager.beginItem(itemIndex, urlFragment, { mod: requestedMod, resolution: compressionProfile.id, naming: namingMode });
    state.res = res;
    if (res && options.attachResponseClose !== false) res.on('close', () => {
        if (state.res === res) {
            console.log(`[T ${code}] 客户端连接已断开，任务继续执行`);
            state.res = null; // 客户端断开后不再写入
        }
    });
    let logHistory = [];
    let m3u8ResumeDir = null;

    const updateStatus = (newLogMsg, dynamicStatus = "", metrics = null) => {
        if (newLogMsg) {
            logHistory.push(newLogMsg);
            console.log(`[T ${code}] ${newLogMsg}`);
        }
        if (dynamicStatus) {
            state.progressStr = dynamicStatus;
            console.log(`[进程] ${dynamicStatus}`);
        }
        taskManager.noteMessage(dynamicStatus || newLogMsg);
        if (metrics) {
            if (metrics.phase) taskManager.setPhase(metrics.phase, dynamicStatus);
            taskManager.reportProcessing(metrics);
        }
        if (state.res && !state.res.writableEnded && !state.res.destroyed) {
            const fullContent = logHistory.join('\n\n') + (dynamicStatus ? `\n\n ${dynamicStatus}` : '');
            state.res.write(JSON.stringify({ type: "msg", content: fullContent }) + '\n');
        }
    };

    try {
        taskManager.setPhase('resolve', '解析媒体');
        updateStatus(`🚀 任务开始 (${code})${queueLabel}: ${urlFragment}`);
        if (requestedMod) {
            updateStatus(`🔌 任务指定插件: ${requestedMod}`);
        }

        let downloadSources = [];
        let pageTitle = null;
        let cutRanges = [];
        let resolvedNamingMeta = { animeName: null, episodeName: null, episodeNumber: null };

        const setPluginSources = (resolved, fallbackReferer) => {
            downloadSources = resolved.sources.map((source) => {
                const refererUrl = source.refererUrl || fallbackReferer || null;
                return {
                    ...source,
                    refererUrl,
                    downloadHeaders: buildBasicHeaders(refererUrl)
                };
            });
        };

        // 1) 用户显式指定插件：只走插件，失败不回退浏览器
        if (requestedMod) {
            state.currentTask = `插件:${requestedMod}`;
            try {
                throwIfAborted(state.abortController?.signal);
                const resolved = await resolveByMod(requestedMod, urlFragment, updateStatus, { resolveMeta: needPluginMeta });
                setPluginSources(resolved, fullUrl);
            } catch (e) {
                if (isAbortError(e) || state.abortController?.signal?.aborted) throw e;
                updateStatus(`❌ 插件 ${requestedMod} 解析失败: ${e.message || e}`);
                throw e;
            }
        } else if (useDefaultMgnacg) {
            // 2) 默认 mgnacg 任务：编号或 mgnacg.com URL 都优先插件，失败再浏览器
            state.currentTask = '插件:mgnacg';
            if (mods.has('mgnacg')) {
                try {
                    throwIfAborted(state.abortController?.signal);
                    updateStatus('🔌 mgnacg 任务优先使用插件快速解析');
                    const resolved = await resolveByMod('mgnacg', urlFragment, updateStatus, { resolveMeta: needPluginMeta });
                    setPluginSources(resolved, fullUrl);
                } catch (e) {
                    if (isAbortError(e) || state.abortController?.signal?.aborted) throw e;
                    updateStatus(`⚠️ 插件 mgnacg 解析失败，回退浏览器抓取: ${e.message || e}`);
                    downloadSources = [];
                }
            } else {
                updateStatus('⚠️ 未加载 mgnacg 插件，直接使用浏览器抓取');
            }

            if (downloadSources.length === 0) {
                const browserResolved = await resolveMediaByBrowser(fullUrl, updateStatus);
                downloadSources = [{
                    mediaUrl: browserResolved.mediaUrl,
                    downloadHeaders: browserResolved.downloadHeaders,
                    refererUrl: browserResolved.refererUrl || fullUrl,
                    pageTitle: browserResolved.pageTitle || null,
                    cutRanges: []
                }];
            }
        } else {
            // 3) 其他 http 页面链接：浏览器抓取
            const browserResolved = await resolveMediaByBrowser(fullUrl, updateStatus);
            downloadSources = [{
                mediaUrl: browserResolved.mediaUrl,
                downloadHeaders: browserResolved.downloadHeaders,
                refererUrl: browserResolved.refererUrl || fullUrl,
                pageTitle: browserResolved.pageTitle || null,
                cutRanges: []
            }];
        }

        if (downloadSources.length === 0 || !downloadSources[0].mediaUrl) {
            throw new Error("无法通过任何方式找到有效的视频链接。");
        }
        if (options.reportCompressionProfile || compressionProfile.id !== API_DEFAULT_RESOLUTION) {
            updateStatus(`🎚 输出规格: ${compressionProfile.label}`);
        }
        state.abortController ||= new AbortController();
        throwIfAborted(state.abortController.signal);

        const sourceCount = downloadSources.length;
        if (downloadSources[0].pageTitle) taskManager.setTitle(downloadSources[0].pageTitle);
        let downloadError = null;
        let downloadCompleted = false;
        for (let sourceIndex = 0; sourceIndex < sourceCount; sourceIndex += 1) {
            throwIfAborted(state.abortController.signal);
            const source = downloadSources[sourceIndex];
            const mediaUrl = String(source.mediaUrl || '').trim();
            const refererUrl = source.refererUrl || fullUrl;
            const headers = source.downloadHeaders || buildBasicHeaders(refererUrl);
            const sourceNumber = sourceIndex + 1;
            const sourceLabel = `线路 ${sourceNumber}/${sourceCount}`;

            if (sourceCount > 1) {
                updateStatus(`🔀 尝试${sourceLabel}: ${shortenText(mediaUrl, 100)}`);
            }

            try {
                // 插件可返回本地改写后的 m3u8（绝对路径，如 /tmp/danzhu_xxx.m3u8）；其余仍要求 http(s)
                const isLocalM3u8 = Boolean(
                    mediaUrl
                    && !/^https?:\/\//i.test(mediaUrl)
                    && path.isAbsolute(mediaUrl)
                    && mediaUrl.toLowerCase().includes('.m3u8')
                );
                if (!/^https?:\/\//i.test(mediaUrl) && !isLocalM3u8) {
                    throw new Error(`解析结果不是 http(s) 链接或本地 m3u8: ${mediaUrl.slice(0, 120)}`);
                }
                if (isLocalM3u8) {
                    if (!await fs.pathExists(mediaUrl)) {
                        throw new Error(`本地 m3u8 不存在: ${mediaUrl}`);
                    }
                    updateStatus(`📄 使用本地 m3u8: ${mediaUrl}`);
                }

                const isM3U8 = mediaUrl.toLowerCase().includes('.m3u8');
                state.currentTask = isM3U8 ? 'M3U8下载' : 'MP4下载';
                taskManager.setPhase('download', state.currentTask);
                taskManager.reportDownload({ sourceIndex: sourceNumber, sourceCount, attempt: 1 });
                if (isM3U8) {
                    updateStatus(`📦 M3U8 模式...`);
                    m3u8ResumeDir = await downloadM3U8(
                        mediaUrl,
                        downloadPath,
                        (p, s, seg, speed, retryMessage, metrics) => {
                            const speedText = speed ? ` ${speed}` : '';
                            if (metrics) taskManager.reportDownload(metrics);
                            updateStatus(retryMessage || null, `📥 下载: ${p}% (${s}) [分片:${seg}]${speedText}`);
                        },
                        state,
                        refererUrl || fullUrl,
                        headers,
                        `${requestedMod || (useDefaultMgnacg ? 'mgnacg' : 'browser')}\n${String(urlFragment)}`
                    );
                } else {
                    await retryDownload(async () => {
                        let response;
                        try {
                            const result = await downloadMp4WithRedirects(
                                mediaUrl,
                                headers,
                                state.abortController.signal,
                                getAxiosProxyConfig()
                            );
                            response = result.response;
                            if (result.hops.length) {
                                updateStatus(`🔀 跟随重定向 ${result.hops.length} 次: ${result.finalUrl.substring(0, 80)}...`);
                            }

                            const total = parseInt(response.headers['content-length'] || '0', 10);
                            const totalMB = (total / 1024 / 1024).toFixed(2);
                            let curr = 0;
                            const downloadSpeed = createSpeedAverager();
                            downloadSpeed.sample(0);
                            const shouldReportDownloadProgress = createProgressLimiter();

                            const renderDownloadStatus = (now = Date.now()) => {
                                const p = total ? Math.floor((curr / total) * 100) : 0;
                                const speed = downloadSpeed.getSpeed(now);
                                const speedText = speed > 0 ? ` ${formatSpeed(speed)}` : '';
                                const currMB = (curr / 1024 / 1024).toFixed(2);
                                taskManager.reportDownload({ downloadedBytes: curr, totalBytes: total || null,
                                    bytesPerSecond: speed, percent: total ? Math.min(100, curr / total * 100) : null,
                                    percentBasis: 'bytes' });
                                updateStatus(null, `📥 下载: ${p}% (${currMB}/${totalMB}MB)${speedText}`);
                            };

                            response.data.on('data', (chunk) => {
                                curr += chunk.length;
                                downloadSpeed.sample(curr, Date.now());
                                const p = total ? Math.floor((curr / total) * 100) : 0;
                                if (!shouldReportDownloadProgress({ percent: p })) return;
                                renderDownloadStatus();
                            });

                            // 下载卡住（无 data 事件）时也周期性刷新，速度会随时间衰减到 0，而不是停在旧值
                            const speedTimer = setInterval(() => renderDownloadStatus(), 1000);
                            try {
                                await pipeline(response.data, fs.createWriteStream(downloadPath));
                                if (curr === 0) throw new Error('MP4 下载结果为空');
                                renderDownloadStatus();
                            } finally {
                                clearInterval(speedTimer);
                            }
                        } catch (error) {
                            response?.data?.destroy();
                            await fs.remove(downloadPath).catch(() => {});
                            throw error;
                        }
                    }, {
                        signal: state.abortController.signal,
                        maxAttempts: MAX_DOWNLOAD_ATTEMPTS,
                        onRetry: (error, failedAttempt) => {
                            taskManager.reportDownload({ attempt: failedAttempt + 1 });
                            console.warn(`[Retry] ${sourceLabel} MP4 下载第 ${failedAttempt}/${MAX_DOWNLOAD_ATTEMPTS} 次失败: ${error.message || error}`);
                            updateStatus(
                                `⚠️ ${sourceCount > 1 ? `${sourceLabel} ` : ''}MP4 下载第 ${failedAttempt} 次失败，准备第 ${failedAttempt + 1} 次重试: ${error.message || error}`,
                                `🔁 下载重试中（${failedAttempt + 1}/${MAX_DOWNLOAD_ATTEMPTS}）`
                            );
                        }
                    });
                }

                pageTitle = source.pageTitle || null;
                cutRanges = source.cutRanges || [];
                resolvedNamingMeta = extractNamingMeta(source);
                downloadCompleted = true;
                if (sourceCount > 1) updateStatus(`✅ ${sourceLabel}下载成功`);
                break;
            } catch (error) {
                if (isAbortError(error) || state.abortController.signal.aborted) throw error;
                downloadError = error;
                taskManager.store.publish('tasks', 'task.sourceFailed', { sourceIndex: sourceNumber,
                    sourceCount, error: error.message || String(error) }, state.taskId);
                await fs.remove(downloadPath).catch(() => {});
                if (sourceIndex < sourceCount - 1) {
                    updateStatus(`⚠️ ${sourceLabel}下载失败，切换到线路 ${sourceNumber + 1}/${sourceCount}: ${error.message || error}`);
                }
            }
        }

        if (!downloadCompleted) {
            if (sourceCount === 1) throw downloadError;
            throw new Error(`全部 ${sourceCount} 条下载线路均失败，最后错误: ${downloadError?.message || downloadError}`);
        }

        let fileName = defaultFileName;
        const effectivePageTitle = pageTitle && pageTitle !== '未知标题' ? pageTitle : null;
        if (useAnimeNaming) {
            const finalMeta = mergeNamingMeta(providedMeta, resolvedNamingMeta);
            fileName = buildAnimeFileName({
                animeName: finalMeta.animeName,
                episodeName: finalMeta.episodeName,
                episodeNumber: finalMeta.episodeNumber,
                pageTitle: effectivePageTitle,
                fallbackBase: defaultFileName.replace(/\.mp4$/i, '')
            });
            if (options.batchUsedFileNames) {
                const uniqueName = disambiguateFileName(fileName, options.batchUsedFileNames);
                if (uniqueName !== fileName) {
                    updateStatus(`🏷 检测到同批次重名，自动去重: ${fileName} -> ${uniqueName}`);
                    fileName = uniqueName;
                }
            }
            updateStatus(`🏷 成品命名: ${fileName}`);
        }
        const outPath = resolveInsideDir(OUT_DIR, fileName);

        state.currentTask = 'FFmpeg压缩';
        taskManager.setPhase(compressionProfile.passthrough && !cutRanges.length ? 'output' : 'compress', state.currentTask);
        if (cutRanges.length) {
            updateStatus(`✂️ 压缩时删除片段: ${cutRanges.map(formatCutRange).join(', ')}`);
        }
        updateStatus(null, `📦 压缩中...`);
        // Unlink the legacy name before writing so retained artifact hard links remain immutable.
        await fs.remove(outPath);
        await compressVideo(downloadPath, outPath, cutRanges, compressionProfile, state, updateStatus);
        throwIfAborted(state.abortController?.signal);
        if (m3u8ResumeDir) {
            await fs.remove(m3u8ResumeDir).catch(() => {});
            m3u8ResumeDir = null;
        }

        if (pageTitle) {
            updateStatus(`✅ 任务完成: ${pageTitle}\n\n`);
        } else {
            updateStatus("✅ 任务完成\n\n");
        }
        const stat = await fs.stat(outPath);
        if (!stat.size) throw new Error('输出文件为空');
        const fileId = crypto.randomUUID();
        const artifactDirectory = path.join(OUT_DIR, 'artifacts', state.taskId, fileId);
        const artifactPath = resolveInsideDir(artifactDirectory, fileName);
        await fs.ensureDir(artifactDirectory);
        await fs.move(outPath, artifactPath);
        await fs.link(artifactPath, outPath);
        if (options.batchUsedFileNames) {
            options.batchUsedFileNames.add(fileName.toLowerCase());
        }
        throwIfAborted(state.abortController?.signal);
        taskManager.reportProcessing({ outputBytes: stat.size, percent: 100 });
        await taskManager.addOutput({ fileId, name: fileName,
            href: `/dl/artifacts/${state.taskId}/${fileId}/${encodeURIComponent(fileName)}`,
            bytes: stat.size, modifiedAt: stat.mtime.toISOString(), title: pageTitle, index: itemIndex + 1 });
        taskManager.finishItem(itemIndex, 'completed');
        taskManager.setPhase('ready', '服务端成品已就绪');
        if (res && !res.writableEnded && !res.destroyed) {
            const payload = {
                type: "url",
                name: fileName,
                url: `https://${res.req.headers.host}/dl/${encodeURIComponent(fileName)}`
            };
            if (pageTitle) payload.title = pageTitle;
            res.write(JSON.stringify(payload) + '\n');
        }
    } catch (error) {
        const taskWasStopped = Boolean(state.abortController?.signal.aborted) || isAbortError(error);
        if (taskWasStopped) {
            taskManager.finishItem(itemIndex, 'cancelled');
            console.log(`[T ${code}] 任务已停止`);
            return false;
        }
        taskManager.finishItem(itemIndex, 'failed', error.message || String(error));
        if (res && !res.writableEnded && !res.destroyed) {
            res.write(JSON.stringify({ type: "error", error: error.toString() }) + '\n');
        }
        console.error('[Task Error]', error?.stack || error?.message || error);
        return false;
    } finally {
        await taskManager.releaseResources({ preserveAbort: true, abort: false });
    }
    return true;
};

const processTaskQueue = async (urls, file = null, code, res, modName = null, options = {}) => {
    const total = urls.length;
    state.queue = { items: urls.map((item) => typeof item === 'object' ? item.input : item), currentIndex: 0 };
    state.res = res;
    res?.on('close', () => {
        if (state.res === res) {
            console.log(`[T ${code}] 客户端连接已断开，队列继续执行`);
            state.res = null;
        }
    });

    const writeQueueMessage = (content) => {
        console.log(`[T ${code}] ${content}`);
        if (state.res && !state.res.writableEnded && !state.res.destroyed) {
            state.res.write(JSON.stringify({ type: "msg", content }) + '\n');
        }
    };

    writeQueueMessage(`📋 队列已创建: ${total} 个任务\n${urls.map((url, i) => `${i + 1}. ${typeof url === 'object' ? url.input : url}`).join('\n')}`);

    try {
        const batchUsedFileNames = new Set();
        for (let i = 0; i < total; i++) {
            if (!state.isBusy || state.currentCode !== code) break;

            state.queue.currentIndex = i;
            state.currentTask = `队列 ${i + 1}/${total}`;
            const item = typeof urls[i] === 'object' ? urls[i] : { input: urls[i] };
            state.progressStr = `等待执行: ${shortenText(item.input)}`;
            writeQueueMessage(`📋 队列进度 ${i + 1}/${total}，开始执行: ${item.input}`);

            await processTask(
                item.input,
                item.file || getQueueFileName(file, i, total),
                code,
                res,
                item.mod !== undefined ? item.mod : modName,
                {
                    ...options,
                    compressionProfile: item.resolution ? getCompressionProfile(item.resolution) : options.compressionProfile,
                    naming: item.naming ?? options.naming,
                    namingMeta: mergeNamingMeta(extractNamingMeta(item), { animeName: extractNamingMeta(options.namingMeta || options).animeName }),
                    batchUsedFileNames,
                    queueMode: true,
                    index: i,
                    total,
                    attachResponseClose: false
                }
            );
        }

        if (state.isBusy && state.currentCode === code) {
            writeQueueMessage(`✅ 队列完成: ${total} 个任务已处理`);
        }
    } finally { state.queue = null; }
};

    async function submitTask(body) {
        const code = body.code == null ? Date.now() % 1000000000 : parseTaskCode(body.code);
        const { items, hashItems } = await normalizeTaskPayload(body);
        const requestKey = body.requestKey == null ? null : String(body.requestKey);
        if (requestKey && requestKey.length > 128) throw new Error('requestKey 过长');
        const requestHash = crypto.createHash('sha256').update(JSON.stringify({ code: body.code == null ? null : code, items: hashItems })).digest('hex');
        const existing = requestKey && taskManager.store.findRequest(requestKey);
        if (existing) {
            if (existing.requestHash !== requestHash) {
                const error = new Error('相同 requestKey 对应不同任务参数'); error.reason = 'IDEMPOTENCY_CONFLICT'; throw error;
            }
            return { accepted: true, taskId: existing.taskId, task: taskManager.store.view(existing) };
        }
        const token = taskManager.lock.tryAcquire(code);
        if (!token) { const error = new Error('服务端正在执行任务或清理文件'); error.reason = 'SERVER_BUSY'; throw error; }
        const record = taskManager.prepare(token, { items, requestKey, requestHash });
        const saved = taskManager.store.flush();
        taskManager.launch(token, async () => {
            await saved;
            throwIfAborted(token.abortController.signal);
            if (items.length > 1) await processTaskQueue(items, null, code, null, null, {});
            else await processTask(items[0].input, items[0].file, code, null, items[0].mod, {
                compressionProfile: getCompressionProfile(items[0].resolution),
                reportCompressionProfile: true,
                naming: items[0].naming,
                namingMeta: extractNamingMeta(items[0])
            });
        }).catch((error) => console.error('[WS task]', error?.stack || error));
        await saved;
        return { accepted: true, taskId: record.taskId, task: taskManager.store.view(record) };
    }
    return { processTask, processTaskQueue, submitTask, normalizeTaskItems, forceCleanFiles, getDownloadEntries, buildUiState };
}

module.exports = { createTaskService, formatChinaTime };
