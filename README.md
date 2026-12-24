# Nadu Wedding Planner · 나두 웨딩 플래너

A wedding & first-home budget planner for couples: budget plan with venue comparison, checklist,
spending & family split, guests, gift money, vendor quotes, version history and exports.
One Cloudflare Worker serves the page (`public/`) and the API (`src/worker.js`); data lives in D1.

## Accounts and plans

- **Public sign-up** with email + password (no invite code). Sign-ups are rate-limited per IP; set
  `TURNSTILE_SITEKEY` (var) and `TURNSTILE_SECRET` (secret) to add Cloudflare Turnstile bot protection.
- Each couple works in a **plan**. Members: **owner** (names, invites, members), **editor**, **viewer**
  (read-only, e.g. parents). Owners invite with a single-use code/link valid for 7 days.
- Every data request names its plan (`X-Plan-Id`) and is checked against membership on the server;
  the tests include attempts to read, write, export or restore across plans.
- **Access:** new plans get a free trial (`TRIAL_DAYS`, default 14). After that the plan is read-only
  (viewing and export still work) until an admin records a payment in the **Admin** tab
  (+30 days / +1 year). **AI features** are a separate paid switch per plan; admins always have them.
- **Admin:** the first account on an empty site, or the original owner after migration.
- **Password reset** by email via [Resend](https://resend.com): set secrets `RESEND_API_KEY` and
  `MAIL_FROM` (e.g. `Nadu Wedding Planner <noreply@yourdomain>`). Without them, the admin can create a
  reset link in the Admin tab and pass it on.
- Optional var `CONTACT_EMAIL` is shown to couples whose access has ended.
- **Documents tab** (서류함): quotes, contracts, receipts and other files (PDF, images, HWP, Word, Excel, text), up to
  5 MB each, linked to a venue, vendor, 스드메 listing, car or expense; venue and car cards take files directly. The list
  is the synced `documents` section; files are `doc-…` plan files, stored in 700 KB parts in `plan_files` (a D1 value is
  capped at 2 MB), sharing the plan's 40 MB / 400-file storage with 스드메 photos. The JSON export holds the list only;
  the full backup includes the files.
- **Contact & contract window:** every venue, vendor, 스드메 listing and car can hold `contact` (person, phone, email, kakao,
  site, addr) and `contract` (status, signed, total, deposit, due, terms), edited together with its files.
  An expense (`vendorId`, or `ref` for a venue/car) or a 스드메 listing in the vendor list (`sdmRef`) shows that vendor's
  record and files: `homeOf(link)` decides whose record is used.
- **스드메 in the budget:** the budget reads the 스드메 tab's picks live (`NaduSdm.comboParts` → `sdmBudget()`); nothing is copied.
  Each part counts once: the pick, or else the typed non-venue lines for that part (matched by name in `sdmPart`, or set
  on the line as `sdm`).
- **Payments:** every payment is an expense with an optional `due` date. The dashboard's upcoming payments and each
  contract's paid / left / next date are read from them (`payOf`). A budget line can take its amount from an expense (`exp`).
- **Sign-up:** `SIGNUP_OPEN=false` (current setting) lets only people with a valid invite code make an account.
- **Archive:** venues, cars, vendors, 스드메 listings and documents are archived (`archived: <time>` on the record), which
  takes them out of lists, comparisons and totals. Permanent delete exists only inside an archive.
- Users can delete their account in Settings; a plan whose last member leaves is deleted with its data.

## Environments

| | Worker | Database | Deployed by |
|---|---|---|---|
| Live | `nadu-wedding` | `nadu-wedding-db` | push to `main` |
| Staging | `nadu-wedding-staging` | `nadu-wedding-staging-db` | push to `staging` |

GitHub Actions deploys with the repo secrets `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`.
Staging pages show a yellow **STAGING** bar.

## Database changes

`schema.sql` is the full schema for a brand-new database. Existing databases are upgraded with the
files in `migrations/`, run once, **before** deploying code that needs them:

```bash
npm run migrate:staging   # staging database
npm run migrate           # live database
```

`0002_plans.sql` is additive: it moves the original shared plan into plan #1 (its first account becomes
owner and admin) and leaves the old `docs`/`history` tables untouched for rollback.

## Release checklist (staging → live)

1. Test on staging.
2. Back up live: sign in on the live site and click **Full backup (.sql)** (Admin tab, or History →
   Export on the original two-person version). The command-line equivalent is
   `npx wrangler d1 export nadu-wedding-db --remote --output backup.sql`.
3. Run pending migrations on live (`npm run migrate`).
4. Merge `staging` into `main` and push; GitHub Actions deploys.

## Backups and restore

The in-app **Full backup** downloads `nadu-wedding-<env>-backup-<date>.sql`: every account (password
hashes, not passwords), plan, member, invite, section and history entry. Sign-in sessions and rate-limit
counters are left out, so after a restore everyone just signs in again. Restore into either database:

```bash
npx wrangler d1 execute nadu-wedding-db --remote --file nadu-wedding-production-backup-YYYYMMDD-HHMM.sql
```

Long values are split over several statements, because D1 refuses statements over 100 KB. A complete backup ends with a
`-- rows:` line. The file recreates any missing tables and overwrites rows with the same ids, so it works on an empty
database or on top of the current one. D1 Time Travel (`npx wrangler d1 time-travel restore`) can also
roll the database back to any minute in the last 30 days.

## Develop

```bash
npm install
npm test          # API + migration tests (Node 22.5+)
npm run dev       # local Worker with a local database
```
