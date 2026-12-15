import { defineConfig, mergeConfig } from 'vitest/config'
import { sharedConfig } from './vitest.shared.ts'

// SQLite (`node:sqlite`) and PGlite run in process; MySQL 8.4, MariaDB 11.4 and PostgreSQL 18 run
// as throwaway Docker containers started by test/helpers/db-servers.ts (skipped, with the reason
// in the test title, when Docker can't run Linux containers).
export default mergeConfig(
  sharedConfig,
  defineConfig({
    test: {
      globalSetup: ['test/support/run-hygiene.ts', './test/helpers/db-servers.ts'],
      testTimeout: 60_000,
      // Server databases are created per file; on a loaded machine that takes a few seconds.
      hookTimeout: 120_000,
      // Several files start an Application, PGlite and real-server databases: on a loaded machine
      // too many forks at once time out while starting ("Timeout waiting for worker to respond").
      maxWorkers: 4,
    },
  }),
)
