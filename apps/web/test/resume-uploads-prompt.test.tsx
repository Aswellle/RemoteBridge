// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import React from 'react';
import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';

/**
 * 刷新后上传恢复面板的交互语义。
 *
 * 两条路径必须区分清楚：有 File System Access 句柄的上传可以「自动续传」
 * （权限在点击手势里申请），没有句柄的只能让用户重新选同一文件。恢复失败
 * 要给出具体原因，而不是静默吞掉。
 */

const { store, resume } = vi.hoisted(() => {
  const state = {
    sessionId: 's1' as string | null,
    pendingUploadIds: [] as string[],
    resumePersistedUpload: vi.fn(),
  };
  return { store: state, resume: state.resumePersistedUpload };
});

const persisted = vi.hoisted(() => ({
  loadPersistedUploads: vi.fn(),
  removePersistedUpload: vi.fn(),
  revision: { value: 0 },
  listeners: new Set<() => void>(),
}));

const handles = vi.hoisted(() => ({
  loadSourceHandle: vi.fn(),
  removeSourceHandle: vi.fn(),
  requestSourcePermission: vi.fn(),
}));

const toastError = vi.hoisted(() => vi.fn());

vi.mock('@/store/app-store', () => {
  const useAppStore = (selector?: (s: typeof store) => unknown) =>
    selector ? selector(store) : store;
  useAppStore.getState = () => store;
  return { useAppStore };
});

vi.mock('@/lib/upload-resume-store', () => ({
  loadPersistedUploads: persisted.loadPersistedUploads,
  removePersistedUpload: persisted.removePersistedUpload,
  getPersistedUploadsRevision: () => persisted.revision.value,
  subscribePersistedUploads: (listener: () => void) => {
    persisted.listeners.add(listener);
    return () => persisted.listeners.delete(listener);
  },
}));

vi.mock('@/lib/upload/source-handle-store', () => ({
  loadSourceHandle: handles.loadSourceHandle,
  removeSourceHandle: handles.removeSourceHandle,
  requestSourcePermission: handles.requestSourcePermission,
}));

vi.mock('sonner', () => ({ toast: { error: toastError } }));

import { ResumeUploadsPrompt } from '@/components/ResumeUploadsPrompt';

const RECORD = {
  uploadId: 'up-1',
  fileName: 'report.pdf',
  fileSize: 2048,
  mimeType: 'application/pdf',
  category: 'document' as const,
  digest: 'abc',
  sessionId: 's1',
  createdAt: Date.now(),
};

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

function render() {
  flushSync(() => {
    root.render(<ResumeUploadsPrompt />);
  });
}

/** 等 effect 里的异步句柄查询落地 */
async function settle() {
  await new Promise((resolve) => setTimeout(resolve, 0));
  render();
  await new Promise((resolve) => setTimeout(resolve, 0));
}

beforeEach(() => {
  store.sessionId = 's1';
  store.pendingUploadIds = [];
  resume.mockReset();
  toastError.mockReset();
  persisted.loadPersistedUploads.mockReturnValue([RECORD]);
  persisted.removePersistedUpload.mockReset();
  persisted.revision.value = 0;
  persisted.listeners.clear();
  handles.loadSourceHandle.mockResolvedValue(null);
  handles.removeSourceHandle.mockReset();
  handles.requestSourcePermission.mockReset();

  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  flushSync(() => root.unmount());
  container.remove();
  vi.restoreAllMocks();
});

describe('ResumeUploadsPrompt', () => {
  it('renders nothing when there is no pending upload', async () => {
    persisted.loadPersistedUploads.mockReturnValue([]);
    render();
    await settle();
    expect(container.textContent).toBe('');
  });

  it('offers only "选择文件继续" when no source handle was persisted', async () => {
    render();
    await settle();

    expect(container.textContent).toContain('report.pdf');
    expect(container.textContent).toContain('选择文件继续');
    // 没有句柄就不该出现自动续传入口——点了也无从读取文件
    expect(container.textContent).not.toContain('自动续传');
  });

  it('offers "自动续传" when a source handle exists', async () => {
    handles.loadSourceHandle.mockResolvedValue({
      uploadId: 'up-1',
      fileName: 'report.pdf',
      fileSize: 2048,
      handle: { getFile: async () => new File([], 'report.pdf') },
      updatedAt: Date.now(),
    });
    render();
    await settle();

    expect(container.textContent).toContain('自动续传');
  });

  it('reports why an automatic resume failed instead of failing silently', async () => {
    const file = new File([new Uint8Array(2048)], 'report.pdf');
    handles.loadSourceHandle.mockResolvedValue({
      uploadId: 'up-1',
      fileName: 'report.pdf',
      fileSize: 2048,
      handle: { getFile: async () => file },
      updatedAt: Date.now(),
    });
    handles.requestSourcePermission.mockResolvedValue(true);
    resume.mockReturnValue({ ok: false, reason: '该上传正在恢复中' });

    render();
    await settle();

    const button = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('自动续传'),
    );
    expect(button).toBeTruthy();
    flushSync(() => button!.click());
    await settle();

    expect(toastError).toHaveBeenCalledWith('无法恢复上传', {
      description: '该上传正在恢复中',
    });
  });

  it('hides records that automatic resume already took over', async () => {
    // onopen 的 restoreUploadSources 拿到句柄后会把它放进在途集合；
    // 此时面板不该再提示用户手动选择文件。
    store.pendingUploadIds = ['up-1'];
    render();
    await settle();

    expect(container.textContent).not.toContain('等待恢复');
  });

  it('disappears when the persisted record is removed elsewhere', async () => {
    // 上传完成后 removePersistedUpload 会删掉记录；面板若只按挂载时的快照渲染，
    // 就会在文件已经送达后仍然提示「等待恢复」。
    render();
    await settle();
    expect(container.textContent).toContain('等待恢复');

    persisted.loadPersistedUploads.mockReturnValue([]);
    flushSync(() => {
      persisted.revision.value += 1;
      for (const listener of persisted.listeners) listener();
    });
    await settle();

    expect(container.textContent).not.toContain('等待恢复');
  });

  it('drops the record from the list and storage when dismissed', async () => {
    render();
    await settle();

    const dismiss = container.querySelector('button[aria-label="忽略 report.pdf"]');
    expect(dismiss).toBeTruthy();
    flushSync(() => (dismiss as HTMLButtonElement).click());
    await settle();

    expect(persisted.removePersistedUpload).toHaveBeenCalledWith('up-1');
    expect(handles.removeSourceHandle).toHaveBeenCalledWith('up-1');
    expect(container.textContent).not.toContain('report.pdf');
  });
});
