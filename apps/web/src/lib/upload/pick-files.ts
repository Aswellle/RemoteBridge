/**
 * 打开系统文件选择器，尽量返回带 File System Access 句柄的文件，
 * 以便页面刷新后自动续传。环境不支持时由调用方退回隐藏 input。
 */
type ShowOpenFilePicker = (options?: {
  multiple?: boolean;
}) => Promise<Array<{ getFile(): Promise<File> }>>;

export type PickUploadFilesResult =
  | { status: 'picked'; files: File[] }
  | { status: 'cancelled' }
  | { status: 'unsupported' };

export async function pickUploadFiles(): Promise<PickUploadFilesResult> {
  const picker = (window as unknown as { showOpenFilePicker?: ShowOpenFilePicker }).showOpenFilePicker;
  if (typeof picker !== 'function') return { status: 'unsupported' };

  try {
    const handles = await picker.call(window, { multiple: true });
    const files = await Promise.all(
      handles.map(async (handle) => {
        const file = await handle.getFile();
        try {
          Object.defineProperty(file, 'handle', { value: handle, configurable: true });
        } catch {
          // 部分环境 File 不可扩展；没有句柄时退回「刷新后重选文件」的流程
        }
        return file;
      }),
    );
    // 用户没选任何文件：与取消等价，避免打开一个空的确认框
    return files.length > 0 ? { status: 'picked', files } : { status: 'cancelled' };
  } catch (err) {
    // AbortError = 用户取消；其它错误（不支持/无权限）按不支持处理，交给隐藏 input
    if ((err as { name?: string } | null)?.name === 'AbortError') return { status: 'cancelled' };
    return { status: 'unsupported' };
  }
}
