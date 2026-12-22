import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * 跨端设计令牌合同（Desktop renderer 与 Web 的 globals.css）
 *
 * 约定：
 * 1. 共享语义色在暗/亮主题下取同一组 HSL 值：primary / accent-* / 状态色及其
 *    foreground / danger-text / surface-success|warning|danger。这是两端一致的视觉语言。
 * 2. 平台自身的背景层级（background/card/secondary/muted/border、
 *    surface-canvas/subtle/raised/overlay/hover、muted-foreground、圆角）有意保留各自
 *    色阶：Desktop 使用 6/8/10/12/16 圆角与更深的 surface 层次，Web 沿用 0.5rem 派生
 *    圆角与 gray 系 surface；两端只需各自满足 WCAG AA，不做批量类名迁移。
 * 3. 实心状态色配各自的 -foreground；文字角色使用 danger-text / accent-text，
 *    保证落在 canvas / subtle / raised 三类表面时均 >= 4.5:1。
 */

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');

const SOURCES = {
  desktop: resolve(ROOT, 'apps/desktop/src/renderer/styles/globals.css'),
  web: resolve(ROOT, 'apps/web/src/app/globals.css'),
} as const;

type AppName = keyof typeof SOURCES;
type ThemeName = 'dark' | 'light';

/** 两端 @theme 都必须映射的规范语义色令牌 */
const CANONICAL_TOKENS = [
  'background',
  'foreground',
  'card',
  'card-foreground',
  'primary',
  'primary-foreground',
  'secondary',
  'secondary-foreground',
  'muted',
  'muted-foreground',
  'border',
  'destructive',
  'destructive-foreground',
  'danger-text',
  'success',
  'success-foreground',
  'warning',
  'warning-foreground',
  'surface-canvas',
  'surface-subtle',
  'surface-raised',
  'surface-overlay',
  'surface-hover',
  'surface-success',
  'surface-warning',
  'surface-danger',
  'accent-solid',
  'accent-text',
  'accent-surface',
  'accent-border',
  'accent-ring',
] as const;

/** 两端解析后必须逐字一致的跨端共享令牌 */
const SHARED_VALUE_TOKENS = [
  'primary',
  'primary-foreground',
  'accent-solid',
  'accent-text',
  'accent-surface',
  'accent-border',
  'accent-ring',
  'destructive',
  'destructive-foreground',
  'danger-text',
  'success',
  'success-foreground',
  'warning',
  'warning-foreground',
  'surface-success',
  'surface-warning',
  'surface-danger',
] as const;

/** 文本/图标色落在表面色上：WCAG AA 正文阈值 4.5:1 */
const TEXT_ON_SURFACE_PAIRS: ReadonlyArray<readonly [string, string]> = [
  ['foreground', 'background'],
  ['foreground', 'surface-canvas'],
  ['foreground', 'surface-subtle'],
  ['foreground', 'surface-raised'],
  ['card-foreground', 'card'],
  ['card-foreground', 'surface-raised'],
  ['muted-foreground', 'background'],
  ['muted-foreground', 'surface-subtle'],
  ['muted-foreground', 'surface-raised'],
  ['accent-text', 'background'],
  ['accent-text', 'surface-subtle'],
  ['accent-text', 'surface-raised'],
  ['danger-text', 'background'],
  ['danger-text', 'surface-subtle'],
  ['danger-text', 'surface-raised'],
  ['success', 'background'],
  ['success', 'surface-raised'],
  ['success', 'surface-subtle'],
  ['warning', 'background'],
  ['warning', 'surface-raised'],
  ['warning', 'surface-subtle'],
  ['destructive', 'background'],
  ['destructive', 'surface-raised'],
];

/** 实心填充与其专属前景色：同样要求 4.5:1 */
const FILL_PAIRS: ReadonlyArray<readonly [string, string]> = [
  ['primary-foreground', 'primary'],
  ['primary-foreground', 'accent-solid'],
  ['success-foreground', 'success'],
  ['warning-foreground', 'warning'],
  ['destructive-foreground', 'destructive'],
];

type VarMap = Map<string, string>;

function stripComments(css: string): string {
  return css.replace(/\/\*[\s\S]*?\*\//g, '');
}

function extractBlock(css: string, selector: RegExp): string {
  const match = selector.exec(css);
  if (!match) throw new Error(`Selector not found: ${selector}`);
  const open = css.indexOf('{', match.index + match[0].length - 1);
  let depth = 0;
  for (let i = open; i < css.length; i += 1) {
    if (css[i] === '{') depth += 1;
    else if (css[i] === '}') {
      depth -= 1;
      if (depth === 0) return css.slice(open + 1, i);
    }
  }
  throw new Error(`Unclosed block for selector: ${selector}`);
}

function parseVars(block: string): VarMap {
  const vars: VarMap = new Map();
  const re = /--([a-zA-Z0-9-]+)\s*:\s*([^;]+);/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(block)) !== null) {
    vars.set(match[1], match[2].trim().replace(/\s+/g, ' '));
  }
  return vars;
}

function resolveVar(vars: VarMap, name: string, seen: Set<string> = new Set()): string {
  if (seen.has(name)) throw new Error(`Circular token reference: ${name}`);
  const value = vars.get(name);
  if (value === undefined) throw new Error(`Missing token: --${name}`);
  const alias = /^var\(--([a-zA-Z0-9-]+)\)$/.exec(value);
  if (!alias) return value;
  seen.add(name);
  return resolveVar(vars, alias[1], seen);
}

interface ParsedTheme {
  vars: VarMap;
  /** 当前主题下可解析的令牌值（已解开 var() 别名） */
  resolved: (token: string) => string;
}

function loadCss(app: AppName): string {
  return stripComments(readFileSync(SOURCES[app], 'utf8'));
}

function parseTheme(css: string, theme: ThemeName): ParsedTheme {
  const root = parseVars(extractBlock(css, /:root\s*\{/));
  const merged: VarMap = new Map(root);
  if (theme === 'light') {
    const light = parseVars(extractBlock(css, /:root\.light\s*\{/));
    for (const [key, value] of light) merged.set(key, value);
  }
  return { vars: merged, resolved: (token) => resolveVar(merged, token) };
}

interface Rgb {
  r: number;
  g: number;
  b: number;
}

function parseHsl(value: string): Rgb {
  const match = /^([\d.]+)\s+([\d.]+)%\s+([\d.]+)%$/.exec(value);
  if (!match) throw new Error(`Expected HSL triple "H S% L%", got: ${value}`);
  const h = (((Number(match[1]) % 360) + 360) % 360) / 360;
  const s = Number(match[2]) / 100;
  const l = Number(match[3]) / 100;
  if (s === 0) return { r: l, g: l, b: l };
  const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
  const p = 2 * l - q;
  const hueToRgb = (t: number): number => {
    let x = t;
    if (x < 0) x += 1;
    if (x > 1) x -= 1;
    if (x < 1 / 6) return p + (q - p) * 6 * x;
    if (x < 1 / 2) return q;
    if (x < 2 / 3) return p + (q - p) * (2 / 3 - x) * 6;
    return p;
  };
  return {
    r: hueToRgb(h + 1 / 3),
    g: hueToRgb(h),
    b: hueToRgb(h - 1 / 3),
  };
}

function relativeLuminance({ r, g, b }: Rgb): number {
  const linear = (c: number): number =>
    c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
  return 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b);
}

function contrastRatio(a: Rgb, b: Rgb): number {
  const la = relativeLuminance(a);
  const lb = relativeLuminance(b);
  const lighter = Math.max(la, lb);
  const darker = Math.min(la, lb);
  return (lighter + 0.05) / (darker + 0.05);
}

const APP_NAMES = Object.keys(SOURCES) as AppName[];
const THEMES: ThemeName[] = ['dark', 'light'];

describe('design token contract — desktop & web', () => {
  for (const app of APP_NAMES) {
    describe(app, () => {
      const css = loadCss(app);

      it('defines every canonical semantic token as an HSL triple in dark and light themes', () => {
        for (const theme of THEMES) {
          const parsed = parseTheme(css, theme);
          for (const token of CANONICAL_TOKENS) {
            const raw = parsed.resolved(token);
            expect(() => parseHsl(raw), `${app}/${theme} --${token} = ${raw}`).not.toThrow();
          }
        }
      });

      it('maps every canonical token to its theme variable in @theme inline', () => {
        const themeVars = parseVars(extractBlock(css, /@theme\s+inline\s*\{/));
        for (const token of CANONICAL_TOKENS) {
          const value = themeVars.get(`color-${token}`);
          expect(value, `${app} missing --color-${token}`).toBe(`hsl(var(--${token}))`);
        }
      });

      it('keeps status fills and accent layers wired to their base tokens', () => {
        for (const theme of THEMES) {
          const { resolved } = parseTheme(css, theme);
          expect(resolved('surface-success')).toBe(resolved('success'));
          expect(resolved('surface-warning')).toBe(resolved('warning'));
          expect(resolved('surface-danger')).toBe(resolved('destructive'));
          for (const layer of ['accent-solid', 'accent-surface', 'accent-border', 'accent-ring']) {
            expect(resolved(layer), `${app}/${theme} --${layer}`).toBe(resolved('primary'));
          }
        }
      });

      it('meets WCAG AA contrast for semantic text and fill pairs in dark and light themes', () => {
        for (const theme of THEMES) {
          const { resolved } = parseTheme(css, theme);
          const pairs = [...TEXT_ON_SURFACE_PAIRS, ...FILL_PAIRS];
          for (const [fg, bg] of pairs) {
            const ratio = contrastRatio(parseHsl(resolved(fg)), parseHsl(resolved(bg)));
            expect(
              ratio,
              `${app}/${theme} ${fg} on ${bg} = ${ratio.toFixed(2)}:1`,
            ).toBeGreaterThanOrEqual(4.5);
          }
        }
      });
    });
  }

  it('resolves shared semantic tokens to identical values across desktop and web', () => {
    for (const theme of THEMES) {
      const desktop = parseTheme(loadCss('desktop'), theme);
      const web = parseTheme(loadCss('web'), theme);
      for (const token of SHARED_VALUE_TOKENS) {
        expect(desktop.resolved(token), `desktop/${theme} --${token}`).toBe(
          web.resolved(token),
        );
      }
    }
  });
});
