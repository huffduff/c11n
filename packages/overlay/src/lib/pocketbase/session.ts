import { goToSignIn } from '../signin'
import type { Me } from '../types'

/**
 * The signed-in user as of the last `me()`. Writes need the author id, and
 * the SDK has no auth record to read it from: the proxy authenticates every
 * request, not a token this page holds.
 */
export interface Session {
  set(user: Me | null): void
  /** The signed-in user, or throw. Writes stamp `author` with this id. */
  require(): Me
  /** The cookie died mid-use: forget the user and go to sign-in, once. */
  expire(): void
}

export function createSession(): Session {
  let user: Me | null = null
  let redirecting = false

  return {
    set(next) {
      user = next
    },
    require() {
      if (!user) throw new Error('c11n: not signed in')
      return user
    },
    expire() {
      user = null
      if (redirecting) return
      redirecting = true
      goToSignIn('expired')
    },
  }
}
