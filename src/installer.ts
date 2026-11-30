/**
 * `@strutvane/queue-dashboard/installer`: what `node strut install:queue-dashboard` (and
 * `node strut add queue-dashboard`) does to an app. Declared in package.json
 * `strutvane.installer`.
 *
 * Install:
 * 1. writes `config/queue-dashboard.ts` (never overwriting yours);
 * 2. writes the `create_queue_dashboard_tables` migration into `database/migrations` (fixed
 *    name, so installing twice never makes a second copy);
 * 3. adds `QUEUE_DASHBOARD_ENABLED` to `.env` and `.env.example`;
 * 4. lists `QueueDashboardServiceProvider` in `bootstrap/providers.ts` and `queueDashboard` in
 *    `config/index.ts`.
 *
 * Every step is idempotent and independent of other packages, so the install order never changes
 * the result (ECOSYSTEM rule 3). A file in a shape the installer doesn't recognise is left
 * untouched, with the exact line to add printed instead. The dashboard stays closed after install
 * until the app binds a gate (the installer says how): installing never opens access.
 *
 * Uninstall removes the provider, the config-index entry and the env key, and keeps the config
 * file, the migration and the tables: metrics are data, and dropping a table is a decision for a
 * migration, not an uninstaller.
 *
 * @module
 */
import type { DevkitInstallContext, DevkitInstaller } from '@strutvane/framework/devkit'
import {
  addToConfigIndex,
  addToProviders,
  CONFIG_INDEX_EDIT,
  type ListEdit,
  PROVIDER_EDIT,
  removeFromConfigIndex,
  removeFromProviders,
} from './install/patch.ts'
import { CONFIG_PATH, CONFIG_SOURCE, MIGRATION_PATH, MIGRATION_SOURCE } from './install/stubs.ts'

const PROVIDERS_FILE = 'bootstrap/providers.ts'
const CONFIG_INDEX_FILE = 'config/index.ts'
const ENV_KEYS = ['QUEUE_DASHBOARD_ENABLED'] as const

/**
 * The installer (see the module docs).
 *
 * @example
 * await runInstaller(installer, { projectRoot: '/srv/shop' })
 */
export const installer: DevkitInstaller = {
  name: '@strutvane/queue-dashboard',
  description: 'Queue dashboard: config, metrics tables migration and provider',
  async install(ctx: DevkitInstallContext): Promise<void> {
    if (await ctx.fs.exists(CONFIG_PATH)) ctx.log.info(`${CONFIG_PATH} exists; kept as it is.`)
    else await ctx.fs.write(CONFIG_PATH, CONFIG_SOURCE)
    if (!(await ctx.fs.exists(MIGRATION_PATH))) await ctx.fs.write(MIGRATION_PATH, MIGRATION_SOURCE)
    await ctx.env.add('Queue dashboard (@strutvane/queue-dashboard)', [
      {
        key: 'QUEUE_DASHBOARD_ENABLED',
        value: 'true',
        comment: 'Serve /_strutvane/queues (still closed until a gate admits someone)',
      },
    ])
    await patch(ctx, PROVIDERS_FILE, PROVIDER_EDIT, addToProviders)
    await patch(ctx, CONFIG_INDEX_FILE, CONFIG_INDEX_EDIT, addToConfigIndex)
    ctx.log.info(
      'Run `node strut queue:table` (if you have not) and `node strut migrate` to create the tables.',
    )
    ctx.log.info(
      'The dashboard is closed until you grant access: app.container.value(QueueDashboardGateToken, platformGate()) in a provider, then give operators queueDashboard.view (and add queueDashboard to wildcardExclude in config/auth.ts).',
    )
  },
  async uninstall(ctx: DevkitInstallContext): Promise<void> {
    await unpatch(ctx, PROVIDERS_FILE, PROVIDER_EDIT, removeFromProviders)
    await unpatch(ctx, CONFIG_INDEX_FILE, CONFIG_INDEX_EDIT, removeFromConfigIndex)
    await ctx.env.remove(ENV_KEYS)
    ctx.log.info(
      `Kept ${CONFIG_PATH}, the migration and the queue_dashboard_* tables (metrics are data). Remove them yourself if you no longer need them.`,
    )
  },
}

export default installer

async function patch(
  ctx: DevkitInstallContext,
  file: string,
  edit: ListEdit,
  apply: (source: string, edit: ListEdit) => string | undefined,
): Promise<void> {
  if (!(await ctx.fs.exists(file))) {
    ctx.log.warn(`${file} not found. Add by hand: ${edit.importLine}, and list ${edit.name}.`)
    return
  }
  const source = await ctx.fs.read(file)
  const next = apply(source, edit)
  if (next === undefined) {
    ctx.log.warn(
      `${file} has a shape the installer does not edit. Add by hand: ${edit.importLine}, and list ${edit.name}.`,
    )
    return
  }
  if (next !== source) await ctx.fs.write(file, next, { overwrite: true })
}

async function unpatch(
  ctx: DevkitInstallContext,
  file: string,
  edit: ListEdit,
  apply: (source: string, edit: ListEdit) => string,
): Promise<void> {
  if (!(await ctx.fs.exists(file))) return
  const source = await ctx.fs.read(file)
  const next = apply(source, edit)
  if (next !== source) await ctx.fs.write(file, next, { overwrite: true })
}
