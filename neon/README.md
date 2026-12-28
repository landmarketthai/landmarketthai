# Neon backend

LandmarketThai now uses Neon for the production PostgreSQL database and Managed Better Auth.

## Production

- Project: `LandmarketThai`
- Region: Singapore (`aws-ap-southeast-1`)
- Database: `landmarketthai`
- Branch: `production`
- Auth: Neon Managed Better Auth with Google OAuth

## App configuration

Server-side database access uses `DATABASE_URL`. Never expose this value with a `NEXT_PUBLIC_` prefix or commit it to Git.

Browser authentication uses the public Neon Auth endpoint. `NEXT_PUBLIC_NEON_AUTH_URL` is an optional override; the production endpoint is also defined in `src/lib/auth/client.ts` because it is not a credential.

Public and CRM database writes run server-side through `@neondatabase/serverless`. The Neon Data API is enabled, but the `anonymous` role has no direct table privileges, so application tables are not exposed for anonymous reads or writes through that API.

## Legacy Supabase

The former Supabase project was paused. Application source code no longer imports Supabase clients or relies on Supabase environment variables. The old `supabase/schema.sql` is retained only as historical migration reference and must not be treated as the current production schema.

## Public read cache

Public pages read through `src/lib/public-cache.ts` (Next.js data cache, 1 hour; provinces 24 hours). Admin publish, sold, archive, relist and buyer-demand actions expire it immediately.

Changes made directly in SQL (price edits, hiding a row, blog posts, provinces, withdrawn consent) do **not**. Expire the matching tag right after committing:

```
vercel cache dangerously-delete --tag public-listings,public-demands,public-posts,public-provinces
```

Without that, the old value can stay up to the TTL, and the first visitor after it can still see it once. Use `dangerously-delete` rather than `invalidate`: the latter serves the old value once more.

`npm run test:cache` proves this against a real Next.js build and a local in-memory PostgreSQL. It needs `npm install --no-save @electric-sql/pglite`.
