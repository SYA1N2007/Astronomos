'use strict';

/**
 * 模型提供商配置。
 *
 * 落盘位置（用户级，不进项目仓库）：
 *   ~/.astronomos/providers.json    配置本体
 *   ~/.astronomos/credentials.json  明文密钥（不写进配置本体）
 *
 * 密钥三种写法：
 *   env:VARNAME       从环境变量读（推荐）
 *   credential        明文存在 credentials.json，配置里只留这个标记
 *   （空）            不需要密钥，比如本地 Ollama
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const { fromCatalog, PROTOCOLS } = require('./catalog');

const CONFIG_NAME = 'providers.json';
const CREDENTIAL_NAME = 'credentials.json';
const ID_RE = /^[a-z][a-z0-9._-]*$/i;

function defaultDir() {
  return path.join(os.homedir(), '.astronomos');
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf-8'));
  } catch {
    return null;
  }
}

function writeJson(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 });
  try { fs.chmodSync(file, 0o600); } catch { /* Windows 上忽略 */ }
}

class ProviderStore {
  constructor({ dir = defaultDir() } = {}) {
    this.dir = dir;
    this.configFile = path.join(dir, CONFIG_NAME);
    this.credentialFile = path.join(dir, CREDENTIAL_NAME);
    this.data = this._load();
  }

  _load() {
    const cached = readJson(this.configFile);
    if (cached && Array.isArray(cached.providers)) {
      return {
        version: 1,
        active: cached.active || cached.providers[0]?.id || '',
        providers: cached.providers,
      };
    }
    // 兼容旧版：把当前环境变量转成一个 provider，首次保存时才落盘
    return {
      version: 1,
      active: 'default',
      providers: [{
        id: 'default',
        name: 'LLM_URL (legacy)',
        protocol: 'openai-chat',
        url: process.env.LLM_URL || 'http://localhost:11434/v1/chat/completions',
        keyEnv: process.env.LLM_API_KEY ? 'LLM_API_KEY' : '',
        key: '',
        headers: {},
        models: process.env.LLM_MODEL ? [process.env.LLM_MODEL] : [],
        enabled: true,
      }],
    };
  }

  save() {
    writeJson(this.configFile, this.data);
  }

  // ------------------------------------------------------------ 查询

  list() {
    return this.data.providers.map((p) => ({
      id: p.id,
      name: p.name,
      protocol: p.protocol,
      url: p.url,
      modelCount: (p.models || []).length,
      enabled: p.enabled !== false,
      active: p.id === this.data.active,
    }));
  }

  get(id) {
    return this.data.providers.find((p) => p.id === (id || this.data.active)) || null;
  }

  getActive() {
    return this.get(this.data.active);
  }

  getActiveId() {
    return this.data.active;
  }

  setActive(id) {
    if (!this.get(id)) throw new Error(`没有这个提供商：${id}`);
    this.data.active = id;
    this.save();
    return this.get(id);
  }

  // ------------------------------------------------------------ 增删改

  /** spec: { id, name, protocol, url, keyEnv, key, headers, models } */
  add(spec, { catalog = null } = {}) {
    const source = catalog ? fromCatalog(catalog) : {};
    const merged = { ...source, ...spec };
    const id = String(merged.id || '').trim();

    if (!ID_RE.test(id)) throw new Error('Provider ID 需以小写字母开头，只能用字母数字 . _ -');
    if (this.get(id)) throw new Error(`提供商已存在：${id}`);
    if (!merged.url) throw new Error('缺少 API 地址');

    const protocol = merged.protocol || 'openai-chat';
    if (!PROTOCOLS.includes(protocol)) throw new Error(`未知协议：${protocol}`);

    const provider = {
      id,
      name: merged.name || id,
      protocol,
      url: merged.url,
      keyEnv: merged.keyEnv || '',
      key: '',
      headers: merged.headers && typeof merged.headers === 'object' ? merged.headers : {},
      models: Array.isArray(merged.models) ? merged.models.slice() : [],
      enabled: merged.enabled !== false,
    };

    this._storeKey(provider, merged.key || '');
    this.data.providers.push(provider);
    if (!this.data.active) this.data.active = id;
    this.save();
    return provider;
  }

  update(id, patch) {
    const p = this.get(id);
    if (!p) throw new Error(`没有这个提供商：${id}`);

    if (patch.name !== undefined) p.name = patch.name;
    if (patch.url !== undefined) {
      if (!patch.url) throw new Error('API 地址不能为空');
      p.url = patch.url;
    }
    if (patch.protocol !== undefined) {
      if (!PROTOCOLS.includes(patch.protocol)) throw new Error(`未知协议：${patch.protocol}`);
      p.protocol = patch.protocol;
    }
    if (patch.headers !== undefined) p.headers = patch.headers || {};
    if (patch.models !== undefined) {
      p.models = Array.isArray(patch.models) ? patch.models.slice() : [];
    }
    if (patch.enabled !== undefined) p.enabled = !!patch.enabled;
    if (patch.keyEnv !== undefined) p.keyEnv = patch.keyEnv || '';
    if (patch.key !== undefined) {
      p.key = '';
      this._storeKey(p, patch.key);
    }

    this.save();
    return p;
  }

  remove(id) {
    const idx = this.data.providers.findIndex((p) => p.id === id);
    if (idx < 0) throw new Error(`没有这个提供商：${id}`);
    this.data.providers.splice(idx, 1);

    const creds = readJson(this.credentialFile) || {};
    delete creds[id];
    this._writeCredentials(creds);

    if (this.data.active === id) {
      this.data.active = this.data.providers[0]?.id || '';
    }
    this.save();
    return true;
  }

  // ------------------------------------------------------------ 密钥 / 连接

  _storeKey(provider, key) {
    const creds = readJson(this.credentialFile) || {};
    if (!key) {
      // 显式清空：连旧明文一起删，避免密钥幽灵
      if (creds[provider.id]) {
        delete creds[provider.id];
        this._writeCredentials(creds);
      }
      return;
    }
    if (key.startsWith('env:')) {
      provider.keyEnv = key.slice(4);
      // 切到 env: 后旧的明文必须清掉，否则仍会被 resolveApiKey 读到
      if (creds[provider.id]) {
        delete creds[provider.id];
        this._writeCredentials(creds);
      }
      return;
    }
    // 明文密钥只进凭据文件
    provider.keyEnv = '';
    creds[provider.id] = key;
    this._writeCredentials(creds);
  }

  _writeCredentials(creds) {
    if (Object.keys(creds).length) writeJson(this.credentialFile, creds);
    else { try { fs.unlinkSync(this.credentialFile); } catch { /* 不存在 */ } }
  }

  resolveApiKey(provider = this.getActive()) {
    if (!provider) return '';
    if (provider.keyEnv) {
      const v = process.env[provider.keyEnv];
      if (v) return v;
    }
    const creds = readJson(this.credentialFile) || {};
    return creds[provider.id] || '';
  }

  /** 从模型目录里解析；目录外 ID 原样放行（截图里的行为） */
  resolveModel(provider = this.getActive(), requested = null) {
    if (!requested) return (provider?.models || [])[0] || process.env.LLM_MODEL || '';
    return String(requested);
  }

  /**
   * 给 llm.js 用的连接参数。
   * @returns {{url:string, apiKey:string, protocol:string, headers:object, model:string}}
   */
  connection({ providerId = null, model = null } = {}) {
    const p = providerId ? this.get(providerId) : this.getActive();
    if (!p) throw new Error('没有可用的模型提供商，先 /provider add 添加一个');
    if (p.enabled === false) throw new Error(`提供商 ${p.id} 已停用`);

    const headers = { ...(p.headers || {}) };
    return {
      providerId: p.id,
      providerName: p.name,
      protocol: p.protocol,
      url: p.url,
      apiKey: this.resolveApiKey(p),
      headers,
      model: this.resolveModel(p, model),
      models: p.models || [],
    };
  }
}

module.exports = { ProviderStore, defaultDir };
