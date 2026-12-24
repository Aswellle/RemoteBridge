/**
 * 把拖拽投放的数据转成可上传的文件列表。
 *
 * 浏览器会把拖入的文件夹也放进 `DataTransfer.files`（通常是 0 字节的伪条目），
 * 文件夹无法通过单文件上传传递给 Host，因此有目录项时只保留真正的文件项。
 * 不支持 `webkitGetAsEntry` 的环境直接退回 `files`，由后续流程处理。
 */
export function filesFromDataTransfer(dataTransfer: DataTransfer): File[] {
  const items = Array.from(dataTransfer.items ?? []);
  const entries = items.map((item) =>
    typeof item.webkitGetAsEntry === 'function' ? item.webkitGetAsEntry() : null,
  );
  if (!entries.some((entry) => entry?.isDirectory)) {
    return Array.from(dataTransfer.files);
  }
  return items
    .filter((_, index) => !entries[index]?.isDirectory)
    .map((item) => item.getAsFile())
    .filter((file): file is File => file !== null);
}
