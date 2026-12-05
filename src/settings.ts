/**
 * `config/queue-dashboard.ts` (key `queueDashboard` in `config/index.ts`): the dashboard's
 * data-only settings, checked at boot.
 *
 * Only data lives here: a config file may be cached as JSON (`config:cache`), which can't hold
 * functions, so the gate (code) is bound in the app's provider instead. Every value has a safe
 * default; a value of the wrong type or out of range stops the boot naming the setting, because a
 * typo must never silently open (or close) the dashboard.
 *
 * @module
 */
import { buildAllowList } from './access.ts'
import { QueueDashboardError } from './errors.ts'

/** The config key the installer registers `config/queue-dashboard.ts` under. */
export const CONFIG_KEY = 'queueDashboard'

/** The default URL prefix. */
export const DEFAULT_PATH = '/_strutvane/queues'

/**
 * The shape of `config/queue-dashboard.ts`.
 *
 * @example
 * export default defineConfig((env) => ({ enabled: env.boolean('QUEUE_DASHBOARD_ENABLED', true) }))
 */
export interface QueueDashboardConfig {
  /** Serve the dashboard at all. Default `true` (still closed until access is granted). */
  readonly enabled?: boolean
  /** URL prefix. Default `/_strutvane/queues`. */
  readonly path?: string
  /** Open on loopback while `APP_ENV=local` when no gate is bound. Default `true`. */
  readonly local?: boolean
  /** Show (redacted) payloads in local mode. Default `false`. */
  readonly localPayloads?: boolean
  /**
   * Allow retry, forget, flush and cancel in local mode. Default `false`: local mode is read-only,
   * because a same-host proxy without forwarding headers or a raw TCP tunnel looks like a local
   * browser.
   */
  readonly localManage?: boolean
  /** Client IPs or CIDR ranges allowed to reach the dashboard. Default: no IP restriction. */
  readonly ipAllowList?: readonly string[]
  /** More payload keys to redact (personal data such as `email`, `phone`). */
  readonly redact?: readonly string[]
  /** How often the page refreshes, in seconds (2–300). Default 5. */
  readonly pollSeconds?: number
  readonly metrics?: {
    /** Record metrics from queue events. Default `true`. */
    readonly enabled?: boolean
    /** Days of per-minute metrics kept (1–90). Default 7. */
    readonly retentionDays?: number
    /** Hours of recent job outcomes kept (1–720). Default 24. */
    readonly recentHours?: number
    /** Seconds between writes (1–300). Default 5. */
    readonly flushSeconds?: number
  }
}

/** The settings with every default applied. */
export interface DashboardSettings {
  readonly enabled: boolean
  readonly path: string
  readonly local: boolean
  readonly localPayloads: boolean
  readonly localManage: boolean
  readonly ipAllowList: readonly string[] | undefined
  readonly redact: readonly string[]
  readonly pollSeconds: number
  readonly metrics: {
    readonly enabled: boolean
    readonly retentionDays: number
    readonly recentHours: number
    readonly flushSeconds: number
  }
}

const PATH = /^\/[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)*$/
const KEY = /^[A-Za-z0-9_.-]{1,64}$/

function invalid(setting: string, rule: string): QueueDashboardError {
  return new QueueDashboardError(
    'queue_dashboard_invalid_config',
    `config/queue-dashboard.ts: ${setting} ${rule}`,
    `Fix ${setting} in config/queue-dashboard.ts, or remove it to use the default.`,
  )
}

function bool(value: unknown, setting: string, fallback: boolean): boolean {
  if (value === undefined) return fallback
  if (typeof value !== 'boolean') throw invalid(setting, 'must be true or false')
  return value
}

function int(value: unknown, setting: string, min: number, max: number, fallback: number): number {
  if (value === undefined) return fallback
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max)
    throw invalid(setting, `must be a whole number from ${min} to ${max}`)
  return value
}

function strings(value: unknown, setting: string): readonly string[] | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== 'string'))
    throw invalid(setting, 'must be a list of strings')
  return Object.freeze([...(value as string[])])
}

function objectOf(value: unknown, setting: string): Readonly<Record<string, unknown>> {
  if (value === undefined || value === null) return {}
  if (typeof value !== 'object' || Array.isArray(value)) throw invalid(setting, 'must be an object')
  return value as Readonly<Record<string, unknown>>
}

/**
 * Check `config('queueDashboard')` and apply the defaults.
 *
 * @throws QueueDashboardError `queue_dashboard_invalid_config` naming the setting
 * @example
 * resolveSettings({ path: '/ops/queues' }).path // '/ops/queues'
 */
export function resolveSettings(raw: unknown): DashboardSettings {
  const config = objectOf(raw, 'the config')
  const path = config['path']
  if (path !== undefined && (typeof path !== 'string' || !PATH.test(path) || path.length > 128))
    throw invalid(
      'path',
      'must be a URL path such as /_strutvane/queues (letters, digits, _ and -)',
    )
  const ipAllowList = strings(config['ipAllowList'], 'ipAllowList')
  if (ipAllowList !== undefined) {
    try {
      buildAllowList(ipAllowList)
    } catch (error) {
      throw invalid('ipAllowList', error instanceof Error ? error.message : 'is invalid')
    }
  }
  const redact = strings(config['redact'], 'redact') ?? []
  const bad = redact.find((key) => !KEY.test(key))
  if (bad !== undefined)
    throw invalid('redact', 'entries must be key names (letters, digits, _ . -)')
  const metrics = objectOf(config['metrics'], 'metrics')
  return Object.freeze({
    enabled: bool(config['enabled'], 'enabled', true),
    path: typeof path === 'string' ? path : DEFAULT_PATH,
    local: bool(config['local'], 'local', true),
    localPayloads: bool(config['localPayloads'], 'localPayloads', false),
    localManage: bool(config['localManage'], 'localManage', false),
    ipAllowList,
    redact,
    pollSeconds: int(config['pollSeconds'], 'pollSeconds', 2, 300, 5),
    metrics: Object.freeze({
      enabled: bool(metrics['enabled'], 'metrics.enabled', true),
      retentionDays: int(metrics['retentionDays'], 'metrics.retentionDays', 1, 90, 7),
      recentHours: int(metrics['recentHours'], 'metrics.recentHours', 1, 720, 24),
      flushSeconds: int(metrics['flushSeconds'], 'metrics.flushSeconds', 1, 300, 5),
    }),
  })
}
