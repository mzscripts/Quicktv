# Quicktv Cloudflare Media Worker

This project is an optional media data plane for Quicktv. It is not deployed automatically.

## Secrets

Configure these with Wrangler secrets/environment variables:

- `MEDIA_CAPABILITY_SECRET`: HMAC-SHA256 secret shared by Quicktv's control plane.
- `UPSTREAM_ALLOWED_ORIGINS`: JSON array of exact authorized upstream origins.
- `UPSTREAM_AUTHORIZATION`: optional authorization header value.
- `CORS_ALLOWED_ORIGIN`: exact browser page origin, for example `https://quicktv.example`.
- `UPSTREAM_ALLOWED_ORIGINS`: JSON array of exact upstream origins.
- `ALLOW_HTTP_TEST_ORIGINS`: set to `1` only for explicit local HTTP test environments.
- `MEDIA_MAX_CONCURRENT_REQUESTS`: optional request concurrency limit.

Do not put secrets or signed upstream URLs in `wrangler.toml`.

## Local development

```bash
npm install
npm run dev
npm test
```

For a local synthetic source, set `UPSTREAM_BASE_URL` to an authorized HTTP(S) origin.

## Deployment

```bash
npx wrangler secret put MEDIA_CAPABILITY_SECRET
npx wrangler secret put UPSTREAM_BASE_URL
npx wrangler secret put UPSTREAM_AUTHORIZATION
npx wrangler deploy
```

The worker accepts AES-GCM encrypted, HMAC-authenticated capabilities. Payload claims are `sid`, `exp`, `origin`, `manifestPath`, `basePath`, `resourceMode`, `resources`, and `ops`. Resources are restricted to an exact manifest, a normalized path prefix, or a bounded manifest directory.

No browser-facing or Worker capability contains upstream credentials. Render restarts do not invalidate a valid independently signed capability.
