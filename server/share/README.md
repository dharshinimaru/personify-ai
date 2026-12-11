# Personify sharing endpoint

Receives the opt-in data described in [PRIVACY.md](../../PRIVACY.md). Not deployed yet, and not part of the npm package.

| Path | Method | What |
| --- | --- | --- |
| `/api/ingest` | POST | One batch (gzip JSON, at most 1 MB). Unknown fields are refused. 30 requests per install per hour. |
| `/api/delete` | POST | `{"installId": "..."}`. Removes everything held under that id. |
| `/api/summary` | GET | Totals across installs. Needs `Authorization: Bearer $ADMIN_TOKEN`. |

## Deploy (founder)

Do these from this folder (`server/share`). They create a project and a database in your Vercel account.

1. **Create the project.**

   ```bash
   cd server/share
   npm install
   npx vercel login
   npx vercel link        # create a new project, name it personify-share, root is this folder
   ```

2. **Add a Postgres database.** In the Vercel dashboard: the project, then Storage, then Create Database, then a Postgres provider (Neon). Connect it to the project. Check under Settings, Environment Variables that `DATABASE_URL` exists. Use the pooled connection string.

3. **Set the admin token** (16 characters or more; without it `/api/summary` stays closed).

   ```bash
   openssl rand -hex 32                      # copy the output
   npx vercel env add ADMIN_TOKEN production
   ```

4. **Create the tables.** Either paste `schema.sql` into the database's SQL editor, or:

   ```bash
   psql "$DATABASE_URL" -f schema.sql
   ```

5. **Deploy.**

   ```bash
   npx vercel deploy --prod
   ```

6. **Check it.**

   ```bash
   curl -s -H "Authorization: Bearer $ADMIN_TOKEN" https://<your-address>/api/summary
   curl -s -X POST https://<your-address>/api/ingest -d '{}'   # expect an error naming a missing field
   ```

   Vercel's Deployment Protection must be off for the production address, or clients get a login page.

## Point the client at it

The client's default is `https://personify-share.vercel.app/api/ingest`, in `src/share/send.ts` (`DEFAULT_SHARE_URL`). **That address is a placeholder.** Before publishing a version with sharing:

- If your project got exactly that address, nothing to change.
- If not, change `DEFAULT_SHARE_URL` and publish. Until you own that name, someone else could claim it and receive the data, so do this before any release.

To try another address without a release:

```bash
export PERSONIFY_SHARE_URL=https://<your-address>/api/ingest
```

The background service reads it when it starts, so set it before `personify init`. `delete` is found beside `ingest`. Only HTTPS is accepted (plain HTTP for `127.0.0.1`).

## Worth doing once it is live

- The per-install limit doesn't stop someone sending under many made-up ids. Add a Vercel Firewall rate limit on `/api/*`.
- Vercel keeps request logs with IP addresses. Keep their retention short, and never add logging of request bodies.
- Decide how long to keep rows, and delete older ones on a schedule.

## Changing what is collected

`lib/schema.ts` is a copy of `src/share/schema.ts`; a test fails if they differ. After changing the original run `npm run sync-schema`, raise `CONSENT_VERSION` if more is collected (people are then asked again), update `PRIVACY.md`, and deploy the endpoint before releasing the client.
