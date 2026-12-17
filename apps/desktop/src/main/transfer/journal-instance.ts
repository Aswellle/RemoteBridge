/**
 * 进程级 TransferJournal 单例。
 *
 * 延迟到首次使用再建表，避免模块加载顺序影响 `initDatabase()`。
 * 数据库不可用（测试替身、初始化失败）时返回 null，调用方跳过 Journal
 * 记账但不影响上传本身 —— Journal 只提供跨进程恢复点，不是写入前提。
 */
import type { TransferJournal } from './journal';
import { TransferJournal as Journal } from './journal';
import { getSqlite } from '../db/client';
import log from '../logger';

let instance: TransferJournal | null = null;
let unavailable = false;

export function getTransferJournal(): TransferJournal | null {
  if (instance) return instance;
  if (unavailable) return null;
  try {
    instance = new Journal(getSqlite());
    return instance;
  } catch (err) {
    unavailable = true;
    log.warn('传输 Journal 不可用，跳过持久化恢复点:', err);
    return null;
  }
}

/** 测试用：替换或重置单例 */
export function setTransferJournalForTests(journal: TransferJournal | null): void {
  instance = journal;
  unavailable = journal === null ? unavailable : false;
}
