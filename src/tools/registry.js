const fs = require('fs');
const path = require('path');

class ToolRegistry {
  constructor() {
    this.tools = new Map();
    this._registerDefaults();
  }

  _registerDefaults() {
    // Register built-in tools
    this.registerTool('read_file', this._readFile.bind(this));
    this.registerTool('write_file', this._writeFile.bind(this));
    this.registerTool('list_dir', this._listDir.bind(this));
    this.registerTool('exec_command', this._execCommand.bind(this));
    this.registerTool('search_code', this._searchCode.bind(this));
  }

  registerTool(name, fn) {
    this.tools.set(name, fn);
  }

  unregisterTool(name) {
    this.tools.delete(name);
  }

  listTools() {
    return Array.from(this.tools.keys());
  }

  async execute(name, params) {
    const fn = this.tools.get(name);
    if (!fn) {
      return { ok: false, error: `Tool not found: ${name}` };
    }
    try {
      return await fn(params);
    } catch (err) {
      return { ok: false, error: err.message };
    }
  }

  _readFile(params) {
    const filePath = params.path || params.filePath;
    if (!filePath) return { ok: false, error: 'path is required' };
    try {
      const content = fs.readFileSync(filePath, 'utf-8');
      return { ok: true, content, path: filePath };
    } catch (e) {
      return { ok: false, error: e.message };
    }
  }

  _writeFile(params) {
    const { path, content } = params;
    if (!path || content === undefined) return { ok: false, error: 'path and content required' };
    try {
      const dir = path.substring(0, path.lastIndexOf('/'));
      if (dir && !fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path, typeof content === 'string' ? content : JSON.stringify(content, null, 2), 'utf-8');
      return { ok: true, path };
    } catch (e) {
      return { ok: false, error: e.message };
    }
  }

  _listDir(params) {
    const dirPath = params.path || '.';
    try {
      const items = fs.readdirSync(dirPath);
      return { ok: true, items, path: dirPath };
    } catch (e) {
      return { ok: false, error: e.message };
    }
  }

  _execCommand(params) {
    const { command, args, cwd } = params;
    if (!command) return { ok: false, error: 'command is required' };
    try {
      const { execSync } = require('child_process');
      const fullCmd = command + (args ? ' ' + args.join(' ') : '');
      const result = execSync(fullCmd, {
        cwd: cwd || process.cwd(),
        encoding: 'utf-8',
        timeout: 30000,
        stdio: ['pipe', 'pipe', 'pipe']
      });
      return { ok: true, output: result, command: fullCmd };
    } catch (e) {
      return { ok: false, error: e.message, stderr: e.stderr };
    }
  }

  _searchCode(params) {
    const { dir, pattern, include, exclude } = params;
    if (!dir || !pattern) return { ok: false, error: 'dir and pattern required' };
    try {
      const { execSync } = require('child_process');
      let cmd = `grep -rn --include="${include || '*.js'}" --exclude="${exclude || ''}" "${pattern}" "${dir}" 2>/dev/null || true`;
      const result = execSync(cmd, { encoding: 'utf-8' });
      const matches = result.trim().split('\n').filter(Boolean).slice(0, 50);
      return { ok: true, matches, pattern, dir };
    } catch (e) {
      return { ok: false, error: e.message };
    }
  }
}

module.exports = { ToolRegistry };