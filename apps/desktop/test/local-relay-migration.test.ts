import { describe, it, expect } from 'vitest';
import {
  LOCAL_RELAY_OPT_IN_MIGRATION_VERSION,
  planLocalRelayOptInMigration,
} from '../src/main/config/local-relay-migration';

describe('planLocalRelayOptInMigration', () => {
  it('keeps fresh installs without auto-start', () => {
    const result = planLocalRelayOptInMigration({
      migrationVersion: 0,
      firstLaunchDone: false,
      connectionMode: 'local',
      localRelayAutoStart: false,
    });

    expect(result.autoStart).toBe(false);
    expect(result.migrated).toBe(false);
    expect(result.migrationVersion).toBe(LOCAL_RELAY_OPT_IN_MIGRATION_VERSION);
  });

  it('preserves auto-start intent for existing local-mode users', () => {
    const result = planLocalRelayOptInMigration({
      migrationVersion: 0,
      firstLaunchDone: true,
      connectionMode: 'local',
      localRelayAutoStart: false,
    });

    expect(result.autoStart).toBe(true);
    expect(result.migrated).toBe(true);
  });

  it('does not alter users on a non-loopback relay', () => {
    const result = planLocalRelayOptInMigration({
      migrationVersion: 0,
      firstLaunchDone: true,
      connectionMode: 'custom',
      localRelayAutoStart: false,
    });

    expect(result.autoStart).toBe(false);
    expect(result.migrated).toBe(false);
  });

  it('keeps an explicitly enabled auto-start', () => {
    const result = planLocalRelayOptInMigration({
      migrationVersion: 0,
      firstLaunchDone: true,
      connectionMode: 'custom',
      localRelayAutoStart: true,
    });

    expect(result.autoStart).toBe(true);
    expect(result.migrated).toBe(false);
  });

  it('is a no-op once the migration version is reached', () => {
    const result = planLocalRelayOptInMigration({
      migrationVersion: LOCAL_RELAY_OPT_IN_MIGRATION_VERSION,
      firstLaunchDone: true,
      connectionMode: 'local',
      localRelayAutoStart: false,
    });

    expect(result.autoStart).toBe(false);
    expect(result.migrated).toBe(false);
    expect(result.migrationVersion).toBe(LOCAL_RELAY_OPT_IN_MIGRATION_VERSION);
  });
});
