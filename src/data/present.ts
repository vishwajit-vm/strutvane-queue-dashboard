/**
 * What the API sends about a job: built from rows the source read, with the caller's abilities
 * applied. This is the one place that decides what leaves the server, so:
 *
 * - **Job data** (`data`, and the data of chain steps and batch callbacks) is included only when
 *   the caller may see payloads, and then only redacted (`redact.ts`). Otherwise the answer says
 *   `payload: 'hidden'`.
 * - **The tenant** of a job is shown to platform callers only (a tenant caller only ever sees its
 *   own jobs, so the field would tell it nothing).
 * - **Unverified rows** (edited in the database, or signed with a retired key) show their id,
 *   connection, queue and timings only: nothing from the envelope, which can't be trusted.
 * - **Errors**: everyone who may view sees the error name and code. The message and stack can quote
 *   the data that caused the failure (a duplicate e-mail, a rejected value), so they are part of
 *   the payload: shown only with the payloads ability, redacted again and bounded (messages 500
 *   characters in lists, 2,000 in the detail; stacks only in the detail).
 * - Unique-lock owners and keys are never sent (the key embeds a hash of the job's unique key).
 *
 * @module
 */
import type { ChainStep, Envelope, FailedJobError } from '@strutvane/framework/queue'
import type { Redactor } from '../redact.ts'
import type { Decoded, FailedRow, QueuedRow } from './source.ts'

/** What the caller may see. */
export interface Visibility {
  /** Show (redacted) job data. */
  readonly payloads: boolean
  /** A platform caller (sees tenant ids). */
  readonly platform: boolean
  readonly redactor: Redactor
}

/** The name shown for a job whose envelope can't be trusted. */
export const UNVERIFIED = '(unverified)'

function envelopeOf(decoded: Decoded): Envelope | undefined {
  return decoded.verified ? decoded.envelope : undefined
}

function common(decoded: Decoded, view: Visibility): Record<string, unknown> {
  if (!decoded.verified) return { verified: false, job: UNVERIFIED, reason: decoded.reason }
  const envelope = decoded.envelope
  return {
    verified: true,
    job: envelope.job,
    ...(view.platform && envelope.tenantId !== undefined ? { tenantId: envelope.tenantId } : {}),
    ...(envelope.batch === undefined ? {} : { batchId: envelope.batch.id }),
    ...(envelope.chain === undefined || envelope.chain.length === 0
      ? {}
      : { chained: envelope.chain.length }),
  }
}

function error(
  failure: FailedJobError,
  view: Visibility,
  max: number,
  stack: boolean,
): Record<string, unknown> {
  const head = {
    name: view.redactor.text(failure.name, 128),
    ...(failure.code === undefined ? {} : { code: view.redactor.text(failure.code, 128) }),
  }
  if (!view.payloads) return { ...head, details: 'hidden' }
  return {
    ...head,
    message: view.redactor.text(failure.message, max),
    ...(stack && failure.stack !== undefined
      ? { stack: view.redactor.text(failure.stack, 8000) }
      : {}),
  }
}

/**
 * A queued job for a list.
 *
 * @example
 * presentQueued(row, { payloads: false, platform: true, redactor })
 */
export function presentQueued(row: QueuedRow, view: Visibility): Record<string, unknown> {
  return {
    id: row.id,
    connection: row.connection,
    queue: row.queue,
    state: row.state,
    attempts: row.attempts,
    availableAt: row.availableAt,
    ...(row.reservedUntil === undefined ? {} : { reservedUntil: row.reservedUntil }),
    createdAt: row.createdAt,
    ...common(row.decoded, view),
  }
}

/**
 * A failed job for a list.
 *
 * @example
 * presentFailed(row, view)
 */
export function presentFailed(row: FailedRow, view: Visibility): Record<string, unknown> {
  const envelope = envelopeOf(row.decoded)
  return {
    id: row.id,
    connection: row.connection,
    queue: row.queue,
    state: 'failed',
    failedAt: row.failedAt,
    ...common(row.decoded, view),
    // The failed_jobs `job` column is unsigned: prefer the verified envelope's name.
    job: envelope?.job ?? UNVERIFIED,
    error: error(row.error, view, 500, false),
  }
}

function step(value: ChainStep, view: Visibility): Record<string, unknown> {
  return {
    job: value.job,
    ...(value.queue === undefined ? {} : { queue: value.queue }),
    ...(value.connection === undefined ? {} : { connection: value.connection }),
    ...(value.delaySeconds === undefined ? {} : { delaySeconds: value.delaySeconds }),
    ...(view.payloads ? { data: view.redactor.value(value.data) } : {}),
  }
}

/**
 * Everything about one job the caller may see.
 *
 * @example
 * presentDetail(row, view)
 */
export function presentDetail(
  row: QueuedRow | FailedRow,
  view: Visibility,
): Record<string, unknown> {
  const base = row.kind === 'queued' ? presentQueued(row, view) : presentFailed(row, view)
  const envelope = envelopeOf(row.decoded)
  const extra: Record<string, unknown> =
    row.kind === 'failed' ? { error: error(row.error, view, 2000, true) } : {}
  if (envelope === undefined) return { ...base, ...extra, payload: 'unverified' }
  return {
    ...base,
    ...extra,
    dispatchedAt: envelope.dispatchedAt,
    ...(envelope.notBefore === undefined ? {} : { notBefore: envelope.notBefore }),
    tries: envelope.tries,
    timeout: envelope.timeout,
    backoff: envelope.backoff,
    ...(envelope.retryUntil === undefined ? {} : { retryUntil: envelope.retryUntil }),
    ...(envelope.chain === undefined ? {} : { chain: envelope.chain.map((s) => step(s, view)) }),
    ...(envelope.chainCatch === undefined ? {} : { chainCatch: step(envelope.chainCatch, view) }),
    ...(envelope.batch === undefined
      ? {}
      : {
          batch: {
            id: envelope.batch.id,
            allowFailures: envelope.batch.allowFailures,
            ...(envelope.batch.onSuccess === undefined
              ? {}
              : { onSuccess: step(envelope.batch.onSuccess, view) }),
            ...(envelope.batch.onFailure === undefined
              ? {}
              : { onFailure: step(envelope.batch.onFailure, view) }),
            ...(envelope.batch.onFinish === undefined
              ? {}
              : { onFinish: step(envelope.batch.onFinish, view) }),
          },
        }),
    ...(envelope.unique === undefined ? {} : { unique: { until: envelope.unique.until } }),
    ...(view.payloads
      ? { payload: 'shown', data: view.redactor.value(envelope.data) }
      : { payload: 'hidden' }),
  }
}
