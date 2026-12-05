'use strict';

/**
 * 极简 markdown 渲染器，专为聊天流式输出设计。
 *
 * 目标不是「符合 CommonMark」，而是「模型吐出来的东西看起来不糊」：
 * 代码块、行内代码、标题、列表、引用、粗斜体、链接、分隔线、简单表格。
 *
 * 安全前提：所有原文先做 HTML 转义，任何标签都是我们自己拼出来的，
 * 用户/模型的内容永远只能作为文本节点或属性值出现。
 */
const MD = (() => {
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));

  // ------------------------------------------------------------ 代码高亮

  const KEYWORDS = {
    js: 'await async break case catch class const continue debugger default delete do else export extends finally for from function get if import in instanceof let new of return set static super switch this throw try typeof var void while with yield true false null undefined NaN',
    py: 'and as assert async await break class continue def del elif else except finally for from global if import in is lambda nonlocal not or pass raise return try while with yield True False None self',
    sh: 'if then else elif fi for while do done case esac function return in export local readonly echo cd set unset source alias',
    go: 'break case chan const continue default defer else fallthrough for func go goto if import interface map package range return select struct switch type var nil true false',
    rust: 'as async await break const continue crate dyn else enum extern false fn for if impl in let loop match mod move mut pub ref return self Self static struct super trait true type unsafe use where while',
    java: 'abstract assert boolean break byte case catch char class const continue default do double else enum extends final finally float for goto if implements import instanceof int interface long native new package private protected public return short static strictfp super switch synchronized this throw throws transient try void volatile while true false null',
    c: 'auto break case char const continue default do double else enum extern float for goto if inline int long register restrict return short signed sizeof static struct switch typedef union unsigned void volatile while true false NULL',
    sql: 'select from where insert into values update set delete create table drop alter add index join left right inner outer on group by order having limit offset as and or not null is distinct union all case when then else end',
    json: 'true false null',
    css: '',
  };

  const ALIAS = {
    javascript: 'js', jsx: 'js', ts: 'js', typescript: 'js', tsx: 'js', mjs: 'js', cjs: 'js', node: 'js',
    python: 'py', py3: 'py',
    bash: 'sh', shell: 'sh', zsh: 'sh', console: 'sh', powershell: 'sh', ps1: 'sh', bat: 'sh', cmd: 'sh',
    golang: 'go',
    rs: 'rust',
    'c++': 'c', cpp: 'c', hpp: 'c', cc: 'c', h: 'c', objc: 'c',
    json5: 'json', jsonc: 'json',
    scss: 'css', less: 'css',
  };

  const HASH_COMMENT = new Set(['py', 'sh']);

  /** 把一段代码转成带 span 的 HTML。识别不了的语种就原样转义。 */
  function highlight(code, lang) {
    const key = ALIAS[String(lang || '').toLowerCase()] || String(lang || '').toLowerCase();
    if (KEYWORDS[key] === undefined) return esc(code);
    const kws = new Set((KEYWORDS[key] || '').split(/\s+/).filter(Boolean));
    const hash = HASH_COMMENT.has(key);

    // 一条正则同时切出 注释/字符串/数字/标识符，分组顺序固定为 1..5，
    // 这样两种注释风格（// 和 #）只是第一组的内容不同，回调逻辑可以共用。
    const comment = hash
      ? '(#[^\\n]*)'
      : '(\\/\\*[\\s\\S]*?(?:\\*\\/|$)|\\/\\/[^\\n]*)';
    const re = new RegExp(
      comment
      + '|("(?:\\\\.|[^"\\\\\\n])*"?|\'(?:\\\\.|[^\'\\\\\\n])*\'?|`(?:\\\\.|[^`\\\\])*`?)'
      + '|(\\b\\d[\\w.]*\\b)'
      + '|([A-Za-z_$][\\w$]*)'
      + '|([\\s\\S])', 'g');

    let out = '';
    let m;
    while ((m = re.exec(code)) !== null) {
      if (!m[0]) { re.lastIndex++; continue; }   // 防御空匹配死循环
      if (m[1] !== undefined) out += `<span class="tok-com">${esc(m[1])}</span>`;
      else if (m[2] !== undefined) out += `<span class="tok-str">${esc(m[2])}</span>`;
      else if (m[3] !== undefined) out += `<span class="tok-num">${esc(m[3])}</span>`;
      else if (m[4] !== undefined) {
        out += kws.has(m[4]) ? `<span class="tok-kw">${esc(m[4])}</span>` : esc(m[4]);
      } else out += esc(m[0]);
    }
    return out;
  }

  // ------------------------------------------------------------ 行内

  function inline(text) {
    let s = esc(text);

    // 行内代码先抠出来，否则里面的 * _ 会被当成强调
    const codes = [];
    s = s.replace(/`([^`\n]+)`/g, (_m, c) => {
      codes.push(c);
      return `\u0001${codes.length - 1}\u0001`;
    });

    // 只放行 http(s)，javascript: 之类一律当纯文本
    s = s.replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g,
      (_m, label, url) => `<a href="${url}" target="_blank" rel="noreferrer noopener">${label}</a>`);

    s = s.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
    s = s.replace(/(^|[^*\w])\*([^*\n]+)\*(?=[^*\w]|$)/g, '$1<em>$2</em>');
    s = s.replace(/(^|[^_\w])_([^_\n]+)_(?=[^_\w]|$)/g, '$1<em>$2</em>');
    s = s.replace(/~~([^~\n]+)~~/g, '<del>$1</del>');

    return s.replace(/\u0001(\d+)\u0001/g, (_m, i) => `<code class="inline-code">${codes[+i]}</code>`);
  }

  // ------------------------------------------------------------ 块级

  const FENCE = /^```([\w+#.-]*)\s*$/;

  function codeBlock(lang, code) {
    const label = lang || 'text';
    return `<div class="code-block">
      <div class="code-head"><span class="code-lang">${esc(label)}</span>
        <button class="code-copy" data-copy type="button" title="复制">复制</button>
      </div>
      <pre class="code-body"><code>${highlight(code, lang)}</code></pre>
    </div>`;
  }

  function tableRow(line) {
    return line.replace(/^\||\|$/g, '').split('|').map((c) => c.trim());
  }

  function render(src) {
    const text = String(src ?? '').replace(/\r\n?/g, '\n');
    const lines = text.split('\n');
    const out = [];
    let i = 0;

    const isTableSep = (l) => /^\|?[\s:-]*-[\s|:-]*$/.test(l) && l.includes('-') && l.includes('|');

    while (i < lines.length) {
      const line = lines[i];

      // 围栏代码块（流式输出时可能还没收到收尾的 ```）
      const fence = FENCE.exec(line);
      if (fence) {
        const lang = fence[1] || '';
        const body = [];
        i++;
        while (i < lines.length && !/^```\s*$/.test(lines[i])) { body.push(lines[i]); i++; }
        i++;                                   // 跳过收尾围栏（可能越界，无所谓）
        out.push(codeBlock(lang, body.join('\n')));
        continue;
      }

      if (!line.trim()) { i++; continue; }

      // 分隔线
      if (/^\s*([-*_])\1{2,}\s*$/.test(line)) { out.push('<hr>'); i++; continue; }

      // 标题
      const h = /^(#{1,6})\s+(.*)$/.exec(line);
      if (h) {
        const level = Math.min(h[1].length + 2, 6);   // h1 太大，从 h3 起
        out.push(`<h${level} class="md-h">${inline(h[2])}</h${level}>`);
        i++;
        continue;
      }

      // 表格：表头 + 分隔行
      if (line.includes('|') && i + 1 < lines.length && isTableSep(lines[i + 1])) {
        const head = tableRow(line);
        i += 2;
        const rows = [];
        while (i < lines.length && lines[i].includes('|') && lines[i].trim()) {
          rows.push(tableRow(lines[i]));
          i++;
        }
        out.push(`<div class="md-table"><table>
          <thead><tr>${head.map((c) => `<th>${inline(c)}</th>`).join('')}</tr></thead>
          <tbody>${rows.map((r) => `<tr>${r.map((c) => `<td>${inline(c)}</td>`).join('')}</tr>`).join('')}</tbody>
        </table></div>`);
        continue;
      }

      // 引用
      if (/^>\s?/.test(line)) {
        const body = [];
        while (i < lines.length && /^>\s?/.test(lines[i])) {
          body.push(lines[i].replace(/^>\s?/, ''));
          i++;
        }
        out.push(`<blockquote>${inline(body.join('\n')).replace(/\n/g, '<br>')}</blockquote>`);
        continue;
      }

      // 列表：连续的同类项合成一个 <ul>/<ol>
      const ul = /^\s*[-*+]\s+(.*)$/.exec(line);
      const ol = /^\s*(\d+)[.)]\s+(.*)$/.exec(line);
      if (ul || ol) {
        const ordered = !!ol;
        const items = [];
        while (i < lines.length) {
          const mu = /^\s*[-*+]\s+(.*)$/.exec(lines[i]);
          const mo = /^\s*(\d+)[.)]\s+(.*)$/.exec(lines[i]);
          if (ordered && mo) { items.push(mo[2]); i++; }
          else if (!ordered && mu) { items.push(mu[1]); i++; }
          else if (!lines[i].trim() && i + 1 < lines.length && /^\s*[-*+\d]/.test(lines[i + 1])) { i++; }
          else break;
        }
        const tag = ordered ? 'ol' : 'ul';
        out.push(`<${tag} class="md-list">${items.map((t) => `<li>${inline(t)}</li>`).join('')}</${tag}>`);
        continue;
      }

      // 段落：连续非空行合成一段，行间保留换行（模型经常硬换行）
      const para = [];
      while (i < lines.length && lines[i].trim()
             && !FENCE.test(lines[i]) && !/^#{1,6}\s/.test(lines[i])
             && !/^>\s?/.test(lines[i]) && !/^\s*[-*+]\s/.test(lines[i])
             && !/^\s*\d+[.)]\s/.test(lines[i])
             && !/^\s*([-*_])\1{2,}\s*$/.test(lines[i])) {
        para.push(lines[i]);
        i++;
      }
      if (para.length) out.push(`<p>${inline(para.join('\n')).replace(/\n/g, '<br>')}</p>`);
      else i++;   // 兜底，别卡死
    }

    return out.join('');
  }

  return { render, esc, highlight };
})();

if (typeof module !== 'undefined' && module.exports) module.exports = MD;
