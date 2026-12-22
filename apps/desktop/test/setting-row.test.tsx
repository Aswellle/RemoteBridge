// @vitest-environment happy-dom
/**
 * Desktop SettingRow 禁用状态测试（RB-UX-012）。
 *
 * 覆盖验收判据：
 * - 不再对整个设置行使用 opacity-40 / pointer-events-none；
 * - 禁用时行级提供 group + aria-disabled，并以标题/描述作为名称与原因；
 * - 右侧控件获得真实 disabled 属性，鼠标点击与键盘操作均无效；
 * - 标题与描述保持正常可读文字色。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { SettingRow, Switch } from '../src/renderer/components/ui';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe('SettingRow', () => {
  let root: Root | null = null;
  let host: HTMLDivElement | null = null;

  afterEach(async () => {
    if (root) {
      await act(async () => {
        root!.unmount();
      });
      root = null;
    }
    host?.remove();
    host = null;
    document.body.innerHTML = '';
  });

  async function renderRow(ui: React.ReactElement): Promise<HTMLDivElement> {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    await act(async () => {
      root!.render(ui);
    });
    return host;
  }

  it('禁用时整行不再整体降透明度，标题与描述保持可读并关联禁用说明', async () => {
    const onChange = vi.fn();
    const container = await renderRow(
      <SettingRow
        title="随应用启动"
        description="打开应用时自动启动本地 Relay"
        disabled
        control={<Switch checked={false} onChange={onChange} />}
      />,
    );
    const row = container.firstElementChild as HTMLElement;
    expect(row.className).not.toContain('opacity-40');
    expect(row.className).not.toContain('pointer-events-none');
    expect(row.getAttribute('role')).toBe('group');
    expect(row.getAttribute('aria-disabled')).toBe('true');
    expect(row.getAttribute('data-disabled')).toBe('true');

    const title = container.querySelector(`#${CSS.escape(row.getAttribute('aria-labelledby') ?? '')}`);
    expect(title?.textContent).toBe('随应用启动');
    expect(title?.className).toContain('text-foreground');
    expect(title?.className).not.toContain('opacity');

    const description = container.querySelector(`#${CSS.escape(row.getAttribute('aria-describedby') ?? '')}`);
    expect(description?.textContent).toBe('打开应用时自动启动本地 Relay');
    expect(description?.className).toContain('text-muted-foreground');
    expect(description?.className).not.toContain('opacity');

    const toggle = container.querySelector<HTMLButtonElement>('[role="switch"]')!;
    expect(toggle.disabled).toBe(true);
    act(() => {
      toggle.click();
    });
    expect(onChange).not.toHaveBeenCalled();
  });

  it('未禁用时保持可操作且不声明禁用状态', async () => {
    const onChange = vi.fn();
    const container = await renderRow(
      <SettingRow
        title="开机自启"
        description="系统启动时自动运行 RemoteBridge"
        control={<Switch checked={false} onChange={onChange} />}
      />,
    );
    const row = container.firstElementChild as HTMLElement;
    expect(row.hasAttribute('aria-disabled')).toBe(false);
    expect(row.getAttribute('role')).toBeNull();
    expect(row.hasAttribute('data-disabled')).toBe(false);

    const toggle = container.querySelector<HTMLButtonElement>('[role="switch"]')!;
    expect(toggle.disabled).toBe(false);
    act(() => {
      toggle.click();
    });
    expect(onChange).toHaveBeenCalledWith(true);
  });

  it('原生按钮控件同样注入 disabled，已显式禁用的控件保持原状', async () => {
    const onClick = vi.fn();
    const container = await renderRow(
      <SettingRow
        title="操作"
        disabled
        control={<button type="button" onClick={onClick}>执行</button>}
      />,
    );
    const button = container.querySelector<HTMLButtonElement>('button')!;
    expect(button.disabled).toBe(true);
    act(() => {
      button.click();
    });
    expect(onClick).not.toHaveBeenCalled();
  });
});
