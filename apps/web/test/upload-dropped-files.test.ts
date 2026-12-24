// @vitest-environment happy-dom
import { describe, expect, it } from 'vitest';
import { filesFromDataTransfer } from '@/lib/upload/dropped-files';

/**
 * DataTransfer 在 happy-dom 中不完整，这里只模拟拖拽处理实际读取的字段：
 * `items`（webkitGetAsEntry / getAsFile）与 `files`。
 */
interface StubItem {
  file: File | null;
  isDirectory?: boolean;
  /** false 表示环境不提供 webkitGetAsEntry */
  withEntryApi?: boolean;
}

function makeDataTransfer(files: File[], items?: StubItem[]): DataTransfer {
  return {
    files,
    items: (items ?? []).map((item) => ({
      ...(item.withEntryApi === false
        ? {}
        : { webkitGetAsEntry: () => ({ isDirectory: item.isDirectory ?? false }) }),
      getAsFile: () => item.file,
    })),
  } as unknown as DataTransfer;
}

describe('filesFromDataTransfer', () => {
  it('没有目录项时直接返回 DataTransfer.files', () => {
    const file = new File(['a'], 'a.txt', { type: 'text/plain' });
    const dataTransfer = makeDataTransfer([file], [{ file }]);
    expect(filesFromDataTransfer(dataTransfer)).toEqual([file]);
  });

  it('拖入文件夹时只保留真正的文件项', () => {
    const file = new File(['hello'], 'report.pdf', { type: 'application/pdf' });
    const dataTransfer = makeDataTransfer([file], [
      { file: null, isDirectory: true },
      { file },
    ]);
    expect(filesFromDataTransfer(dataTransfer)).toEqual([file]);
  });

  it('环境不提供 webkitGetAsEntry 时退回 files', () => {
    const file = new File(['a'], 'a.txt', { type: 'text/plain' });
    const dataTransfer = makeDataTransfer([file], [{ file, withEntryApi: false }]);
    expect(filesFromDataTransfer(dataTransfer)).toEqual([file]);
  });
});
