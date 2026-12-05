/**
 * `config/queue-dashboard.ts`: defaults, and a boot error naming the setting for every invalid
 * value (a typo must never silently open or close the dashboard). Also the schedule source's
 * sanitising and the problem catalogue.
 */
import { describe, expect, it } from 'vitest'
import { PROBLEMS, QueueDashboardError } from '../src/errors.ts'
import { problem } from '../src/http/respond.ts'
import { createRedactor } from '../src/redact.ts'
import { sanitizeTasks } from '../src/schedule.ts'
import { DEFAULT_PATH, resolveSettings } from '../src/settings.ts'

describe('resolveSettings', () => {
  it('applies safe defaults', () => {
    expect(resolveSettings(undefined)).toEqual({
      enabled: true,
      path: DEFAULT_PATH,
      local: true,
      localPayloads: false,
      localManage: false,
      ipAllowList: undefined,
      redact: [],
      pollSeconds: 5,
      metrics: { enabled: true, retentionDays: 7, recentHours: 24, flushSeconds: 5 },
    })
    expect(resolveSettings(null).path).toBe(DEFAULT_PATH)
  })

  it('keeps valid values', () => {
    const settings = resolveSettings({
      enabled: false,
      path: '/ops/queues',
      local: false,
      ipAllowList: ['10.0.0.0/8'],
      redact: ['email', 'tax.id'],
      pollSeconds: 30,
      metrics: { enabled: false, retentionDays: 30, recentHours: 72, flushSeconds: 10 },
    })
    expect(settings).toMatchObject({
      enabled: false,
      path: '/ops/queues',
      local: false,
      pollSeconds: 30,
    })
    expect(settings.metrics.retentionDays).toBe(30)
    expect(settings.redact).toEqual(['email', 'tax.id'])
  })

  it.each([
    [{ enabled: 'yes' }, 'enabled'],
    [{ path: 'queues' }, 'path'],
    [{ path: '/a/../b' }, 'path'],
    [{ path: '/a b' }, 'path'],
    [{ path: `/${'a'.repeat(200)}` }, 'path'],
    [{ local: 1 }, 'local'],
    [{ localPayloads: 'yes' }, 'localPayloads'],
    [{ localManage: 'yes' }, 'localManage'],
    [{ ipAllowList: '10.0.0.0/8' }, 'ipAllowList'],
    [{ ipAllowList: ['10.0.0.0/99'] }, 'ipAllowList'],
    [{ redact: ['a b'] }, 'redact'],
    [{ redact: [1] }, 'redact'],
    [{ pollSeconds: 1 }, 'pollSeconds'],
    [{ pollSeconds: 2.5 }, 'pollSeconds'],
    [{ metrics: [] }, 'metrics'],
    [{ metrics: { retentionDays: 0 } }, 'metrics.retentionDays'],
    [{ metrics: { recentHours: 1000 } }, 'metrics.recentHours'],
    [{ metrics: { flushSeconds: 0 } }, 'metrics.flushSeconds'],
    [{ metrics: { enabled: 'no' } }, 'metrics.enabled'],
    ['not an object', 'the config'],
  ])('refuses %j naming %s', (config, setting) => {
    try {
      resolveSettings(config)
    } catch (error) {
      expect(error).toBeInstanceOf(QueueDashboardError)
      expect((error as QueueDashboardError).code).toBe('queue_dashboard_invalid_config')
      expect((error as Error).message).toContain(setting)
      return
    }
    throw new Error('expected a refusal')
  })
})

describe('sanitizeTasks', () => {
  it('keeps only documented fields, checked and bounded', () => {
    const tasks = sanitizeTasks(
      [
        {
          name: 'prune',
          expression: '0 3 * * *',
          nextRunAt: 5,
          lastRunAt: -1,
          lastOutcome: 'failed',
          onOneServer: true,
          secret: 'x',
          timezone: 'UTC',
          description: 'd'.repeat(400),
        },
        {
          name: 'odd',
          expression: '* * * * *',
          lastOutcome: 'exploded',
          withoutOverlapping: 'yes',
        },
        { name: '', expression: 'x' },
        null,
        'task',
        { expression: 'no name' },
      ],
      createRedactor(),
    )
    expect(tasks).toHaveLength(2)
    expect(tasks[0]).toEqual({
      name: 'prune',
      expression: '0 3 * * *',
      timezone: 'UTC',
      description: `${'d'.repeat(300)}[…] (400 characters)`,
      nextRunAt: 5,
      lastOutcome: 'failed',
      onOneServer: true,
    })
    expect(tasks[1]).toEqual({ name: 'odd', expression: '* * * * *' })
    expect(
      sanitizeTasks(
        Array.from({ length: 600 }, (_v, i) => ({ name: `t${i}`, expression: '@daily' })),
        createRedactor(),
      ),
    ).toHaveLength(500)
  })
})

describe('sanitizeTasks redaction', () => {
  it('runs name, description and expression through the redactor (apps build them from data)', () => {
    const [task] = sanitizeTasks(
      [
        {
          name: 'report for ops@example.test',
          expression: 'https://hooks:s3cr3t-value@example.test/x', // trufflehog:ignore
          description: 'POST with Authorization: Bearer abcdefghijklmnop and token=zzzyyyxxx',
        },
      ],
      createRedactor({ extraKeys: ['email'] }),
    )
    const text = JSON.stringify(task)
    expect(text).not.toContain('s3cr3t-value')
    expect(text).not.toContain('abcdefghijklmnop')
    expect(text).not.toContain('zzzyyyxxx')
    expect(task?.name).toBe('report for ops@example.test'.slice(0, 200))
    // Long values are cut and say so.
    const [long] = sanitizeTasks(
      [{ name: 'n'.repeat(400), expression: '@daily' }],
      createRedactor(),
    )
    expect(long?.name.startsWith('n'.repeat(200))).toBe(true)
    expect(long?.name).toContain('(400 characters)')
  })
})

describe('problems', () => {
  it('have lowercase codes, a status and a hint, and answer as RFC 9457 JSON', async () => {
    for (const [code, entry] of Object.entries(PROBLEMS)) {
      expect(code).toMatch(/^queue_dashboard_[a-z_]+$/)
      expect(entry.hint.length).toBeGreaterThan(10)
      const response = problem(code as keyof typeof PROBLEMS)
      expect(response.status).toBe(entry.status)
      expect(response.headers.get('content-type')).toBe('application/problem+json')
      expect(await response.json()).toMatchObject({
        code,
        status: entry.status,
        title: entry.title,
      })
    }
    const error = new QueueDashboardError('queue_dashboard_not_found')
    expect(error.message).toBe(PROBLEMS.queue_dashboard_not_found.title)
    expect(error.status).toBe(404)
  })
})
