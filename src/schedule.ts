/**
 * The schedule view's optional data source.
 *
 * The scheduler is a separate part of the framework (RFC-0006's sibling; not every app runs it),
 * so the dashboard doesn't import it. An app that wants the schedule tab binds a
 * {@link ScheduleSource} under `QueueDashboardScheduleToken` (from `@strutvane/queue-dashboard/provider`)
 * that lists its tasks; without one the tab says the schedule is not connected.
 *
 * ```ts
 * app.container.value(QueueDashboardScheduleToken, {
 *   tasks: (now) => mySchedule.tasks.map((task) => ({ name: task.name, expression: task.expression, nextRunAt: nextRun(task, now) })),
 * })
 * ```
 *
 * @module
 */

/**
 * One scheduled task, as the dashboard shows it. Names and expressions only: never arguments.
 *
 * @example
 * const task: ScheduledTaskView = { name: 'prune-tokens', expression: '0 3 * * *', nextRunAt: 1700000000000 }
 */
export interface ScheduledTaskView {
  readonly name: string
  /** The cron expression (or alias). */
  readonly expression: string
  readonly timezone?: string
  readonly description?: string
  /** Epoch ms. */
  readonly nextRunAt?: number
  /** Epoch ms. */
  readonly lastRunAt?: number
  readonly lastOutcome?: 'succeeded' | 'failed' | 'skipped' | 'running'
  readonly onOneServer?: boolean
  readonly withoutOverlapping?: boolean
}

/**
 * Lists the app's scheduled tasks for the dashboard.
 *
 * @example
 * const source: ScheduleSource = { tasks: () => [] }
 */
export interface ScheduleSource {
  tasks(now: number): readonly ScheduledTaskView[] | Promise<readonly ScheduledTaskView[]>
}

const OUTCOMES: ReadonlySet<string> = new Set(['succeeded', 'failed', 'skipped', 'running'])

function shortText(value: unknown, max: number): string | undefined {
  return typeof value === 'string' && value !== '' ? value.slice(0, max) : undefined
}

function time(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined
}

/**
 * Keep only the documented fields of what a source returned, with their types checked and their
 * lengths bounded (a source is app code; the page renders whatever comes out of here). At most
 * 500 tasks.
 *
 * @example
 * sanitizeTasks([{ name: 'x', expression: '* * * * *', extra: 'dropped' }])
 */
export function sanitizeTasks(tasks: readonly unknown[]): readonly ScheduledTaskView[] {
  const out: ScheduledTaskView[] = []
  for (const raw of tasks.slice(0, 500)) {
    if (raw === null || typeof raw !== 'object') continue
    const get = (key: string): unknown => Reflect.get(raw, key)
    const name = shortText(get('name'), 200)
    const expression = shortText(get('expression'), 100)
    if (name === undefined || expression === undefined) continue
    const timezone = shortText(get('timezone'), 64)
    const description = shortText(get('description'), 300)
    const nextRunAt = time(get('nextRunAt'))
    const lastRunAt = time(get('lastRunAt'))
    const outcome = get('lastOutcome')
    out.push({
      name,
      expression,
      ...(timezone === undefined ? {} : { timezone }),
      ...(description === undefined ? {} : { description }),
      ...(nextRunAt === undefined ? {} : { nextRunAt }),
      ...(lastRunAt === undefined ? {} : { lastRunAt }),
      ...(typeof outcome === 'string' && OUTCOMES.has(outcome)
        ? { lastOutcome: outcome as NonNullable<ScheduledTaskView['lastOutcome']> }
        : {}),
      ...(get('onOneServer') === true ? { onOneServer: true } : {}),
      ...(get('withoutOverlapping') === true ? { withoutOverlapping: true } : {}),
    })
  }
  return out
}
