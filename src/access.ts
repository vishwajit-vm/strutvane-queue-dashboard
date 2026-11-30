/**
 * Who may open the queue dashboard, and what they may do there.
 *
 * Job payloads hold application data from **every tenant** (often personal data), and the actions
 * change what runs, so access is **closed by default** and decided on every request:
 *
 * 1. **IP allow-list** (optional): a client outside it gets a 404.
 * 2. **The gate** (`authorize`), when the app binds one, is the only rule. Only a literal `true`
 *    opens the dashboard; `false`, anything else or a thrown error hides it (404). Start from
 *    {@link platformGate}: platform operators only, never a tenant's own admin.
 * 3. **Local development** (`APP_ENV=local`, no gate): open with the `manage` ability (payloads
 *    only with `localPayloads`), but only for a request addressed to a loopback host (`Host`
 *    header and URL) from a known loopback peer, that carries no proxy header (`Forwarded`,
 *    `X-Forwarded-*`, `X-Real-IP`). A page on another site can make a browser send requests to a
 *    local server under its own host name (DNS rebinding); those carry a foreign `Host`. A tunnel
 *    or reverse proxy on the same machine (ngrok, nginx, a dev-server proxy) connects from loopback
 *    and may rewrite `Host`: it adds forwarding headers, or the peer is unknown. All get a 404.
 * 4. **Otherwise the dashboard doesn't exist** (404), so production is safe even if you forget it.
 *
 * Opening the dashboard (`view`) is one ability; two more are asked for separately, per request:
 * `manage` (retry, forget, flush, cancel) and `payloads` (see job data). {@link platformGate} maps
 * them to the permissions {@link QUEUE_DASHBOARD_PERMISSION}, {@link QUEUE_MANAGE_PERMISSION} and
 * {@link QUEUE_PAYLOADS_PERMISSION}.
 *
 * Whatever the gate allows, an actor that carries a `tenantId` only ever sees its own tenant's
 * jobs and never anything global (the handler enforces it; see `http/handler.ts`).
 *
 * @module
 */
import { BlockList, isIP } from 'node:net'
import type { Actor, Permission, PermissionProvider } from '@strutvane/framework/contracts'

/** The permission to open the dashboard. Grant it only to platform roles. */
export const QUEUE_DASHBOARD_PERMISSION: Permission = 'system.queues'

/** The permission to retry, forget and flush failed jobs and cancel batches. */
export const QUEUE_MANAGE_PERMISSION: Permission = 'system.queues.manage'

/** The permission to see job payloads (redacted). Hidden without it. */
export const QUEUE_PAYLOADS_PERMISSION: Permission = 'system.queues.payloads'

/** The abilities beyond opening the dashboard. */
export type DashboardAbility = 'manage' | 'payloads'

/** The part of the framework's `PermissionProvider` the dashboard uses. */
export type DashboardPermissions = Pick<PermissionProvider, 'can'>

/**
 * What the app knows about the caller when the dashboard asks the gate.
 *
 * @example
 * const context: DashboardAuthContext = { actor: null, ip: '127.0.0.1' }
 */
export interface DashboardAuthContext {
  /** The signed-in actor (`@strutvane/auth` resolves it on `http.onRequest`); `null` if none. */
  readonly actor: Actor | null
  /**
   * The client address the framework resolved: the socket peer, or the forwarded client when the
   * app trusts a proxy (framework `trustProxy`). The dashboard never reads forwarding headers
   * itself; the IP allow-list follows the framework's `trustProxy` setting.
   */
  readonly ip?: string
  /** The app's PermissionProvider, when one is bound. */
  readonly permissions?: DashboardPermissions
}

/**
 * The gate the app grants. `authorize` opens the dashboard; `can` answers the two extra abilities
 * (absent means "no": a gate that only opens the dashboard gives a read-only, payload-free view).
 * Each must return exactly `true` to allow.
 *
 * @example
 * app.container.value(QueueDashboardGateToken, platformGate())
 */
export interface DashboardGate {
  readonly authorize: (
    request: Request,
    context: DashboardAuthContext,
  ) => boolean | Promise<boolean>
  readonly can?: (
    ability: DashboardAbility,
    context: DashboardAuthContext,
  ) => boolean | Promise<boolean>
}

/**
 * The outcome of an access check: who the caller is and what it may do.
 *
 * @example
 * if (access.kind === 'allow' && access.tenant !== undefined) // scoped to one tenant
 */
export type AccessDecision =
  | {
      readonly kind: 'allow'
      readonly mode: 'gate' | 'local'
      readonly actor: Actor | null
      /** The tenant the caller is confined to; `undefined` for a platform caller. */
      readonly tenant: string | undefined
      readonly manage: boolean
      readonly payloads: boolean
    }
  | { readonly kind: 'hidden' }

/** Resolved access settings. */
export interface AccessPolicy {
  readonly gate: DashboardGate | undefined
  /** `APP_ENV=local` and local mode not switched off. */
  readonly local: boolean
  /** Show payloads in local mode. Default off: a local database may hold copied production data. */
  readonly localPayloads?: boolean
  readonly allowList: BlockList | undefined
}

/** Headers a proxy or tunnel adds: their presence means the request did not start on this machine. */
const PROXY_HEADERS: readonly string[] = Object.freeze([
  'forwarded',
  'x-forwarded-for',
  'x-forwarded-host',
  'x-forwarded-proto',
  'x-real-ip',
])

/**
 * Did the request pass through a proxy or tunnel (it carries a forwarding header)?
 *
 * @example
 * viaProxy(new Request('http://localhost/', { headers: { 'x-forwarded-for': '1.2.3.4' } })) // true
 */
export function viaProxy(request: Request): boolean {
  return PROXY_HEADERS.some((name) => request.headers.has(name))
}

/**
 * The tenant an actor acts in, or `undefined` for a platform (global) actor. A `tenantId` that is
 * present counts even when it is an empty string: an actor that might belong to a tenant is
 * treated as one (fail closed).
 *
 * @example
 * actorTenant({ id: 'u1', type: 'user', roles: [], tenantId: 'acme' }) // 'acme'
 */
export function actorTenant(actor: Actor | null | undefined): string | undefined {
  if (actor === null || actor === undefined) return undefined
  const tenantId: unknown = actor.tenantId
  return tenantId === undefined || tenantId === null ? undefined : String(tenantId)
}

/**
 * Is `actor` a signed-in platform actor (no tenant)? Anonymous and tenant actors are not.
 *
 * @example
 * isPlatformActor({ id: 'ops', type: 'user', roles: ['admin'] }) // true
 */
export function isPlatformActor(actor: Actor | null | undefined): actor is Actor {
  return actor !== null && actor !== undefined && actorTenant(actor) === undefined
}

/** Options for {@link platformGate}. */
export interface PlatformGateOptions {
  /**
   * Platform roles that may open the dashboard and manage jobs when **no** PermissionProvider is
   * bound. Default `['admin']`. Ignored when one is bound: then only the permissions count.
   */
  readonly roles?: readonly string[]
  /**
   * Platform roles that may see payloads when no PermissionProvider is bound. Default: none
   * (payloads stay hidden until you name a role, or grant `system.queues.payloads`).
   */
  readonly payloadRoles?: readonly string[]
}

/**
 * The recommended gate: platform operators only.
 *
 * - Anonymous callers and **every actor with a `tenantId`** (a customer's own `admin` included)
 *   are refused.
 * - With a PermissionProvider (`@strutvane/auth`): `system.queues` opens the dashboard,
 *   `system.queues.manage` allows actions, `system.queues.payloads` shows payloads. A provider that
 *   throws refuses (fail closed).
 * - Without one: `roles` (default `admin`) open it and allow actions; `payloadRoles` (default
 *   none) show payloads.
 *
 * @example
 * app.container.value(QueueDashboardGateToken, platformGate())
 */
export function platformGate(options: PlatformGateOptions = {}): DashboardGate {
  const roles: ReadonlySet<string> = new Set(options.roles ?? ['admin'])
  const payloadRoles: ReadonlySet<string> = new Set(options.payloadRoles ?? [])
  const check = async (
    context: DashboardAuthContext,
    permission: Permission,
    fallback: ReadonlySet<string>,
  ): Promise<boolean> => {
    const { actor, permissions } = context
    if (!isPlatformActor(actor)) return false
    if (permissions !== undefined) {
      const decision = await permissions.can(actor, permission, { type: 'system' })
      return decision.allowed === true
    }
    return actor.roles.some((role) => fallback.has(role))
  }
  return {
    authorize: (_request, context) => check(context, QUEUE_DASHBOARD_PERMISSION, roles),
    can: (ability, context) =>
      ability === 'manage'
        ? check(context, QUEUE_MANAGE_PERMISSION, roles)
        : check(context, QUEUE_PAYLOADS_PERMISSION, payloadRoles),
  }
}

/**
 * Build an IP allow-list from addresses and CIDR ranges (`10.0.0.0/8`, `::1`, `fd00::/8`).
 *
 * @throws TypeError on an invalid entry, so a typo can't silently open or close the dashboard
 * @example
 * const list = buildAllowList(['10.0.0.0/8'])
 */
export function buildAllowList(entries: readonly string[]): BlockList {
  const list = new BlockList()
  for (const entry of entries) {
    const [address = '', prefix, extra] = entry.trim().split('/')
    const family = isIP(address)
    if (family === 0 || extra !== undefined)
      throw new TypeError(`ipAllowList: "${entry}" is not an IP address or CIDR range`)
    const type = family === 4 ? 'ipv4' : 'ipv6'
    if (prefix === undefined) {
      list.addAddress(address, type)
      continue
    }
    const bits = Number(prefix)
    if (!/^\d{1,3}$/.test(prefix) || bits > (family === 4 ? 32 : 128))
      throw new TypeError(`ipAllowList: "${entry}" has an invalid prefix length`)
    list.addSubnet(address, bits, type)
  }
  return list
}

/**
 * Is `ip` in the allow-list? IPv4-mapped IPv6 addresses (`::ffff:1.2.3.4`) are unwrapped; an
 * unknown or malformed address is not in it.
 *
 * @example
 * ipAllowed(buildAllowList(['10.0.0.0/8']), '10.1.2.3') // true
 */
export function ipAllowed(list: BlockList, ip: string | undefined): boolean {
  if (ip === undefined || ip === '') return false
  const plain = ip.startsWith('::ffff:') && isIP(ip.slice(7)) === 4 ? ip.slice(7) : ip
  const family = isIP(plain)
  if (family === 0) return false
  return list.check(plain, family === 4 ? 'ipv4' : 'ipv6')
}

/** `localhost`, `127.0.0.1` or `[::1]`, with an optional port. Nothing else. */
const LOOPBACK_HOST = /^(?:localhost|127\.0\.0\.1|\[::1\])(?::(\d{1,5}))?$/i

/**
 * Is `host` exactly a loopback name with an optional port? Lookalikes (`localhost.evil.test`,
 * `127.0.0.1.nip.io`, a trailing dot) are not.
 *
 * @example
 * isLoopbackHost('localhost:3000') // true
 */
export function isLoopbackHost(host: string | null | undefined): boolean {
  if (host === null || host === undefined || host === '') return false
  const match = LOOPBACK_HOST.exec(host.trim())
  if (match === null) return false
  const port = match[1]
  return port === undefined || (Number(port) >= 1 && Number(port) <= 65_535)
}

const LOOPBACK_PEERS: BlockList = (() => {
  const list = new BlockList()
  list.addSubnet('127.0.0.0', 8, 'ipv4')
  list.addAddress('::1', 'ipv6')
  return list
})()

/**
 * Is `ip` a loopback socket address (`127.0.0.0/8`, `::1`, `::ffff:127.x.x.x`)?
 *
 * @example
 * isLoopbackAddress('127.0.0.1') // true
 */
export function isLoopbackAddress(ip: string | null | undefined): boolean {
  if (ip === null || ip === undefined || ip === '') return false
  const family = isIP(ip)
  if (family === 0) return false
  return LOOPBACK_PEERS.check(ip, family === 4 ? 'ipv4' : 'ipv6')
}

/**
 * Is the request addressed to a loopback host, in its `Host` header (when sent) and its URL?
 *
 * @example
 * addressedToLoopback(new Request('http://localhost/_strutvane/queues')) // true
 */
export function addressedToLoopback(request: Request): boolean {
  const header = request.headers.get('host')
  if (header !== null && !isLoopbackHost(header)) return false
  try {
    return isLoopbackHost(new URL(request.url).host)
  } catch {
    return false
  }
}

/** Ask the gate for an extra ability; anything but `true` (or a throw) is "no". */
async function gateCan(
  gate: DashboardGate,
  ability: DashboardAbility,
  context: DashboardAuthContext,
): Promise<boolean> {
  if (gate.can === undefined) return false
  try {
    return (await gate.can(ability, context)) === true
  } catch {
    return false
  }
}

/**
 * Decide whether `request` may use the dashboard, and with which abilities.
 *
 * @example
 * const access = await decideAccess(policy, request, { actor, ip })
 */
export async function decideAccess(
  policy: AccessPolicy,
  request: Request,
  context: DashboardAuthContext,
): Promise<AccessDecision> {
  if (policy.allowList !== undefined && !ipAllowed(policy.allowList, context.ip))
    return { kind: 'hidden' }
  const { gate } = policy
  if (gate !== undefined) {
    let allowed = false
    try {
      allowed = (await gate.authorize(request, context)) === true
    } catch {
      allowed = false
    }
    if (!allowed) return { kind: 'hidden' }
    const [manage, payloads] = await Promise.all([
      gateCan(gate, 'manage', context),
      gateCan(gate, 'payloads', context),
    ])
    return {
      kind: 'allow',
      mode: 'gate',
      actor: context.actor,
      tenant: actorTenant(context.actor),
      manage,
      payloads,
    }
  }
  if (!policy.local) return { kind: 'hidden' }
  // Fail closed: an unknown peer, a non-loopback peer, a foreign Host (DNS rebinding) or a
  // forwarding header (a tunnel or proxy on this machine) never opens local mode.
  if (!isLoopbackAddress(context.ip) || !addressedToLoopback(request) || viaProxy(request))
    return { kind: 'hidden' }
  const tenant = actorTenant(context.actor)
  return {
    kind: 'allow',
    mode: 'local',
    actor: context.actor,
    tenant,
    manage: true,
    payloads: policy.localPayloads === true,
  }
}
