import type { EventEmitter } from 'node:events';

/**
 * 等待 HTTP 响应流的 drain 事件，同时监听 close/error。
 *
 * 只在 `write()` 返回 false（内核缓冲区已满）时调用。若客户端在等待 drain
 * 期间断开，close/error 必须同样结束等待，否则调用方的 Promise 会一直悬挂，
 * 占住文件隧道并发槽位与传输记录。
 */
export function waitForDrainOrClose(stream: EventEmitter): Promise<void> {
  return new Promise((resolve) => {
    const onDone = () => {
      stream.removeListener('drain', onDone);
      stream.removeListener('close', onDone);
      stream.removeListener('error', onDone);
      resolve();
    };

    stream.once('drain', onDone);
    stream.once('close', onDone);
    stream.once('error', onDone);
  });
}
