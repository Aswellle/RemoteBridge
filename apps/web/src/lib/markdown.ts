// —— DocViewer Markdown 渲染纯函数 ——
// 从 DocViewer.tsx 抽出：无 React 依赖，便于单独单测
// （安全行为锁定见 test/doc-viewer-markdown.test.ts）

// —— 通用工具 ——
export const escapeHtml = (s: string): string =>
  s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

export function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// 仅放行安全协议，避免 javascript:/data: 注入
export function safeUrl(u: string): string {
  const t = (u || '').replace(/^[\s\u0000-\u0008\u000e-\u001f]+|[\s\u0000-\u0008\u000e-\u001f]+$/g, '');
  if (!t) return '#';
  if (/^(javascript|data|vbscript):/i.test(t)) return '#';
  if (/^[a-z][a-z0-9+.-]*:/i.test(t) && !/^https?:/i.test(t) && !/^mailto:/i.test(t)) return '#';
  return t.replace(/"/g, '%22').replace(/'/g, '%27');
}

// —— 最小 Markdown 渲染器（内置实现，无外部依赖） ——
interface Heading {
  level: number;
  text: string;
  id: string;
}
interface RenderResult {
  html: string;
  headings: Heading[];
}

const PH_OPEN = '\u0002';
const PH_CLOSE = '\u0003';

export function renderMarkdown(src: string): RenderResult {
  const slugCounts: Record<string, number> = {};
  const slug = (t: string): string => {
    let s = t
      .toLowerCase()
      .trim()
      .replace(/[^\w一-鿿]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .replace(/-{2,}/g, '-');
    if (!s) s = 'heading';
    const c = (slugCounts[s] = (slugCounts[s] || 0) + 1);
    return c > 1 ? `${s}-${c - 1}` : s;
  };
  const headings: Heading[] = [];
  const out: string[] = [];
  const lines = src.replace(/\r\n?/g, '\n').split('\n');

  const inline = (raw: string): string => {
    let t = escapeHtml(raw);
    const codes: string[] = [];
    t = t.replace(/`([^`\n]+)`/g, (_m, c) => {
      codes.push(`<code class="dv-code-inline">${c}</code>`);
      return `${PH_OPEN}CI${codes.length - 1}${PH_CLOSE}`;
    });
    t = t.replace(/!\[([^\]]*)\]\(([^)\s]+)\)/g, (_m, al, ur) =>
      `<img alt="${al}" src="${safeUrl(ur)}" class="dv-img" />`,
    );
    t = t.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_m, tx, ur) =>
      `<a href="${safeUrl(ur)}" target="_blank" rel="noopener noreferrer" class="dv-link">${tx}</a>`,
    );
    t = t.replace(/\*\*\*([^*]+)\*\*\*/g, '<strong><em>$1</em></strong>');
    t = t.replace(/___([^_]+)___/g, '<strong><em>$1</em></strong>');
    t = t.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
    t = t.replace(/__([^_]+)__/g, '<strong>$1</strong>');
    t = t.replace(/\*([^*\n]+)\*/g, '<em>$1</em>');
    t = t.replace(/(^|[^a-zA-Z0-9])_([^\n_]+)_(?=$|[^a-zA-Z0-9])/g, '$1<em>$2</em>');
    t = t.replace(/~~([^~\n]+)~~/g, '<del>$1</del>');
    t = t.replace(new RegExp(`${PH_OPEN}CI(\\d+)${PH_CLOSE}`, 'g'), (_m, n) => codes[Number(n)]);
    return t;
  };

  const isHr = (l: string) => /^\s*(---+|\*\*\*+|___+)\s*$/.test(l);
  const isTableSep = (l: string) =>
    /^\s*\|?\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)+\|?\s*$/.test(l) && /\|/.test(l);

  let i = 0;
  const isBlockStart = (l: string): boolean =>
    /^```|^~~~/.test(l.trimStart()) ||
    /^#{1,6}\s/.test(l) ||
    isHr(l.trim()) ||
    /^ {0,3}>/.test(l) ||
    /^\s*[-*+]\s+/.test(l) ||
    /^\s*\d+\.\s+/.test(l);

  while (i < lines.length) {
    const line = lines[i];

    // 围栏代码块
    const fence = line.match(/^ {0,3}(`{3,}|~{3,})\s*([\w#+.-]*)\s*$/);
    if (fence) {
      const fenceChar = fence[1][0];
      const minLen = fence[1].length;
      const lang = fence[2] || '';
      const buf: string[] = [];
      i++;
      while (i < lines.length) {
        const cur = lines[i];
        const close = cur.match(new RegExp(`^ {0,3}\\${fenceChar}{${minLen},}\\s*$`));
        if (close) break;
        buf.push(escapeHtml(cur));
        i++;
      }
      const langLabel = lang ? `<div class="dv-code-lang">${escapeHtml(lang)}</div>` : '';
      out.push(
        `<pre class="dv-pre"><code class="dv-code-block${lang ? ' lang-' + escapeHtml(lang) : ''}">${langLabel}${buf.join(
          '\n',
        )}</code></pre>`,
      );
      i++;
      continue;
    }

    // 标题
    const h = line.match(/^(#{1,6})\s+(.*?)(?:\s+#*)?\s*$/);
    if (h) {
      const level = h[1].length;
      const text = h[2].trim();
      const id = slug(text);
      headings.push({ level, text, id });
      out.push(`<h${level} id="${id}">${inline(text)}</h${level}>`);
      i++;
      continue;
    }

    // 分隔线
    if (isHr(line.trim())) {
      out.push('<hr class="dv-hr"/>');
      i++;
      continue;
    }

    // 引用块
    if (/^ {0,3}>/.test(line)) {
      const buf: string[] = [];
      while (i < lines.length && /^ {0,3}>/.test(lines[i])) {
        buf.push(lines[i].replace(/^ {0,3}>\s?/, ''));
        i++;
      }
      out.push(`<blockquote class="dv-blockquote">${renderMarkdown(buf.join('\n')).html}</blockquote>`);
      continue;
    }

    // 表格
    if (/^\s*\|/.test(line) && i + 1 < lines.length && isTableSep(lines[i + 1])) {
      const parseRow = (l: string) =>
        l
          .trim()
          .replace(/^\||\|$/g, '')
          .split('|')
          .map((c) => c.trim());
      const header = parseRow(line);
      const aligns = parseRow(lines[i + 1]).map((c) => {
        const left = /^:/.test(c);
        const right = /:$/.test(c);
        if (left && right) return 'center';
        if (right) return 'right';
        if (left) return 'left';
        return '';
      });
      i += 2;
      const body: string[][] = [];
      while (i < lines.length && /^\s*\|/.test(lines[i]) && lines[i].trim() !== '') {
        body.push(parseRow(lines[i]));
        i++;
      }
      const ths = header
        .map((c, i) => `<th${aligns[i] ? ` align="${aligns[i]}"` : ''}>${inline(c)}</th>`)
        .join('');
      const trs = body
        .map((row) => {
          const tds = row
            .map((c, j) => `<td${aligns[j] ? ` align="${aligns[j]}"` : ''}>${inline(c)}</td>`)
            .join('');
          return `<tr>${tds}</tr>`;
        })
        .join('');
      out.push(`<table class="dv-table"><thead><tr>${ths}</tr></thead><tbody>${trs}</tbody></table>`);
      continue;
    }

    // 无序列表
    if (/^\s*[-*+]\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i])) {
        items.push(`<li>${inline(lines[i].replace(/^\s*[-*+]\s+/, ''))}</li>`);
        i++;
      }
      out.push(`<ul class="dv-ul">${items.join('')}</ul>`);
      continue;
    }

    // 有序列表
    if (/^\s*\d+\.\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
        items.push(`<li>${inline(lines[i].replace(/^\s*\d+\.\s+/, ''))}</li>`);
        i++;
      }
      out.push(`<ol class="dv-ol">${items.join('')}</ol>`);
      continue;
    }

    // 段落
    if (line.trim() !== '') {
      const buf: string[] = [line];
      i++;
      while (i < lines.length && lines[i].trim() !== '' && !isBlockStart(lines[i])) {
        buf.push(lines[i]);
        i++;
      }
      const text = buf.join(' ').replace(/\s+$/, '');
      out.push(`<p class="dv-p">${inline(text)}</p>`);
      continue;
    }

    i++;
  }

  return { html: out.join('\n'), headings };
}
