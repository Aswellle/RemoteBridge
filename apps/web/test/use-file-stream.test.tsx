import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { StrictMode, useEffect } from 'react';
import { renderHook, waitFor, act } from '@testing-library/react';
import { useFileStream } from '../src/hooks/useFileStream';
import { useAppStore } from '../src/store/app-store';

/**
 * `/preview` 整份下载回退路径的回归测试。
 *
 * React StrictMode 会在挂载后立刻卸载再挂载：第一次 effect 发起的请求被
 * 卸载清理里的 `abort()` 打断，第二次 effect 必须能重新发起。若「在途」
 * 记录只增不删，第二次调用会被当成重复请求挡掉，预览页就永久停在空白——
 * 这正是窗口化之前 `/preview` 文本预览在开发模式下的真实表现。
 */

const FILE_PATH = '/share/big.txt';

function okResponse(bytes: number, contentType = 'text/plain'): Response {
  return {
    ok: true,
    status: 200,
    headers: {
      get: (name: string) =>
        name.toLowerCase() === 'content-type' ? contentType
          : name.toLowerCase() === 'content-length' ? String(bytes)
            : null,
    },
    body: {
      getReader: () => {
        let sent = false;
        return {
          read: async () => {
            if (sent) return { done: true, value: undefined };
            sent = true;
            return { done: false, value: new Uint8Array(bytes) };
          },
          cancel: async () => {},
        };
      },
    },
  } as unknown as Response;
}

/** 一次 fetch 调用：会响应 AbortSignal，模拟真实网络行为 */
function abortableFetch(bytes: number) {
  return vi.fn(
    (_url: string, init?: RequestInit) =>
      new Promise<Response>((resolve, reject) => {
        const signal = init?.signal;
        if (signal?.aborted) {
          reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
          return;
        }
        // 微任务后再完成，留出「effect 刚发起就被卸载」的窗口
        const timer = setTimeout(() => resolve(okResponse(bytes)), 0);
        signal?.addEventListener('abort', () => {
          clearTimeout(timer);
          reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
        });
      }),
  );
}

/**
 * 复现预览页的调用方式：`fetchFile` 在 effect 里发起，
 * StrictMode 的双重 effect 会先中止第一次请求再发第二次。
 */
function useAutoFetch() {
  const stream = useFileStream(FILE_PATH);
  useEffect(() => {
    void stream.fetchFile();
  }, [stream.fetchFile]);
  return stream;
}

beforeEach(() => {
  useAppStore.setState({ sessionId: 'session-1' });
  vi.stubGlobal('URL', {
    ...URL,
    createObjectURL: vi.fn(() => 'blob:mock'),
    revokeObjectURL: vi.fn(),
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  useAppStore.setState({ sessionId: null });
});

describe('useFileStream', () => {
  it('retries after the StrictMode mount/unmount cycle aborts the first request', async () => {
    const fetchMock = abortableFetch(4);
    vi.stubGlobal('fetch', fetchMock);

    const { result } = renderHook(() => useAutoFetch(), {
      wrapper: StrictMode,
    });

    // 第一次请求被 StrictMode 的卸载清理中止，第二次必须照常完成
    await waitFor(() => {
      expect(result.current.blobUrl).toBe('blob:mock');
    });
    expect(result.current.error).toBeNull();
    expect(fetchMock).toHaveBeenCalled();
  });

  it('does not issue a second request while one is genuinely in flight', async () => {
    let release: (() => void) | undefined;
    const fetchMock = vi.fn(
      () =>
        new Promise<Response>((resolve) => {
          release = () => resolve(okResponse(4));
        }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const { result } = renderHook(() => useFileStream(FILE_PATH));

    let first: Promise<void> | undefined;
    act(() => {
      first = result.current.fetchFile();
    });
    // 第一次请求还没结束，重复调用应被去重挡掉
    await act(async () => {
      await result.current.fetchFile();
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    release!();
    await act(async () => {
      await first;
    });
    await waitFor(() => expect(result.current.blobUrl).toBe('blob:mock'));
  });

  it('reports the error message when the proxy fails', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: false,
        status: 502,
        headers: { get: () => null },
        json: async () => ({ error: { message: '主机离线' } }),
      } as unknown as Response),
    );

    const { result } = renderHook(() => useFileStream(FILE_PATH));
    await act(async () => {
      await result.current.fetchFile();
    });

    await waitFor(() => expect(result.current.error).toBe('主机离线'));
    expect(result.current.blobUrl).toBeNull();
  });
});
