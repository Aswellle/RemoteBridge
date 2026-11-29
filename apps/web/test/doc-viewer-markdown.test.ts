import { describe, it, expect } from 'vitest';
import { renderMarkdown } from '../src/components/previews/DocViewer';

// renderMarkdown 的 HTML 输出经 dangerouslySetInnerHTML 进入文档，
// 这里锁定安全相关的行为：协议白名单、属性引号转义、code fence 语言标签。

describe('renderMarkdown — link URL protocol guard', () => {
  it('keeps http/https/mailto and relative URLs', () => {
    const { html } = renderMarkdown(
      '[a](https://example.com) [b](http://x.local/y) [c](mailto:a@b.com) [d](./rel.md)',
    );
    expect(html).toContain('href="https://example.com"');
    expect(html).toContain('href="http://x.local/y"');
    expect(html).toContain('href="mailto:a@b.com"');
    expect(html).toContain('href="./rel.md"');
  });

  it('neuters javascript:/data:/vbscript: and unknown schemes', () => {
    const { html } = renderMarkdown(
      '[a](javascript:alert(1)) [b](data:text/html,x) [c](vbscript:x) [d](ftp://host/f)',
    );
    expect(html).toContain('href="#"');
    expect(html).not.toContain('javascript:');
    expect(html).not.toContain('data:text/html');
    expect(html).not.toContain('ftp://host/f');
  });

  it('escapes quotes in URLs so attributes cannot be broken out of', () => {
    const { html } = renderMarkdown('[x](./a"onerror="alert(1).png)');
    // 引号以 &quot; 实体存在（escapeHtml 在 markdown 解析前先行转义），
    // 属性值内部不出现裸引号，onerror 保持为惰性文本
    expect(html).toContain('&quot;');
    expect(html).not.toContain('"onerror=');
  });
});

describe('renderMarkdown — attribute escaping', () => {
  it('escapes quotes in image alt text', () => {
    const { html } = renderMarkdown('![a" onerror="alert(1)](./x.png)');
    expect(html).toContain('&quot;');
    expect(html).not.toContain('" onerror=');
  });

  it('escapes quotes in link text', () => {
    const { html } = renderMarkdown('[a"b](./x.md)');
    expect(html).toContain('<a href="./x.md"');
    expect(html).toContain('&quot;');
  });
});

describe('renderMarkdown — code fences', () => {
  it('renders fenced blocks with the language label', () => {
    const { html } = renderMarkdown('```ts\nconst a = 1;\n```');
    expect(html).toContain('lang-ts');
    expect(html).toContain('const a = 1;');
  });
});
