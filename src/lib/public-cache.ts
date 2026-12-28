import { cache } from "react";
import { revalidateTag, unstable_cache } from "next/cache";

export type PublicTag = "public-listings" | "public-demands" | "public-posts" | "public-provinces";

/** In-app mutations invalidate immediately; this TTL only bounds edits made directly in SQL. */
export const PUBLIC_CACHE_SECONDS = 3600;

// Reading this lowers the enclosing ISR page's lifetime, so a fallback rendered during a
// database outage is retried after a minute instead of being kept for the full TTL.
const shortenPageLifetime = unstable_cache(async () => true, ["public-read-failed"], { revalidate: 60 });

/**
 * Cached read of public, non-personalised data. `read` must throw on failure: errors are never
 * stored, and an expired entry keeps serving its last good value while the database is down.
 */
export function publicRead<Args extends unknown[], Result>(
  tag: PublicTag,
  key: string,
  read: (...args: Args) => Promise<Result>,
  seconds = PUBLIC_CACHE_SECONDS,
): (...args: Args) => Promise<Result> {
  const cached = unstable_cache(read, [key], { revalidate: seconds, tags: [tag] });
  // React cache: layout, footer, metadata and page share one read per render.
  return cache(async (...args: Args) => {
    try {
      return await cached(...args);
    } catch (error) {
      await shortenPageLifetime();
      throw error;
    }
  });
}

/** Expires the data and every ISR page/sitemap rendered from it. Call after the write has committed. */
export function invalidatePublic(tag: PublicTag): void {
  revalidateTag(tag);
}
