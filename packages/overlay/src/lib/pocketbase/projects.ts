import type { Client } from './client'

/**
 * The overlay works with project *slugs* (`window.__C11N_PROJECT`, e.g.
 * 'default'). PocketBase stores `comments.project` as a relation holding the
 * project *record id*, so sending a slug fails validation
 * (missing_rel_records). The translation happens here, at the edge, so
 * `C11nBackend` stays slug-based.
 */
export interface Projects {
  /** The record id for a slug. Looked up once per slug; a failure is retried next call. */
  idOf(slug: string): Promise<string>
  /** The slug for a record id `idOf` has resolved, else the id unchanged. */
  slugOf(id: string): string
}

export function createProjects({ pb, call }: Client): Projects {
  // Caching the promise, not the id, lets concurrent callers share one lookup.
  const idBySlug = new Map<string, Promise<string>>()
  const slugById = new Map<string, string>()

  return {
    idOf(slug) {
      let pending = idBySlug.get(slug)
      if (!pending) {
        pending = call(() =>
          pb.collection('projects').getFirstListItem(pb.filter('slug = {:slug}', { slug })),
        ).then(
          (rec) => {
            slugById.set(rec.id, slug)
            return rec.id
          },
          (err: unknown) => {
            // Don't cache a failure (e.g. a lookup before sign-in).
            idBySlug.delete(slug)
            throw err
          },
        )
        idBySlug.set(slug, pending)
      }
      return pending
    },
    slugOf(id) {
      return slugById.get(id) ?? id
    },
  }
}
