/**
 * Who may open the dashboard (attack-style): deny by default, only a literal `true` from the gate,
 * platform actors only in `platformGate()`, local mode only on loopback (DNS rebinding, spoofed
 * peers), and the IP allow-list.
 */
import type { Actor } from '@strutvane/framework/contracts'
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import {
  actorTenant,
  addressedToLoopback,
  buildAllowList,
  type DashboardGate,
  decideAccess,
  ipAllowed,
  isLoopbackAddress,
  isLoopbackHost,
  isPlatformActor,
  PERMISSION_SHAPE,
  permissionName,
  platformGate,
  QUEUE_DASHBOARD_PERMISSION,
  QUEUE_DASHBOARD_RESOURCE,
  QUEUE_MANAGE_PERMISSION,
  QUEUE_PAYLOADS_PERMISSION,
  viaProxy,
} from '../src/access.ts'
import { ACTORS, permissionsFor, TENANT_A, TENANT_B } from './helpers/app.ts'

const request = (
  url = 'http://localhost/_strutvane/queues',
  headers: Record<string, string> = {},
) => new Request(url, { headers })

const closed = { gate: undefined, local: false, allowList: undefined }

describe('actors', () => {
  it('treats any present tenantId as a tenant, an empty string included', () => {
    expect(actorTenant(ACTORS.tenantAAdmin)).toBe(TENANT_A)
    expect(actorTenant(ACTORS.emptyTenantAdmin)).toBe('')
    expect(actorTenant(ACTORS.platformAdmin)).toBeUndefined()
    expect(actorTenant(null)).toBeUndefined()
    expect(isPlatformActor(ACTORS.platformAdmin)).toBe(true)
    expect(isPlatformActor(ACTORS.emptyTenantAdmin)).toBe(false)
    expect(isPlatformActor(null)).toBe(false)
    expect(
      actorTenant({ ...ACTORS.platformAdmin, tenantId: null } as unknown as Actor),
    ).toBeUndefined()
  })
})

describe('decideAccess', () => {
  it('is closed by default: no gate and not local means hidden', async () => {
    expect(await decideAccess(closed, request(), { actor: ACTORS.platformAdmin })).toEqual({
      kind: 'hidden',
    })
  })

  it('allows only a literal true from the gate', async () => {
    for (const value of [false, 1, 'true', {}, null, undefined]) {
      const gate = { authorize: () => value } as unknown as DashboardGate
      const decision = await decideAccess({ ...closed, gate }, request(), {
        actor: ACTORS.platformAdmin,
      })
      expect(decision.kind).toBe('hidden')
    }
    const decision = await decideAccess({ ...closed, gate: { authorize: () => true } }, request(), {
      actor: ACTORS.platformAdmin,
    })
    expect(decision).toMatchObject({ kind: 'allow', mode: 'gate', manage: false, payloads: false })
  })

  it('hides the dashboard when the gate throws (fail closed)', async () => {
    const gate: DashboardGate = {
      authorize: () => {
        throw new Error('boom')
      },
    }
    expect((await decideAccess({ ...closed, gate }, request(), { actor: null })).kind).toBe(
      'hidden',
    )
  })

  it('asks the gate for manage and payloads separately; a throwing or non-true can() is no', async () => {
    const gate: DashboardGate = {
      authorize: () => true,
      can: (ability) => {
        if (ability === 'manage') return true
        throw new Error('nope')
      },
    }
    const decision = await decideAccess({ ...closed, gate }, request(), {
      actor: ACTORS.platformAdmin,
    })
    expect(decision).toMatchObject({ kind: 'allow', manage: true, payloads: false })
  })

  it('confines a tenant actor the gate admits to its tenant', async () => {
    const decision = await decideAccess({ ...closed, gate: { authorize: () => true } }, request(), {
      actor: ACTORS.tenantAAdmin,
    })
    expect(decision).toMatchObject({ kind: 'allow', tenant: TENANT_A })
  })

  it('opens local mode only for a loopback Host, URL and peer', async () => {
    const local = { ...closed, local: true }
    expect((await decideAccess(local, request(), { actor: null, ip: '127.0.0.1' })).kind).toBe(
      'allow',
    )
    // An unknown peer fails closed (a proxy on this machine could hide the real client).
    expect((await decideAccess(local, request(), { actor: null })).kind).toBe('hidden')
    // A tunnel or reverse proxy on this machine connects from loopback but adds forwarding headers.
    for (const header of [
      'forwarded',
      'x-forwarded-for',
      'x-forwarded-host',
      'x-forwarded-proto',
      'x-real-ip',
    ]) {
      const proxied = request('http://localhost/_strutvane/queues', { [header]: '203.0.113.9' })
      expect(viaProxy(proxied), header).toBe(true)
      expect(
        (await decideAccess(local, proxied, { actor: null, ip: '127.0.0.1' })).kind,
        header,
      ).toBe('hidden')
    }
    expect(viaProxy(request())).toBe(false)
    expect(
      (
        await decideAccess(local, request('http://[::1]:3000/_strutvane/queues'), {
          actor: null,
          ip: '::1',
        })
      ).kind,
    ).toBe('allow')
    // A remote peer that sends Host: localhost (dev server bound to 0.0.0.0).
    expect((await decideAccess(local, request(), { actor: null, ip: '203.0.113.9' })).kind).toBe(
      'hidden',
    )
    // DNS rebinding: a foreign Host header.
    expect(
      (
        await decideAccess(local, request('http://localhost/x', { host: 'evil.test' }), {
          actor: null,
          ip: '127.0.0.1',
        })
      ).kind,
    ).toBe('hidden')
    expect(
      (
        await decideAccess(local, request('http://localhost.evil.test/x'), {
          actor: null,
          ip: '127.0.0.1',
        })
      ).kind,
    ).toBe('hidden')
  })

  it('keeps local mode read-only: manage and payloads only when asked, a tenant actor confined', async () => {
    const local = { ...closed, local: true }
    const peer = { actor: null, ip: '127.0.0.1' }
    // A same-host proxy without forwarding headers, or a raw TCP tunnel, looks exactly like this
    // request: by default it may look, never act.
    expect(await decideAccess(local, request(), peer)).toMatchObject({
      manage: false,
      payloads: false,
      tenant: undefined,
    })
    expect(await decideAccess({ ...local, localPayloads: true }, request(), peer)).toMatchObject({
      manage: false,
      payloads: true,
    })
    expect(await decideAccess({ ...local, localManage: true }, request(), peer)).toMatchObject({
      manage: true,
      payloads: false,
    })
    for (const value of [1, 'true', {}, null])
      expect(
        await decideAccess({ ...local, localManage: value as unknown as boolean }, request(), peer),
      ).toMatchObject({ manage: false })
    expect(
      await decideAccess(local, request(), { actor: ACTORS.tenantBAdmin, ip: '::1' }),
    ).toMatchObject({
      tenant: TENANT_B,
    })
  })

  it('checks the IP allow-list before anything else, unknown peers refused', async () => {
    const policy = {
      gate: { authorize: () => true },
      local: true,
      allowList: buildAllowList(['10.0.0.0/8', '::1']),
    }
    expect((await decideAccess(policy, request(), { actor: null, ip: '10.1.2.3' })).kind).toBe(
      'allow',
    )
    expect(
      (await decideAccess(policy, request(), { actor: null, ip: '::ffff:10.1.2.3' })).kind,
    ).toBe('allow')
    expect((await decideAccess(policy, request(), { actor: null, ip: '192.168.1.1' })).kind).toBe(
      'hidden',
    )
    expect((await decideAccess(policy, request(), { actor: null })).kind).toBe('hidden')
  })
})

describe('platformGate', () => {
  const ctx = (actor: Actor | null, grants?: Record<string, readonly string[]>) => ({
    actor,
    ...(grants === undefined ? {} : { permissions: permissionsFor(grants) }),
  })

  it('refuses anonymous callers and every tenant actor, even a tenant admin', async () => {
    const gate = platformGate()
    for (const actor of [null, ACTORS.tenantAAdmin, ACTORS.emptyTenantAdmin]) {
      expect(await gate.authorize(request(), ctx(actor))).toBe(false)
      expect(
        await gate.authorize(
          request(),
          ctx(actor, { 'a-1': [QUEUE_DASHBOARD_PERMISSION], 'e-1': [QUEUE_DASHBOARD_PERMISSION] }),
        ),
      ).toBe(false)
    }
  })

  it('maps view, manage and payloads to their permissions when a provider is bound', async () => {
    const gate = platformGate()
    const grants = {
      'ops-1': [QUEUE_DASHBOARD_PERMISSION, QUEUE_MANAGE_PERMISSION],
      'ops-2': [QUEUE_DASHBOARD_PERMISSION, QUEUE_PAYLOADS_PERMISSION],
    }
    expect(await gate.authorize(request(), ctx(ACTORS.platformAdmin, grants))).toBe(true)
    expect(await gate.can?.('manage', ctx(ACTORS.platformAdmin, grants))).toBe(true)
    expect(await gate.can?.('payloads', ctx(ACTORS.platformAdmin, grants))).toBe(false)
    expect(await gate.can?.('manage', ctx(ACTORS.platformViewer, grants))).toBe(false)
    expect(await gate.can?.('payloads', ctx(ACTORS.platformViewer, grants))).toBe(true)
    // With a provider, roles don't count: an admin without queueDashboard.view is refused.
    expect(await gate.authorize(request(), ctx(ACTORS.platformAdmin, {}))).toBe(false)
  })

  it('uses names a real provider can grant: <resource>.<action> on the queueDashboard resource', async () => {
    const names = [QUEUE_DASHBOARD_PERMISSION, QUEUE_MANAGE_PERMISSION, QUEUE_PAYLOADS_PERMISSION]
    expect(names).toEqual([
      'queueDashboard.view',
      'queueDashboard.manage',
      'queueDashboard.payloads',
    ])
    for (const name of names) {
      expect(PERMISSION_SHAPE.test(name), name).toBe(true)
      expect(name.split('.')[0]).toBe(QUEUE_DASHBOARD_RESOURCE)
    }
    // The gate asks with the matching resource type; a provider that denies a mismatched type
    // (like @strutvane/auth) still grants each ability on its own.
    const asked: unknown[] = []
    const recording = permissionsFor({ 'ops-1': names })
    const gate = platformGate()
    const context = {
      actor: ACTORS.platformAdmin,
      permissions: {
        can: async (...args: Parameters<typeof recording.can>) => {
          asked.push([args[1], args[2]])
          return recording.can(...args)
        },
      },
    }
    expect(await gate.authorize(request(), context)).toBe(true)
    expect(await gate.can?.('manage', context)).toBe(true)
    expect(await gate.can?.('payloads', context)).toBe(true)
    expect(asked).toEqual([
      [QUEUE_DASHBOARD_PERMISSION, { type: 'queueDashboard' }],
      [QUEUE_MANAGE_PERMISSION, { type: 'queueDashboard' }],
      [QUEUE_PAYLOADS_PERMISSION, { type: 'queueDashboard' }],
    ])
  })

  it('the test provider denies every name a real provider would (the whole class)', async () => {
    const all = [
      'system.queues',
      'system.queues.manage',
      'system.queues.payloads',
      'queueDashboard.view.extra',
      'QueueDashboard.view',
      '.view',
      'queueDashboard.',
      'queueDashboard',
      'queue dashboard.view',
      `${'a'.repeat(65)}.view`,
    ]
    const provider = permissionsFor({ 'ops-1': all })
    // `system.queues` has the right shape (it was the old view name, which a '*' role covered);
    // every other entry has not.
    for (const name of all.slice(1)) {
      const decision = await provider.can(ACTORS.platformAdmin, name as `${string}.${string}`)
      expect(decision.allowed, name).toBe(false)
      expect(decision.reason, name).toBe('default-deny:invalid-permission')
    }
    // Granted by name but asked on another resource type: denied, as auth does.
    const mismatch = await permissionsFor({ 'ops-1': ['queueDashboard.view'] }).can(
      ACTORS.platformAdmin,
      'queueDashboard.view',
      { type: 'system' },
    )
    expect(mismatch).toEqual({ allowed: false, reason: 'default-deny:resource-mismatch' })
    // Property: any name with more than one dot is never granted, whatever the grants say.
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.stringMatching(/^[a-z][a-zA-Z0-9]{0,8}$/), { minLength: 3, maxLength: 5 }),
        async (parts) => {
          const name = parts.join('.') as `${string}.${string}`
          const decision = await permissionsFor({ 'ops-1': [name] }).can(ACTORS.platformAdmin, name)
          return decision.allowed === false
        },
      ),
    )
  })

  it('permissionName refuses a name of the wrong shape at load time too', () => {
    expect(permissionName('queueDashboard.view')).toBe('queueDashboard.view')
    for (const bad of ['Queue.view', 'queue.vi ew', 'queue.v!ew', `${'q'.repeat(70)}.view`])
      expect(() => permissionName(bad as 'a.b'), bad).toThrow(TypeError)
  })

  it('falls back to platform roles without a provider; payloads need an explicit role', async () => {
    expect(await platformGate().authorize(request(), ctx(ACTORS.platformAdmin))).toBe(true)
    expect(await platformGate().authorize(request(), ctx(ACTORS.platformViewer))).toBe(false)
    expect(await platformGate().can?.('payloads', ctx(ACTORS.platformAdmin))).toBe(false)
    const custom = platformGate({ roles: ['support'], payloadRoles: ['support'] })
    expect(await custom.authorize(request(), ctx(ACTORS.platformViewer))).toBe(true)
    expect(await custom.can?.('payloads', ctx(ACTORS.platformViewer))).toBe(true)
    expect(await custom.can?.('manage', ctx(ACTORS.platformViewer))).toBe(true)
  })
})

describe('loopback and allow-list helpers', () => {
  it('accepts exactly loopback host names with a valid port', () => {
    for (const host of ['localhost', 'LOCALHOST:3000', '127.0.0.1:65535', '[::1]', '[::1]:8080'])
      expect(isLoopbackHost(host), host).toBe(true)
    for (const host of [
      '',
      null,
      undefined,
      'localhost.',
      'localhost.evil.test',
      '127.0.0.1.nip.io',
      '127.0.0.2',
      'localhost:0',
      'localhost:70000',
      '0.0.0.0',
    ])
      expect(isLoopbackHost(host), String(host)).toBe(false)
  })

  it('recognises loopback peers only', () => {
    for (const ip of ['127.0.0.1', '127.9.9.9', '::1', '::ffff:127.0.0.1'])
      expect(isLoopbackAddress(ip), ip).toBe(true)
    for (const ip of ['', null, undefined, '10.0.0.1', '::2', 'localhost', '::ffff:10.0.0.1'])
      expect(isLoopbackAddress(ip), String(ip)).toBe(false)
  })

  it('checks Host and URL for loopback, and survives a bad URL', () => {
    expect(addressedToLoopback(request('http://localhost/x'))).toBe(true)
    expect(addressedToLoopback(request('http://example.test/x'))).toBe(false)
    const weird = { url: 'not a url', headers: new Headers() } as unknown as Request
    expect(addressedToLoopback(weird)).toBe(false)
  })

  it('refuses invalid allow-list entries so a typo cannot open or close the dashboard', () => {
    for (const entry of ['10.0.0', '10.0.0.0/33', '::1/129', 'x', '10.0.0.0/8/1', '10.0.0.0/a'])
      expect(() => buildAllowList([entry]), entry).toThrow(TypeError)
    const list = buildAllowList(['192.168.0.0/16', '2001:db8::/32', '10.0.0.7'])
    expect(ipAllowed(list, '192.168.5.5')).toBe(true)
    expect(ipAllowed(list, '2001:db8::1')).toBe(true)
    expect(ipAllowed(list, '10.0.0.7')).toBe(true)
    expect(ipAllowed(list, '10.0.0.8')).toBe(false)
    expect(ipAllowed(list, 'garbage')).toBe(false)
    expect(ipAllowed(list, '')).toBe(false)
  })

  it('never throws on arbitrary host strings (fuzz)', () => {
    fc.assert(
      fc.property(fc.string(), (host) => {
        const result = isLoopbackHost(host)
        expect(typeof result).toBe('boolean')
        if (result) expect(host.trim().toLowerCase()).toMatch(/^(localhost|127\.0\.0\.1|\[::1\])/)
      }),
    )
  })
})
