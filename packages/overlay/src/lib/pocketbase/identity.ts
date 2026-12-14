import type { C11nBackend } from '../api'
import { signInUrl } from '../signin'
import { statusOf, type Client } from './client'
import { toMe, toMember, type PbRecord } from './mappers'
import type { Session } from './session'

type Identity = Pick<
  C11nBackend,
  'me' | 'logout' | 'renew' | 'updateMyName' | 'invite' | 'listMembers' | 'revokeMember'
>

/**
 * Who is signed in, and the roster. Identity belongs to the proxy, not the
 * page (ADR 0006): these are c11n hook routes reached through the session
 * cookie, apart from `updateMyName`, which is a plain users-record write.
 */
export function identity(client: Client, session: Session): Identity {
  const { pb, call, request, hookUrl, authUrl } = client

  /**
   * 6.9 sliding sessions. A failure is swallowed on purpose: the old token is
   * still valid until its own expiry, so the worst case is renewing on the
   * next page load. A 401 (the session was revoked between `/me` and this
   * call) has already gone to sign-in via the client.
   */
  async function renew(): Promise<void> {
    try {
      await request(authUrl('/renew'), { method: 'POST', body: {} })
    } catch (err) {
      if (statusOf(err) !== 401) {
        console.warn('c11n: session renewal failed, will retry on the next load', err)
      }
    }
  }

  return {
    async me() {
      let body: PbRecord
      try {
        body = await request<PbRecord>(hookUrl('/me'), { signedOutOk: true })
      } catch (err) {
        // A 401 is an answer, "signed out"; anything else the store must
        // tell apart from it.
        if (statusOf(err) !== 401) throw err
        session.set(null)
        return null
      }
      const me = toMe(body)
      session.set(me)
      // 6.9: the server says whether this session is old enough to renew.
      // Asking here renews once per page load, before the overlay writes.
      if (body.renew === true) await renew()
      return me
    },

    async logout() {
      session.set(null)
      try {
        await request(authUrl('/logout'), { method: 'POST', signedOutOk: true })
      } finally {
        // Leave even if clearing failed: staying on a page the gate will
        // reject on the next request is worse than one extra sign-in.
        location.assign(signInUrl('signed-out'))
      }
    },

    renew,

    async updateMyName(name) {
      const me = session.require()
      // The users update rule lets an account write its own record; the hooks
      // refuse every privileged field and normalise the name.
      const rec = await call(() => pb.collection('users').update(me.id, { name, nameConfirmed: true }))
      session.set({ ...me, name: rec.name, nameConfirmed: true })
      return rec.name
    },

    async invite(email, role, name) {
      const res = await request<{ link?: string; expiresAt?: string }>(hookUrl('/invite'), {
        method: 'POST',
        body: name ? { email, role, name } : { email, role },
      })
      if (!res.link) throw new Error('Invite returned no link')
      return { link: res.link, expiresAt: res.expiresAt ?? '' }
    },

    async listMembers() {
      const { items = [] } = await request<{ items?: PbRecord[] }>(hookUrl('/members'))
      return items.map(toMember)
    },

    async revokeMember(id) {
      await request(hookUrl(`/members/${encodeURIComponent(id)}/revoke`), { method: 'POST', body: {} })
    },
  }
}
