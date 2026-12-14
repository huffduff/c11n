import type { C11nBackend } from '../api'
import { createClient } from './client'
import { identity } from './identity'
import { createProjects } from './projects'
import { realtime } from './realtime'
import { createSession } from './session'
import { threads } from './threads'

/**
 * The v1 `C11nBackend`: PocketBase behind the c11n proxy.
 *
 * `baseUrl` is the same-origin PocketBase mount the proxy serves. It is the
 * only coupling to remove if the overlay is ever delivered another way
 * (ADR 0002).
 */
export function createPocketBaseBackend(baseUrl = '/__c11n/pb'): C11nBackend {
  const session = createSession()
  const client = createClient(baseUrl, session.expire)
  const projects = createProjects(client)

  return {
    ...identity(client, session),
    ...threads(client, session, projects),
    ...realtime(client, projects),
  }
}
