// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from 'vitest';
import { pickUploadFiles } from '@/lib/upload/pick-files';

/**
 * `pickUploadFiles` 只读 `window.showOpenFilePicker`，这里按分支逐一模拟：
 * 不支持、用户取消、正常选中（含句柄挂载）、选空。
 */
function installPicker(impl: unknown): void {
  Object.defineProperty(window, 'showOpenFilePicker', {
    value: impl,
    configurable: true,
    writable: true,
  });
}

describe('pickUploadFiles', () => {
  afterEach(() => {
    delete (window as unknown as { showOpenFilePicker?: unknown }).showOpenFilePicker;
  });

  it('环境不提供 File System Access 时返回 unsupported', async () => {
    await expect(pickUploadFiles()).resolves.toEqual({ status: 'unsupported' });
  });

  it('用户取消选择时返回 cancelled', async () => {
    installPicker(() => Promise.reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
    await expect(pickUploadFiles()).resolves.toEqual({ status: 'cancelled' });
  });

  it('其它错误按不支持处理，交给隐藏 input 兜底', async () => {
    installPicker(() => Promise.reject(new Error('SecurityError')));
    await expect(pickUploadFiles()).resolves.toEqual({ status: 'unsupported' });
  });

  it('选中文件时返回文件并把句柄挂到 File 上', async () => {
    const file = new File(['hello'], 'report.txt', { type: 'text/plain' });
    const handle = { getFile: () => Promise.resolve(file) };
    installPicker(() => Promise.resolve([handle]));

    const result = await pickUploadFiles();
    expect(result.status).toBe('picked');
    if (result.status !== 'picked') return;
    expect(result.files).toEqual([file]);
    // 句柄用于页面刷新后自动续传
    expect((result.files[0] as File & { handle?: unknown }).handle).toBe(handle);
  });

  it('选中列表为空时与取消等价，不打开空确认框', async () => {
    installPicker(() => Promise.resolve([]));
    await expect(pickUploadFiles()).resolves.toEqual({ status: 'cancelled' });
  });
});
