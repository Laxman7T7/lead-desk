# Incident Reports — Lead Desk

This document covers the six reported issues in Lead Desk: how each was investigated, its root cause, the fix applied, and how it is verified by tests.

---

## 1. Late-night leads missing from the next morning's summary

- **Reported symptom:** *"Leads that come in late at night are missing from the next morning's summary."*
- **How we found it:** Inspected `server/lib/digest.js` (`digestWindow`) and the production notes in `README.md` (AWS Lambda in `ap-south-1`, scheduler calling `POST /api/internal/digest` at 9:00 AM IST).
- **Root cause:** In `digestWindow(now)`, `end` explicitly specified the IST offset (`${ymd}T23:59:59.999+05:30`), but `start` omitted it (`new Date(\`${ymd}T00:00:00\`)`), assuming the server's local timezone is IST. When the process timezone is UTC (as on AWS Lambda), `start` resolves to `00:00:00Z` (`05:30 AM IST`), excluding leads created between `00:00` and `05:30 AM IST`.
- **Fix:** Updated `server/lib/digest.js` to introduce `istDayRange(date)` with an explicit `+05:30` offset on both `start` (`${ymd}T00:00:00+05:30`) and `end` (`${ymd}T23:59:59.999+05:30`), making the window independent of the host OS timezone.
- **Verification:** Added a test in `test/leads.test.js` that runs `runDigest` in a `TZ=UTC` subprocess with a lead created at `00:30 AM IST` (`19:00:00Z` the previous UTC day). It failed before the fix (`count: 0`) and passes after (`count: 1`).

---

## 2. "Leads today" counter drops back to zero on the live site

- **Reported symptom:** *"The Leads today counter sometimes drops back to zero on the live site. It works fine on the developer's laptop."*
- **How we found it:** Inspected `server/app.js` around `GET /api/stats` and `POST /api/leads`, alongside the production notes explaining that AWS Lambda runs multiple concurrent instances and freezes/shuts down idle ones.
- **Root cause:** `leadsToday` and `counterDay` were stored in in-memory JavaScript variables inside `createApp`. Each Lambda instance kept its own counter starting at `0`, and `toDateString()` relied on the server's local timezone rather than IST.
- **Fix:** Removed the in-memory `leadsToday` / `counterDay` state from `server/app.js`. `GET /api/stats` now queries SQLite directly for leads whose `created_at` falls within today's IST day bounds (`istDayRange(clock())`). `POST /api/leads` also persists `clock().toISOString()` as `created_at` for consistency across production and clock-injected tests.
- **Verification:** Added a test in `test/leads.test.js` that creates a lead via one `createApp` instance and queries `GET /api/stats` on a second `createApp` instance sharing the same database. It failed before the fix (`0`) and passes after (`1`).

---

## 3. Leads list takes several seconds to load

- **Reported symptom:** *"The leads list takes several seconds to load now that we have a few hundred leads."*
- **How we found it:** Inspected `GET /api/leads` in `server/app.js` and the production note that every SQLite query is a ~10 ms network round trip.
- **Root cause:** Classic N+1 query pattern. `GET /api/leads` fetched all leads in 1 query and then executed 2 additional queries per lead inside `leads.map(...)` (one for `users.name` and one for `COUNT(*) FROM notes`). With 400 leads, this triggered ~801 sequential queries (~8 seconds at 10 ms per round trip).
- **Fix:** Replaced the loop with a single `SELECT` query in `server/app.js` using `LEFT JOIN users` and `LEFT JOIN notes` with `GROUP BY leads.id`. Also added indexes on `notes(lead_id)` and `leads(created_at)` in `server/migrations/004_fixes.sql`.
- **Verification:** Added a test in `test/leads.test.js` that inserts 30 leads, counts `db.prepare` calls during `GET /api/leads`, and asserts `<= 3` queries. It failed before the fix (`32` queries) and passes after (`2` queries).

---

## 4. Sales manager can see Accounts team leads

- **Reported symptom:** *"A sales manager says she can see leads that belong to the Accounts team."*
- **How we found it:** Inspected `server/lib/access.js` (`leadScope`) and its usage in `server/app.js`.
- **Root cause:** In `server/lib/access.js`, `manager` was grouped with `admin` (`if (user.role === 'admin' || user.role === 'manager') return { where: '1 = 1', params: [] };`), granting managers access to all teams instead of only their own team. Additionally, `GET /api/leads/:id` and `POST /api/leads/:id/notes` did not apply `leadScope` at all.
- **Fix:** Updated `leadScope` in `server/lib/access.js` so `manager` is scoped to `leads.team = ?` with `[user.team]`. Added a `findScopedLead` helper in `server/app.js` and enforced `leadScope` on `GET /api/leads/:id` and `POST /api/leads/:id/notes` as well.
- **Verification:** Added a test in `test/leads.test.js` for a `sales` manager querying `GET /api/leads` and `GET /api/leads/:id` on an `accounts` lead. It failed before the fix (returned both teams' leads) and passes after (only `sales` leads visible; `404` on `accounts` lead detail).

---

## 5. Notes on every lead show up empty after the latest migration

- **Reported symptom:** *"After the latest database migration, the notes on every lead show up empty."*
- **How we found it:** Inspected `server/migrations/002_notes.sql`, `server/migrations/003_notes_content.sql`, `server/app.js`, and `server/seed.js`.
- **Root cause:** `003_notes_content.sql` added `content TEXT` to `notes` and ran `UPDATE notes SET content = body WHERE content IS NOT NULL;`. Because `content` was newly added, it was `NULL` on every existing row, so the `UPDATE` matched 0 rows. Meanwhile, `GET /api/leads/:id` selected `notes.content AS text`, and `server/seed.js` only populated `body`.
- **Fix:** Following the rule not to edit already-applied migrations (`001`–`003`), added `server/migrations/004_fixes.sql` with `UPDATE notes SET content = body WHERE content IS NULL;`. Also updated `GET /api/leads/:id` to use `COALESCE(notes.content, notes.body) AS text` as defense-in-depth, and updated `server/seed.js` to populate `content` as well.
- **Verification:** Added a test in `test/leads.test.js` that inserts a pre-003 style note row (only `body` populated) and fetches `GET /api/leads/:id`. It failed before the fix (`null`) and passes after (`'Called client'`).

---

## 6. Duplicate thank-you messages and duplicate leads

- **Reported symptom:** *"Some people get our thank-you message twice, and their lead shows up twice in the list."*
- **How we found it:** Inspected `POST /api/leads` in `server/app.js`, `web/src/EnquiryForm.jsx`, and `server/migrations/001_init.sql`.
- **Root cause:** Three contributing issues:
  1. `EnquiryForm.jsx` did not disable the Send button while submitting, allowing double-taps on slow connections to fire concurrent `POST /api/leads` requests with the same `submission_id`.
  2. `leads.submission_id` had no `UNIQUE` constraint/index in SQLite, and `POST /api/leads` never checked for duplicate `submission_id` values.
  3. `POST /api/leads` called `await mailer.send(...)` **before** inserting into `leads`, so even with a pre-check, two concurrent requests could both send the email during the async `mailer.send` delay.
- **Fix:**
  1. Added a partial unique index `idx_leads_submission_id` on `leads(submission_id) WHERE submission_id IS NOT NULL` in `server/migrations/004_fixes.sql`.
  2. Updated `POST /api/leads` in `server/app.js` to insert into `leads` first using `ON CONFLICT(submission_id) WHERE submission_id IS NOT NULL DO NOTHING`. If `result.changes === 0`, it returns the existing lead ID (`200`) without sending a second email; only a newly inserted lead triggers `mailer.send`.
  3. Updated `web/src/EnquiryForm.jsx` to track `sending` state and disable the submit button while a request is in flight.
- **Verification:** Added a test in `test/leads.test.js` sending two concurrent `POST /api/leads` requests with the same `submission_id`. It failed before the fix (`2` leads, `2` outbox emails) and passes after (`1` lead, `1` outbox email, same lead ID returned).
