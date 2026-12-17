/**
 * 本地 Relay opt-in 迁移（纯函数，不依赖 Electron）
 *
 * 旧版本在首次启动与版本变化时会无条件自动启动本地 Relay（即使
 * localRelayAutoStart 为 false）。改为显式 opt-in 后，为了避免升级用户
 * 实际使用的回环 Relay 突然不再启动，对已经完成首次启动且连接配置为
 * local（回环地址）的用户一次性写入 localRelayAutoStart = true。
 *
 * - 全新安装（firstLaunchDone=false）不迁移，保持默认不自动启动；
 * - 配置了非回环 Relay 的用户不迁移，连接地址保持不变；
 * - 迁移只执行一次（LOCAL_RELAY_OPT_IN_MIGRATION_VERSION）。
 */

export const LOCAL_RELAY_OPT_IN_MIGRATION_VERSION = 1;

export interface LocalRelayMigrationInput {
  migrationVersion: number;
  firstLaunchDone: boolean;
  connectionMode: string;
  localRelayAutoStart: boolean;
}

export interface LocalRelayMigrationResult {
  /** 是否由迁移写入了 autoStart（原本为 false 的旧本机用户） */
  migrated: boolean;
  autoStart: boolean;
  migrationVersion: number;
}

export function planLocalRelayOptInMigration(
  input: LocalRelayMigrationInput,
): LocalRelayMigrationResult {
  if (input.migrationVersion >= LOCAL_RELAY_OPT_IN_MIGRATION_VERSION) {
    return {
      migrated: false,
      autoStart: input.localRelayAutoStart,
      migrationVersion: input.migrationVersion,
    };
  }

  const legacyLocalUser = input.firstLaunchDone && input.connectionMode === 'local';
  const autoStart = input.localRelayAutoStart || legacyLocalUser;
  return {
    migrated: legacyLocalUser && !input.localRelayAutoStart,
    autoStart,
    migrationVersion: LOCAL_RELAY_OPT_IN_MIGRATION_VERSION,
  };
}
