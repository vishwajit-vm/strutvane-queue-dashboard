/**
 * Type-level tests: misuse of the public API fails to compile.
 */
import { describe, expectTypeOf, it } from 'vitest'
import {
  type DashboardAbility,
  type DashboardGate,
  permissionName,
  type QueueDashboardPermission,
  type ResourceActionPermission,
} from '../src/access.ts'
import { QueueDashboardError, type QueueDashboardErrorCode } from '../src/errors.ts'
import type { AuditEvent } from '../src/http/handler.ts'
import type { ScheduledTaskView } from '../src/schedule.ts'
import type { QueueDashboardConfig } from '../src/settings.ts'

type Actions = 'retry' | 'forget' | 'flush' | 'cancel_batch' | 'view_payload'
const yes = (): string => 'yes'
const onlyDelete = (ability: 'delete'): boolean => ability === 'delete'

describe('public types', () => {
  it('gates return booleans and know only the two extra abilities', () => {
    expectTypeOf<DashboardAbility>().toEqualTypeOf<'manage' | 'payloads'>()
    const ok: DashboardGate = { authorize: () => true, can: async (a) => a === 'manage' }
    expectTypeOf(ok).toMatchTypeOf<DashboardGate>()
    // @ts-expect-error: an authorize that returns a string is not a gate
    const bad: DashboardGate = { authorize: yes }
    expectTypeOf(bad).not.toBeAny()
    // @ts-expect-error: no such ability
    const wrong: DashboardGate = { authorize: () => true, can: onlyDelete }
    expectTypeOf(wrong).not.toBeAny()
  })

  it('permission names must have the contract shape <resource>.<action>', () => {
    expectTypeOf<QueueDashboardPermission>().toEqualTypeOf<
      'queueDashboard.view' | 'queueDashboard.manage' | 'queueDashboard.payloads'
    >()
    expectTypeOf<
      ResourceActionPermission<'queueDashboard.view'>
    >().toEqualTypeOf<'queueDashboard.view'>()
    expectTypeOf<ResourceActionPermission<'system.queues.manage'>>().toBeNever()
    expectTypeOf<ResourceActionPermission<'.view'>>().toBeNever()
    expectTypeOf<ResourceActionPermission<'queueDashboard.'>>().toBeNever()
    expectTypeOf<ResourceActionPermission<'queueDashboard'>>().toBeNever()
    expectTypeOf(permissionName('queueDashboard.view')).toEqualTypeOf<'queueDashboard.view'>()
    // @ts-expect-error: three parts can never be granted by a real provider
    permissionName('system.queues.manage')
    // @ts-expect-error: no action
    permissionName('queueDashboard')
  })

  it('errors take only known lowercase codes', () => {
    expectTypeOf<'queue_dashboard_not_found'>().toMatchTypeOf<QueueDashboardErrorCode>()
    // @ts-expect-error: unknown code
    new QueueDashboardError('not_found')
  })

  it('config values and audit events are typed', () => {
    // @ts-expect-error: pollSeconds is a number
    const config: QueueDashboardConfig = { pollSeconds: '5' }
    expectTypeOf(config).not.toBeAny()
    expectTypeOf<AuditEvent['action']>().toEqualTypeOf<Actions>()
    // @ts-expect-error: a task needs an expression
    const task: ScheduledTaskView = { name: 'x' }
    expectTypeOf(task).not.toBeAny()
  })
})
