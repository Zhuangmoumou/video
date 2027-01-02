const { validateHeaderValue } = require('node:http');
const { defineSiteBrowser } = require('./siteBrowser');

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const fieldTypes = new Set(['cookie', 'token', 'text']);
const cookieFormats = new Set(['header', 'cookie-editor']);

function defineCredentials(name, declaration) {
    const declaredFields = declaration?.fields ?? (declaration?.browser ? [] : null);
    if (!/^[a-zA-Z0-9_-]+$/.test(name) || !isObject(declaration) ||
        typeof declaration.label !== 'string' || !declaration.label.trim() ||
        !Array.isArray(declaredFields) || (!declaredFields.length && !declaration.browser)) {
        throw new Error('凭据声明需要站点名称和字段列表');
    }
    const keys = new Set();
    const fields = declaredFields.map((field) => {
        if (!isObject(field) || typeof field.key !== 'string' || !/^[a-zA-Z][a-zA-Z0-9_]*$/.test(field.key) ||
            field.key in Object.prototype || field.key === 'prototype' || keys.has(field.key) ||
            !fieldTypes.has(field.type) || typeof field.label !== 'string' || !field.label.trim() ||
            (field.help !== undefined && typeof field.help !== 'string')) {
            throw new Error('凭据字段声明无效或字段名重复');
        }
        keys.add(field.key);
        const { key, type, label, help } = field;
        const descriptor = { key, type, label, help };
        if (type === 'cookie') {
            const formats = field.formats ?? ['header'];
            if (!Array.isArray(formats) || !formats.length || !formats.every(format => cookieFormats.has(format))) {
                throw new Error('Cookie 字段格式无效');
            }
            descriptor.formats = [...formats];
        }
        return descriptor;
    });
    const provider = { name, label: declaration.label, fields };
    if (declaration.browser !== undefined) provider.browser = defineSiteBrowser(declaration.browser);
    return provider;
}

function describeCredentials(provider, config) {
    return { name: provider.name, label: provider.label, fields: provider.fields.map(field => {
        const value = config[field.key];
        const configured = Array.isArray(value) ? value.length > 0 : String(value ?? '').trim().length > 0;
        return { ...field, configured };
    }) };
}

function invalid(message) {
    return Object.assign(new Error(message), { status: 400 });
}

function cookieValue(field, value) {
    const message = field.label + ' 的 Cookie 格式无效';
    if (Array.isArray(value) || (typeof value === 'string' && value.trimStart().startsWith('['))) {
        if (!field.formats.includes('cookie-editor')) throw invalid(message);
        let rows = value;
        if (typeof rows === 'string') {
            try { rows = JSON.parse(rows); } catch { throw invalid(message); }
        }
        if (!Array.isArray(rows) || !rows.length) throw invalid(message);
        for (const row of rows) {
            if (!isObject(row) || typeof row.name !== 'string' || !row.name || /[\s=;,]/.test(row.name) ||
                typeof row.value !== 'string' || /[;\r\n]/.test(row.value)) throw invalid(message);
            try { validateHeaderValue('Cookie', row.name + '=' + row.value); } catch { throw invalid(message); }
        }
        return rows;
    }
    if (!field.formats.includes('header') || typeof value !== 'string') throw invalid(message);
    const header = value.trim().replace(/^Cookie:\s*/i, '');
    if (!header.split(';').every(pair => /^\s*[^\s=;:,]+=.*/.test(pair))) throw invalid(message);
    return header;
}

function credentialPatch(provider, body) {
    if (!isObject(body) || !Object.keys(body).length) throw invalid('请提交需要修改的凭据字段');
    const patch = {};
    for (const [key, value] of Object.entries(body)) {
        const field = provider.fields.find(item => item.key === key);
        if (!field) throw invalid('包含未声明的凭据字段');
        if (value === null) {
            patch[key] = '';
            continue;
        }
        if (field.type !== 'cookie' && typeof value !== 'string') throw invalid(field.label + ' 必须是文本');
        const normalized = field.type === 'cookie' ? cookieValue(field, value) : value;
        if (!Array.isArray(normalized)) {
            if (typeof normalized !== 'string' || !normalized.trim()) throw invalid(field.label + ' 不能为空');
            try { validateHeaderValue(key, normalized); } catch { throw invalid(field.label + ' 必须是有效的单行文本'); }
        }
        patch[key] = typeof normalized === 'string' ? normalized.trim() : normalized;
    }
    return patch;
}

module.exports = { defineCredentials, describeCredentials, credentialPatch };
