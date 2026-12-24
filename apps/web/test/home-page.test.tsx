// @vitest-environment happy-dom
/**
 * 连接首页（Web 连接页）最近使用主机卡片语义测试。
 *
 * 覆盖 RB-UX-009 验收判据：
 * - 区域命名为「最近使用的主机」，卡片交互名称与「查看步骤」行为一致；
 * - 点击卡片展开重新连接步骤面板（非快速连接），可切换/收起并恢复焦点；
 * - 提供「复制 Web 入口地址」（只复制站点入口）与「去输入连接码」（聚焦 PIN 输入框）；
 * - 卡片为原生 button，键盘可达；不持久化 PIN，提交时只保存设备标签。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { flushSync } from 'react-dom';

const mocks = vi.hoisted(() => {
  const push = vi.fn();
  const connect = vi.fn().mockResolvedValue(undefined);
  const initTheme = vi.fn();
  const toastInfo = vi.fn();
  const toastError = vi.fn();
  const state = {
    connect,
    connectionStatus: 'disconnected' as string,
    sessionId: null as string | null,
  };
  return { push, connect, initTheme, toastInfo, toastError, state };
});

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: mocks.push }),
}));

vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: { href: string; children?: ReactNode } & Record<string, unknown>) => (
    <a href={href} {...rest}>{children}</a>
  ),
}));

vi.mock('framer-motion', async () => {
  const React = await import('react');
  const componentCache = new Map<PropertyKey, unknown>();
  const motion = new Proxy(
    {},
    {
      get: (_target, tag) => {
        if (!componentCache.has(tag)) {
          componentCache.set(tag, function MotionElement({
            children,
            initial: _initial,
            animate: _animate,
            transition: _transition,
            whileHover: _whileHover,
            ...rest
          }: { children?: ReactNode } & Record<string, unknown>) {
            return React.createElement(tag as string, rest, children);
          });
        }
        return componentCache.get(tag);
      },
    },
  );
  return { motion };
});

vi.mock('sonner', () => ({
  toast: { info: mocks.toastInfo, error: mocks.toastError },
}));

vi.mock('@/store/app-store', () => {
  const useAppStore = (selector: (s: typeof mocks.state) => unknown) => selector(mocks.state);
  useAppStore.getState = () => mocks.state;
  return { useAppStore };
});

vi.mock('@/lib/theme', () => ({ initTheme: mocks.initTheme }));

import HomePage from '@/app/page';

function hostCards(container: HTMLElement): HTMLButtonElement[] {
  return Array.from(container.querySelectorAll<HTMLButtonElement>('button[aria-expanded]'));
}

function cardByName(container: HTMLElement, name: string): HTMLButtonElement {
  const card = hostCards(container).find((b) => b.textContent?.includes(name));
  if (!card) throw new Error(`host card not found: ${name}`);
  return card;
}

const HISTORY = [
  { hostId: 'h1', name: '书房主机', os: 'Windows 11', lastConnected: 1700000000000 },
  { hostId: 'h2', name: '客厅主机', os: 'macOS 15', lastConnected: 1699900000000 },
];

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const roots: Root[] = [];
const containers: HTMLElement[] = [];

async function renderPage(): Promise<HTMLElement> {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  roots.push(root);
  containers.push(container);
  await act(async () => {
    root.render(<HomePage />);
  });
  return container;
}

function unmountAll(): void {
  for (const root of roots.splice(0)) {
    flushSync(() => root.unmount());
  }
  for (const container of containers.splice(0)) container.remove();
}

function findButton(container: HTMLElement, text: string): HTMLButtonElement {
  const button = Array.from(container.querySelectorAll('button')).find((b) => b.textContent?.includes(text));
  if (!button) throw new Error(`button not found: ${text}`);
  return button;
}

describe('HomePage 最近使用的主机', () => {
  const writeText = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.state.connectionStatus = 'disconnected';
    mocks.state.sessionId = null;
    localStorage.clear();
    localStorage.setItem('host-history', JSON.stringify(HISTORY));
    writeText.mockReset();
    writeText.mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    });
  });

  afterEach(() => {
    unmountAll();
    document.body.innerHTML = '';
    vi.useRealTimers();
  });

  it('以「最近使用的主机」呈现历史主机，卡片是带步骤说明名称的原生按钮', async () => {
    const container = await renderPage();
    const heading = container.querySelector('#recent-hosts-heading');
    expect(heading?.textContent).toBe('最近使用的主机');

    const cards = hostCards(container);
    expect(cards).toHaveLength(2);
    const first = cardByName(container, '书房主机');
    const second = cardByName(container, '客厅主机');
    expect(first.tagName).toBe('BUTTON');
    expect(first.getAttribute('type')).toBe('button');
    expect(first.getAttribute('aria-expanded')).toBe('false');
    expect(first.hasAttribute('tabindex')).toBe(false);
    // 可访问名称包含可见文字（aria-label 覆盖会触发 label-content-name-mismatch）
    expect(first.hasAttribute('aria-label')).toBe(false);
    expect(first.textContent).toContain('查看重新连接步骤');
    expect(second.textContent).toContain('查看重新连接步骤');
    expect(container.textContent).toContain('Windows 11');
    expect(container.textContent).toContain('macOS 15');
    expect(mocks.toastInfo).not.toHaveBeenCalled();
  });

  it('点击卡片展开重新连接步骤，切换主机更新面板，收起后焦点回到卡片', async () => {
    const container = await renderPage();
    const first = cardByName(container, '书房主机');
    const second = cardByName(container, '客厅主机');

    act(() => first.click());
    const region = container.querySelector('#recent-host-help');
    expect(region).not.toBeNull();
    expect(region?.getAttribute('role')).toBe('region');
    expect(region?.getAttribute('aria-label')).toBe('重新连接「书房主机」的步骤');
    expect(first.getAttribute('aria-expanded')).toBe('true');
    expect(first.getAttribute('aria-controls')).toBe('recent-host-help');
    expect(region?.textContent).toContain('打开「书房主机」上的 RemoteBridge 桌面端');
    expect(region?.textContent).toContain('在桌面端点击「生成连接码」');
    expect(region?.querySelectorAll('ol li')).toHaveLength(3);
    expect(mocks.toastInfo).not.toHaveBeenCalled();

    act(() => second.click());
    expect(first.getAttribute('aria-expanded')).toBe('false');
    expect(second.getAttribute('aria-expanded')).toBe('true');
    expect(container.querySelector('#recent-host-help')?.textContent).toContain('重新连接「客厅主机」');

    act(() => container.querySelector<HTMLButtonElement>('button[aria-label="收起重新连接步骤"]')!.click());
    expect(container.querySelector('#recent-host-help')).toBeNull();
    expect(second.getAttribute('aria-expanded')).toBe('false');
    expect(document.activeElement).toBe(second);
  });

  it('「去输入连接码」聚焦 PIN 输入框，「复制 Web 入口地址」只复制站点入口', async () => {
    const container = await renderPage();
    const first = cardByName(container, '书房主机');
    act(() => first.click());

    act(() => findButton(container, '去输入连接码').click());
    expect(document.activeElement?.id).toBe('pin-input');

    await act(async () => {
      findButton(container, '复制 Web 入口地址').click();
    });
    expect(writeText).toHaveBeenCalledTimes(1);
    expect(writeText).toHaveBeenCalledWith(window.location.origin);
    const copied = writeText.mock.calls[0][0] as string;
    expect(copied).not.toContain('?');
    expect(copied).not.toContain('#');
    expect(findButton(container, '已复制 Web 入口地址')).toBeTruthy();
    expect(container.querySelector('[role="status"]')?.textContent).toContain('不包含任何凭证');
  });

  it('复制状态在短暂提示后自动复位', async () => {
    vi.useFakeTimers();
    const container = await renderPage();
    act(() => cardByName(container, '书房主机').click());
    await act(async () => {
      findButton(container, '复制 Web 入口地址').click();
    });
    expect(container.textContent).toContain('已复制 Web 入口地址');
    act(() => {
      vi.advanceTimersByTime(2600);
    });
    expect(container.textContent).not.toContain('已复制 Web 入口地址');
    expect(findButton(container, '复制 Web 入口地址')).toBeTruthy();
  });

  it('剪贴板不可用或写入失败时提示手动复制，不显示已复制状态', async () => {
    writeText.mockRejectedValueOnce(new Error('denied'));
    const container = await renderPage();
    act(() => cardByName(container, '书房主机').click());
    await act(async () => {
      findButton(container, '复制 Web 入口地址').click();
    });
    expect(mocks.toastError).toHaveBeenCalledWith('复制失败', { description: '请手动复制浏览器地址栏中的网址' });
    expect(container.textContent).not.toContain('已复制 Web 入口地址');
  });

  it('交互与提交不会持久化 PIN 或修改主机历史', async () => {
    const container = await renderPage();
    act(() => cardByName(container, '书房主机').click());
    act(() => findButton(container, '去输入连接码').click());

    const pinInput = container.querySelector<HTMLInputElement>('#pin-input')!;
    const valueSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    act(() => {
      valueSetter.call(pinInput, 'ABCD2345');
      pinInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(pinInput.value).toBe('ABCD-2345');

    act(() => {
      container.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    expect(mocks.connect).toHaveBeenCalledWith('ABCD2345', '我的设备');

    const storageDump = Object.keys(localStorage).map((key) => `${key}=${localStorage.getItem(key)}`).join('\n');
    expect(storageDump).not.toContain('ABCD');
    expect(localStorage.getItem('host-history')).toBe(JSON.stringify(HISTORY));
    expect(localStorage.getItem('clientLabel')).toBe('我的设备');
  });

  async function setInputValue(input: HTMLInputElement, value: string): Promise<void> {
    const valueSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    await act(async () => {
      valueSetter.call(input, value);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
  }

  it('初始加载不自动聚焦连接码输入框，避免移动端主动弹出软键盘', async () => {
    const container = await renderPage();
    const input = container.querySelector<HTMLInputElement>('#pin-input')!;
    expect(input.hasAttribute('autofocus')).toBe(false);
    expect(document.activeElement).not.toBe(input);

    // 用户主动点击输入框仍可聚焦
    await act(async () => {
      input.focus();
    });
    expect(document.activeElement).toBe(input);
  });

  it('连接码在输入时即规范化：过滤空格、连字符、非 ASCII 字符，转大写并截断到 8 位', async () => {
    const container = await renderPage();
    const input = container.querySelector<HTMLInputElement>('#pin-input')!;
    expect(input.getAttribute('inputmode')).toBe('text');
    expect(input.getAttribute('autocapitalize')).toBe('characters');
    expect(input.getAttribute('autocorrect')).toBe('off');
    expect(input.getAttribute('spellcheck')).toBe('false');
    // 不设置 maxLength：避免浏览器在过滤前按原始字符数截断粘贴内容
    expect(input.hasAttribute('maxlength')).toBe(false);

    await setInputValue(input, ' ab cd-ef gh 中文123');
    expect(input.value).toBe('ABCD-EFGH');
    await setInputValue(input, 'abcd-efgh-jk');
    expect(input.value).toBe('ABCD-EFGH');
    await setInputValue(input, 'a1 中-b2');
    expect(input.value).toBe('A1B2');

    await act(async () => {
      container.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    expect(mocks.connect).not.toHaveBeenCalled();

    await setInputValue(input, 'wxyz 9876!@#');
    expect(input.value).toBe('WXYZ-9876');
    await act(async () => {
      container.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    expect(mocks.connect).toHaveBeenCalledWith('WXYZ9876', '我的设备');
  });

  it('长度不足时在输入框附近显示错误并关联 aria-describedby，继续输入后清除', async () => {
    const container = await renderPage();
    const input = container.querySelector<HTMLInputElement>('#pin-input')!;
    const form = container.querySelector('form')!;

    expect(input.getAttribute('aria-describedby')).toBe('pin-hint');
    expect(container.querySelector('#pin-hint')?.textContent).toContain('8 位字母+数字');

    await act(async () => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    const error = container.querySelector('#pin-error');
    expect(error?.textContent).toBe('请输入 8 位连接码');
    expect(error?.getAttribute('role')).toBe('alert');
    expect(input.getAttribute('aria-invalid')).toBe('true');
    expect(input.getAttribute('aria-describedby')).toBe('pin-hint pin-error');
    expect(input.className).toContain('border-destructive');
    expect(document.activeElement).toBe(input);
    expect(mocks.connect).not.toHaveBeenCalled();
    expect(mocks.toastError).not.toHaveBeenCalled();
    expect(container.querySelector<HTMLButtonElement>('form button[type="submit"]')!.disabled).toBe(false);

    await setInputValue(input, 'ab');
    expect(input.value).toBe('AB');
    expect(container.querySelector('#pin-error')).toBeNull();
    expect(input.hasAttribute('aria-invalid')).toBe(false);
    expect(input.getAttribute('aria-describedby')).toBe('pin-hint');
    expect(input.className).not.toContain('border-destructive');

    await act(async () => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    expect(container.querySelector('#pin-error')).not.toBeNull();

    await setInputValue(input, 'abcd1234');
    expect(input.value).toBe('ABCD-1234');
    expect(container.querySelector('#pin-error')).toBeNull();
    expect(container.querySelector<HTMLButtonElement>('form button[type="submit"]')!.disabled).toBe(false);
    await act(async () => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    expect(mocks.connect).toHaveBeenCalledWith('ABCD1234', '我的设备');
  });

  it('提交按钮在连接码不足时保持可用（提交后才校验），连接中禁用并标记 aria-busy', async () => {
    const container = await renderPage();
    const submit = container.querySelector<HTMLButtonElement>('form button[type="submit"]')!;
    expect(submit.disabled).toBe(false);
    expect(submit.hasAttribute('aria-busy')).toBe(false);

    mocks.state.connectionStatus = 'connecting';
    const connectingContainer = await renderPage();
    const connectingSubmit = connectingContainer.querySelector<HTMLButtonElement>('form button[type="submit"]')!;
    expect(connectingSubmit.disabled).toBe(true);
    expect(connectingSubmit.getAttribute('aria-busy')).toBe('true');
    expect(connectingSubmit.querySelector('svg[aria-hidden="true"]')).not.toBeNull();
    expect(connectingSubmit.textContent).toContain('连接中');
  });

  it('连接码错误（401/INVALID_PIN）在输入框旁内联显示中文原因并聚焦选中输入框，不弹重复 toast', async () => {
    mocks.connect.mockRejectedValueOnce({
      response: { status: 401, data: { error: { code: 'INVALID_PIN', message: 'PIN 码无效或已过期' } } },
    });
    const container = await renderPage();
    const input = container.querySelector<HTMLInputElement>('#pin-input')!;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
      setter.call(input, 'ABCD1234');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => {
      container.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });

    const error = container.querySelector('#pin-error');
    expect(error?.textContent).toContain('连接码无效');
    expect(error?.textContent).not.toContain('Error');
    expect(input.getAttribute('aria-invalid')).toBe('true');
    expect(input.getAttribute('aria-describedby')).toContain('pin-error');
    expect(document.activeElement).toBe(input);
    expect(mocks.toastError).not.toHaveBeenCalled();

    // 提交失败不产生持久化的 PIN
    expect(localStorage.getItem('pin')).toBeNull();
  });

  it('网络不可达时内联显示网络原因而非 axios Network Error', async () => {
    mocks.connect.mockRejectedValueOnce(new Error('Network Error'));
    const container = await renderPage();
    const input = container.querySelector<HTMLInputElement>('#pin-input')!;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
      setter.call(input, 'WXYZ9876');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => {
      container.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    expect(container.querySelector('#pin-error')?.textContent).toContain('无法连接到服务器');
  });

  it('URL 带 reason=revoked 时显示可关闭的页内说明横幅而非无限 toast', async () => {
    window.history.replaceState(null, '', '/?reason=revoked');
    try {
      const container = await renderPage();
      expect(container.querySelector('[role="alert"]')?.textContent).toContain('当前连接已被主机端撤销');
      expect(mocks.toastError).not.toHaveBeenCalled();
      // 默认首屏（无 reason 参数）不渲染该横幅，保持视觉基线干净
      const closeBtn = container.querySelector('button[aria-label="关闭提示"]') as HTMLButtonElement;
      await act(async () => { closeBtn.click(); });
      expect(container.querySelector('[role="alert"]')).toBeNull();
      expect(window.location.search).toBe('');
    } finally {
      window.history.replaceState(null, '', '/');
    }
  });
});
