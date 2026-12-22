// @vitest-environment happy-dom
/**
 * Desktop 共享目录页任务导向测试（RB-UX-016）。
 *
 * 覆盖验收判据：
 * - 目录行以别名/目录名为主标题、实际路径为次级信息，权限可读（只读 / 允许下载）；
 * - 权限保存失败时保留原权限并显示原因，成功后有明确反馈；
 * - 别名编辑 Enter 保存 / Escape 取消，保存失败保留草稿与错误提示；
 * - 单个移除与清空全部使用页内确认且区分主次，不再调用 window.confirm；
 * - 空状态给出单一主 CTA 与权限范围说明；添加失败可见。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import App from '../src/renderer/App';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

interface MockDir {
  id: number;
  path: string;
  label: string;
  permission: 'readonly' | 'download';
}

const INITIAL_DIRS: MockDir[] = [
  { id: 1, path: 'D:\\Projects\\docs', label: '团队文档', permission: 'download' },
  { id: 2, path: '/home/user/photos', label: '', permission: 'readonly' },
];

describe('Desktop 共享目录页', () => {
  let root: Root | null = null;
  let host: HTMLDivElement | null = null;
  let listeners: Map<string, (data: any) => void>;
  let writeText: ReturnType<typeof vi.fn>;
  let confirmSpy: ReturnType<typeof vi.fn>;

  const electronAPI = {
    isFirstLaunch: vi.fn(),
    markFirstLaunchDone: vi.fn(),
    localRelayGetState: vi.fn(),
    getSystemInfo: vi.fn(),
    getSettings: vi.fn(),
    getRelayStatus: vi.fn(),
    listClients: vi.fn(),
    listDirectories: vi.fn(),
    selectDirectory: vi.fn(),
    addDirectory: vi.fn(),
    removeDirectory: vi.fn(),
    updatePermission: vi.fn(),
    saveAlias: vi.fn(),
    clearAllDirectories: vi.fn(),
    getRelayServerInfo: vi.fn(),
    getUpdateStatus: vi.fn(),
    onUpdateStatus: vi.fn(),
    getRelayLatency: vi.fn(),
    onConnectionStatus: vi.fn(),
    onClientJoined: vi.fn(),
    onNewMessage: vi.fn(),
    removeAllListeners: vi.fn(),
    registerHost: vi.fn(),
    disconnectRelay: vi.fn(),
    generatePin: vi.fn(),
    getMessageHistory: vi.fn(),
    sendMessage: vi.fn(),
  };

  beforeEach(() => {
    listeners = new Map();
    writeText = vi.fn().mockResolvedValue(undefined);
    confirmSpy = vi.fn(() => true);
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    });
    Object.defineProperty(window, 'confirm', {
      value: confirmSpy,
      configurable: true,
    });

    electronAPI.isFirstLaunch.mockResolvedValue(false);
    electronAPI.markFirstLaunchDone.mockResolvedValue(undefined);
    electronAPI.localRelayGetState.mockResolvedValue({ status: 'stopped' });
    electronAPI.getSystemInfo.mockResolvedValue({
      hostname: 'DESKTOP-TEST',
      platform: 'win32',
      arch: 'x64',
      osVersion: 'Windows 11',
      appVersion: '2.2.0',
    });
    electronAPI.getSettings.mockResolvedValue({ theme: 'dark' });
    electronAPI.getRelayStatus.mockResolvedValue({ connected: false });
    electronAPI.listClients.mockResolvedValue([]);
    electronAPI.listDirectories.mockResolvedValue(INITIAL_DIRS.map((d) => ({ ...d })));
    electronAPI.selectDirectory.mockResolvedValue(null);
    electronAPI.addDirectory.mockResolvedValue({ success: true });
    electronAPI.removeDirectory.mockResolvedValue({ success: true });
    electronAPI.updatePermission.mockResolvedValue({ success: true });
    electronAPI.saveAlias.mockResolvedValue({ success: true });
    electronAPI.clearAllDirectories.mockResolvedValue({ success: true });
    electronAPI.getRelayServerInfo.mockResolvedValue({ reachable: true, version: '1.1.0' });
    electronAPI.getUpdateStatus.mockResolvedValue({ state: 'idle' });
    electronAPI.getRelayLatency.mockResolvedValue(12);
    electronAPI.registerHost.mockResolvedValue({ success: true });
    electronAPI.disconnectRelay.mockResolvedValue(undefined);
    electronAPI.generatePin.mockResolvedValue({ success: false, error: '尚未配置' });
    electronAPI.getMessageHistory.mockResolvedValue([]);
    electronAPI.sendMessage.mockResolvedValue({ success: true });
    electronAPI.onConnectionStatus.mockImplementation((cb: (data: any) => void) => {
      listeners.set('event:connection-status', cb);
      return () => {};
    });
    electronAPI.onClientJoined.mockImplementation((cb: (data: any) => void) => {
      listeners.set('event:client-joined', cb);
      return () => {};
    });
    electronAPI.onNewMessage.mockImplementation((cb: (data: any) => void) => {
      listeners.set('event:new-message', cb);
      return () => {};
    });
    electronAPI.removeAllListeners.mockImplementation((channel: string) => {
      listeners.delete(channel);
    });

    (window as unknown as { electronAPI: unknown }).electronAPI = electronAPI;
  });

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

  async function settle(rounds = 5): Promise<void> {
    for (let i = 0; i < rounds; i++) {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
    }
  }

  async function renderDirs(): Promise<HTMLDivElement> {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    await act(async () => {
      root!.render(<App />);
    });
    await settle();
    const nav = host.querySelector('nav');
    if (!nav) throw new Error('nav missing');
    const dirsButton = Array.from(nav.querySelectorAll<HTMLButtonElement>('button'))
      .find((b) => b.textContent?.includes('共享目录'));
    if (!dirsButton) throw new Error('共享目录 nav button missing');
    await act(async () => {
      dirsButton.click();
    });
    await settle();
    return host;
  }

  function buttonByText(container: HTMLElement, text: string): HTMLButtonElement {
    const button = Array.from(container.querySelectorAll<HTMLButtonElement>('button'))
      .find((b) => b.textContent?.includes(text));
    if (!button) throw new Error(`button not found: ${text}`);
    return button;
  }

  function buttonByLabel(container: HTMLElement, label: string): HTMLButtonElement {
    const button = container.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
    if (!button) throw new Error(`button not found by label: ${label}`);
    return button;
  }

  function rowFor(container: HTMLElement, name: string): HTMLElement {
    const title = Array.from(container.querySelectorAll<HTMLElement>('p'))
      .find((p) => p.textContent === name);
    if (!title) throw new Error(`row title not found: ${name}`);
    const row = title.closest('.bg-surface-raised');
    if (!row) throw new Error(`row container not found: ${name}`);
    return row as HTMLElement;
  }

  async function click(el: HTMLElement): Promise<void> {
    await act(async () => {
      el.click();
    });
    await settle();
  }

  async function changeSelect(select: HTMLSelectElement, value: string): Promise<void> {
    await act(async () => {
      select.value = value;
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await settle();
  }

  async function typeInto(input: HTMLInputElement, value: string): Promise<void> {
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
      setter?.call(input, value);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await settle(2);
  }

  async function pressKey(el: HTMLElement, key: string): Promise<void> {
    await act(async () => {
      el.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
    });
    await settle();
  }

  it('空状态提供单一主 CTA 与权限说明，添加失败可见，成功刷新目录', async () => {
    electronAPI.listDirectories.mockResolvedValue([]);
    const container = await renderDirs();

    const header = container.querySelector('header');
    expect(header?.textContent).toContain('共享目录');
    expect(header?.textContent).toContain('只读权限可浏览与预览');
    // 空状态下页头不重复出现添加按钮，主操作只在空状态里出现一次
    expect(header?.querySelector('button')).toBeNull();
    expect(container.textContent).toContain('尚未添加共享目录');
    expect(container.textContent).toContain('只读权限仅可浏览与预览，允许下载权限可下载原文件');
    expect(container.querySelector('.animate-bounce')).toBeNull();

    // 选择目录被取消：不调用 addDirectory、不产生错误
    await click(buttonByText(container, '添加共享目录'));
    expect(electronAPI.selectDirectory).toHaveBeenCalledTimes(1);
    expect(electronAPI.addDirectory).not.toHaveBeenCalled();
    expect(container.querySelector('[role="alert"]')).toBeNull();

    // 添加失败：显示原因，列表保持空状态
    electronAPI.selectDirectory.mockResolvedValue('C:\\Windows');
    electronAPI.addDirectory.mockResolvedValue({ success: false, error: '不能添加系统保护目录' });
    await click(buttonByText(container, '添加共享目录'));
    expect(electronAPI.addDirectory).toHaveBeenCalledWith('C:\\Windows');
    const alert = container.querySelector('[role="alert"]');
    expect(alert?.textContent).toContain('添加目录失败：不能添加系统保护目录');
    expect(container.textContent).toContain('尚未添加共享目录');

    // 添加成功：刷新列表并进入非空布局
    electronAPI.selectDirectory.mockResolvedValue('D:\\Shared\\notes');
    electronAPI.addDirectory.mockResolvedValue({ success: true });
    electronAPI.listDirectories.mockResolvedValue([
      { id: 9, path: 'D:\\Shared\\notes', label: '笔记', permission: 'readonly' },
    ]);
    await click(buttonByText(container, '添加共享目录'));
    expect(container.textContent).toContain('笔记');
    expect(container.textContent).toContain('D:\\Shared\\notes');
    expect(container.textContent).toContain('已添加共享目录');
    expect(container.querySelector('header button')).toBeTruthy();
  });

  it('目录行以别名为主、路径为次并展示可读权限与复制路径', async () => {
    const container = await renderDirs();

    const first = rowFor(container, '团队文档');
    expect(first.textContent).toContain('D:\\Projects\\docs');
    expect(first.textContent).toContain('允许下载');
    const firstSelect = first.querySelector('select') as HTMLSelectElement;
    expect(firstSelect.value).toBe('download');
    expect(firstSelect.getAttribute('aria-label')).toBe('更改「团队文档」的远端权限');

    // 未设置别名时用路径最后一段做标题
    const second = rowFor(container, 'photos');
    expect(second.textContent).toContain('/home/user/photos');
    expect(second.textContent).toContain('只读');
    expect((second.querySelector('select') as HTMLSelectElement).value).toBe('readonly');

    // 路径可复制并有反馈
    await click(buttonByLabel(second, '复制「photos」的完整路径'));
    expect(writeText).toHaveBeenCalledWith('/home/user/photos');
    expect(container.textContent).toContain('目录路径已复制');
  });

  it('权限保存失败保留原权限并提示原因，成功刷新并反馈', async () => {
    const container = await renderDirs();
    const row = rowFor(container, '团队文档');
    const select = row.querySelector('select') as HTMLSelectElement;

    electronAPI.updatePermission.mockResolvedValueOnce({ success: false, error: '权限值不合法' });
    await changeSelect(select, 'readonly');
    expect(electronAPI.updatePermission).toHaveBeenCalledWith(1, 'readonly');
    expect(row.textContent).toContain('「团队文档」权限保存失败：权限值不合法');
    // 失败后不刷新列表，选择框回到主进程中的真实权限
    expect((rowFor(container, '团队文档').querySelector('select') as HTMLSelectElement).value).toBe('download');

    electronAPI.updatePermission.mockResolvedValueOnce({ success: true });
    electronAPI.listDirectories.mockResolvedValue([
      { ...INITIAL_DIRS[0], permission: 'readonly' },
      { ...INITIAL_DIRS[1] },
    ]);
    await changeSelect(rowFor(container, '团队文档').querySelector('select') as HTMLSelectElement, 'readonly');
    expect((rowFor(container, '团队文档').querySelector('select') as HTMLSelectElement).value).toBe('readonly');
    expect(rowFor(container, '团队文档').textContent).toContain('只读');
    expect(container.textContent).toContain('目录权限已更新');
    expect(rowFor(container, '团队文档').textContent).not.toContain('权限保存失败');
  });

  it('别名编辑：Enter 保存、Escape 取消，保存失败保留草稿与错误提示', async () => {
    const container = await renderDirs();
    await click(buttonByLabel(container, '编辑「团队文档」的别名'));

    let input = container.querySelector<HTMLInputElement>('input[aria-label="「团队文档」的别名"]');
    expect(input).toBeTruthy();
    expect(input!.value).toBe('团队文档');

    // 保存失败：草稿保留、编辑态不退出、错误可见
    await typeInto(input!, '项目资料');
    electronAPI.saveAlias.mockResolvedValueOnce({ success: false, error: '数据库忙' });
    await click(buttonByLabel(container, '保存别名'));
    expect(electronAPI.saveAlias).toHaveBeenCalledWith(1, '项目资料');
    input = container.querySelector<HTMLInputElement>('input[aria-label="「团队文档」的别名"]');
    expect(input).toBeTruthy();
    expect(input!.value).toBe('项目资料');
    expect(rowFor(container, '团队文档').textContent).toContain('保存别名失败：数据库忙');

    // 继续编辑后按 Enter 保存成功：标题更新、编辑态关闭
    electronAPI.saveAlias.mockResolvedValueOnce({ success: true });
    await typeInto(input!, '项目资料库');
    await pressKey(input!, 'Enter');
    expect(electronAPI.saveAlias).toHaveBeenLastCalledWith(1, '项目资料库');
    expect(container.querySelector('input[aria-label]')).toBeNull();
    expect(rowFor(container, '项目资料库').textContent).toContain('D:\\Projects\\docs');
    expect(container.textContent).toContain('别名已保存');

    // Escape 取消不触发保存
    const before = electronAPI.saveAlias.mock.calls.length;
    await click(buttonByLabel(container, '编辑「项目资料库」的别名'));
    const cancelInput = container.querySelector<HTMLInputElement>('input[aria-label="「项目资料库」的别名"]')!;
    await typeInto(cancelInput, '不应保存');
    await pressKey(cancelInput, 'Escape');
    expect(container.querySelector('input[aria-label]')).toBeNull();
    expect(electronAPI.saveAlias.mock.calls.length).toBe(before);
    expect(rowFor(container, '项目资料库')).toBeTruthy();
  });

  it('单个移除先页内确认并解释影响，取消/Escape 不删除，失败提示、成功刷新', async () => {
    const container = await renderDirs();
    const trigger = buttonByLabel(container, '移除「团队文档」');
    await click(trigger);

    expect(confirmSpy).not.toHaveBeenCalled();
    const group = container.querySelector('[role="group"][aria-label="确认移除「团队文档」"]');
    expect(group?.textContent).toContain('远端设备下一次访问将无法继续读取该目录');
    expect(buttonByText(container, '确认移除')).toBeTruthy();

    // 取消：关闭确认区、不调用主进程，焦点回到触发按钮
    await click(buttonByText(container, '取消'));
    expect(container.querySelector('[aria-label="确认移除「团队文档」"]')).toBeNull();
    expect(electronAPI.removeDirectory).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(buttonByLabel(container, '移除「团队文档」'));

    // Escape 同样取消
    await click(buttonByLabel(container, '移除「团队文档」'));
    await pressKey(container.querySelector('[role="group"][aria-label="确认移除「团队文档」"]') as HTMLElement, 'Escape');
    expect(container.querySelector('[aria-label="确认移除「团队文档」"]')).toBeNull();
    expect(electronAPI.removeDirectory).not.toHaveBeenCalled();

    // 失败：保留目录与确认区并显示行内错误
    electronAPI.removeDirectory.mockResolvedValueOnce({ success: false });
    await click(buttonByLabel(container, '移除「团队文档」'));
    await click(buttonByText(container, '确认移除'));
    expect(electronAPI.removeDirectory).toHaveBeenCalledWith(1);
    expect(rowFor(container, '团队文档').textContent).toContain('移除「团队文档」失败，请重试。');
    expect(container.querySelector('[aria-label="确认移除「团队文档」"]')).toBeTruthy();

    // 成功：刷新列表、关闭确认区、成功提示
    electronAPI.removeDirectory.mockResolvedValueOnce({ success: true });
    electronAPI.listDirectories.mockResolvedValue([{ ...INITIAL_DIRS[1] }]);
    await click(buttonByText(container, '确认移除'));
    expect(Array.from(container.querySelectorAll('p')).some((p) => p.textContent === '团队文档')).toBe(false);
    expect(container.textContent).toContain('已移除共享目录「团队文档」');
    expect(container.querySelector('[aria-label="确认移除「团队文档」"]')).toBeNull();
  });

  it('清空全部位于独立危险区，需二次确认，取消/Escape 不执行，失败可见、成功回到空状态', async () => {
    const container = await renderDirs();

    // 危险操作不在页头与添加按钮同权重并列
    const header = container.querySelector('header') as HTMLElement;
    expect(header.textContent).not.toContain('清空');
    const danger = container.querySelector('section[aria-labelledby="dirs-danger-zone-heading"]') as HTMLElement;
    expect(danger).toBeTruthy();
    expect(danger.textContent).toContain('危险操作');
    expect(danger.textContent).toContain('清空全部共享目录后，远端设备将无法再访问这些目录');

    await click(buttonByText(danger, '清空全部目录'));
    expect(confirmSpy).not.toHaveBeenCalled();
    let group = container.querySelector('[role="group"][aria-label="确认清空全部共享目录"]') as HTMLElement;
    expect(group.textContent).toContain('确认清空全部 2 个共享目录？');
    expect(electronAPI.clearAllDirectories).not.toHaveBeenCalled();

    // 取消：恢复触发按钮并把焦点送回
    await click(buttonByText(group, '取消'));
    expect(container.querySelector('[aria-label="确认清空全部共享目录"]')).toBeNull();
    expect(electronAPI.clearAllDirectories).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(buttonByText(danger, '清空全部目录'));

    // Escape 取消
    await click(buttonByText(danger, '清空全部目录'));
    group = container.querySelector('[role="group"][aria-label="确认清空全部共享目录"]') as HTMLElement;
    await pressKey(group, 'Escape');
    expect(container.querySelector('[aria-label="确认清空全部共享目录"]')).toBeNull();
    expect(electronAPI.clearAllDirectories).not.toHaveBeenCalled();

    // 失败：页面级错误可见，目录保留
    electronAPI.clearAllDirectories.mockResolvedValueOnce({ success: false });
    await click(buttonByText(danger, '清空全部目录'));
    group = container.querySelector('[role="group"][aria-label="确认清空全部共享目录"]') as HTMLElement;
    await click(buttonByText(group, '确认清空全部目录'));
    expect(electronAPI.clearAllDirectories).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('清空共享目录失败，请重试。');
    expect(container.textContent).toContain('团队文档');

    // 成功：清空目录、进入空状态、出现提示
    electronAPI.clearAllDirectories.mockResolvedValueOnce({ success: true });
    group = container.querySelector('[role="group"][aria-label="确认清空全部共享目录"]') as HTMLElement;
    await click(buttonByText(group, '确认清空全部目录'));
    expect(container.textContent).toContain('尚未添加共享目录');
    expect(container.textContent).toContain('已清空全部共享目录');
    expect(container.querySelector('section[aria-labelledby="dirs-danger-zone-heading"]')).toBeNull();
  });
});
