# Plan: nightly job agent (Pakistan jobs → Career Reads)

Status: **Phase 1 built** on branch `feature/job-agent` (API and admin), tested, not merged. Phases 2–4 are next.

## 1. What we're building

A Claude agent runs every night. It finds **50+ new jobs in Pakistan**, writes each one up in Career Reads' format, and adds them to the admin panel. The website shows them like any other job. Then it stops until the next night.

1. **Finds jobs** with Google searches, limited to Pakistan and to the last 7 days.
2. **Opens the original posting** (the employer's own page) and reads the real details.
3. **Writes the job post** in Career Reads' style: title, company, city, work model, job type, category, experience, salary (if given) and a description in its own words.
   Every agent job has **both ways to apply**: **Apply on Career Reads**, and **Apply on company site**, which links to the original posting (its own apply link, or the posting itself).
4. **Sends the batch to the API**, which checks every field, skips duplicates and saves the jobs.
5. **Reports**: "Created 52, skipped 9 duplicates, 3 rejected (reasons)".

Companies that post their own jobs are not affected. Their flow stays exactly as it is.

## 2. Where jobs come from

| Use | Don't use |
| --- | --- |
| Company career pages (found through Google) | LinkedIn |
| Public ATS boards: Greenhouse, Lever, Workable, Recruitee, BambooHR | Indeed, Rozee.pk, Mustakbil and other job boards (their terms forbid copying listings, and they block bots) |
| Government jobs: NJP (njp.gov.pk), FPSC, PPSC, SPSC, KPPSC | Posts that are only images or WhatsApp forwards |
| Later, if wanted: Jooble / Careerjet publisher APIs (built for syndication) | |

A job board can still be used to **discover** that a company is hiring. The agent then posts from the company's own page and never copies a board's text.

**Quality rules.** A job is skipped when:
- it was posted more than 14 days ago, or its deadline has passed
- there is no clear company name or no real apply link/email
- it shows scam signs: a fee to apply, WhatsApp-only contact, "earn from home" with no company
- it is outside Pakistan (remote roles open to Pakistan are allowed)
- its link is already on Career Reads (duplicate)

## 3. How it fits the current system

| Already exists | How the agent uses it |
| --- | --- |
| `POST /jobs` and `parseJobBody` / `jobSchema` ([job-input.ts](../src/jobs/job-input.ts)) | The import endpoint reuses the same validation, so agent jobs follow exactly the rules the admin form does |
| Draft / Live tabs and bulk publish (`POST /jobs/bulk`, up to 100) | Agent jobs arrive as **drafts**. You review them in the morning and publish them in bulk |
| Jobs with no `companyId` = posted by Career Reads | Agent jobs are Career Reads jobs that show the real employer's name. Apply goes to the employer's link |
| Audit log | Every import is logged under a "Job Agent" user |
| Website revalidation | One refresh after each batch (not one per job), only when jobs are published |

**What's missing (built in Phase 1):**
- A way for an unattended agent to sign in. Today only people sign in, with 15-minute tokens.
- A duplicate check. Jobs are only identified by slug, so the same job could be saved twice under slightly different titles.

## 4. Phases

### Phase 1: API, import endpoint (branch `feature/job-agent`)

1. **Migration `0013_job_sources.sql`**
   - `jobs.source_url text unique`: the original posting's URL, normalized (no tracking parameters, no trailing slash).
   - `jobs.source text`: where it came from (`company-site`, `ats`, `government`, `jooble`…).
   - Both are null for jobs made in the admin, so existing jobs are untouched.
2. **New env vars** (in [env.ts](../src/config/env.ts), `.env.example` and the README)
   - `JOB_IMPORT_API_KEY`: at least 32 characters. Unset = the endpoint is off.
   - `JOB_IMPORT_USER_EMAIL`: the "Job Agent" editor account the imports run as (audit log, `created_by`). Created once: see Phase 4. Nobody signs in with it.
3. **`POST /jobs/import`** (new `JobImportGuard`; the key is sent as `X-Job-Import-Key` and compared in constant time)
   - Body: `{ jobs: [...] }`, 1–60 jobs. Each job uses the same fields as the admin form plus `sourceUrl` and `source`.
   - For each job: normalize `sourceUrl` → skip if it already exists → `parseJobBody` → check the category → make the slug unique (`-2`, `-3`… instead of failing) → insert.
   - Apply options: `onsiteApply` is always on, and `applyUrl` is the posting's own apply link or, if none is given, `sourceUrl`. A job without a source link is rejected.
   - What it **can't** do: it always saves jobs as drafts unless `JOB_IMPORT_AUTO_PUBLISH=true`. It never sets `featured`, screening questions or `companyId`. It can't edit or delete existing jobs.
   - Response: `{ created: [{slug, title}], duplicates: [{sourceUrl}], rejected: [{index, title, errors}] }`. One bad job never stops the rest.
   - Rate limit: 10 calls an hour per key (reuses `RateLimitService`).
4. **`GET /jobs/import/known?days=30`** (same key): source URLs saved in the last 30 days, so the agent can skip known jobs *before* spending effort writing them up.
5. **Admin (small):** a "Source" link on the job page, and an **Agent** filter on the jobs list, so you can review just the agent's drafts.
6. **Tests:** unit tests for URL normalization and slug suffixing. E2E tests for: the key is required, drafts by default, duplicates skipped, one invalid job rejected without blocking the rest, and the forbidden fields are ignored. `npm run check` passes.

### Phase 2: the agent

1. **`agent/` folder** in this repo:
   - `agent/JOB_AGENT.md`: the agent's instructions (sources, Google queries by city and category, quality rules, writing style, category mapping, the JSON format).
   - `agent/post-jobs.ts`: reads the night's `jobs.json`, calls `/jobs/import/known` and `/jobs/import` in batches of 50, and prints the report. The agent never handles the key directly; the script reads it from the environment.
2. **Searches:** rotated each night over the main cities (Karachi, Lahore, Islamabad/Rawalpindi, Faisalabad, Peshawar, Multan, remote) × the job categories. For example, `site:boards.greenhouse.io Pakistan`, `"careers" "Lahore" "apply" 2026`, `site:njp.gov.pk`.
3. **Writing:** title cleaned up (no "URGENT!!"). The description is 120–300 words, rewritten in Career Reads' tone with sections (About the role, Responsibilities, Requirements). Salary only if the posting gives one. Deadline from the posting, or 30 days after posting if none.
4. **Trial run:** 5 jobs against a local API (`npm run db:local`), then 5 against production as drafts. You check them in the admin before anything runs on a schedule.

### Phase 3: schedule

- **Claude Code cloud scheduled task** (runs on Anthropic's servers on your plan, even when your Mac is off): every day at **00:00 PKT** (19:00 UTC).
- The cloud environment gets `CAREER_READS_API_URL=https://api.careersreads.com` and `JOB_IMPORT_API_KEY` as secrets, plus network access to `api.careersreads.com`.
- Each run stops after 60 jobs or 90 minutes, whichever comes first.
- After each run you get a summary (in the task's run history).

### Phase 4: go live (done by you, not the agent)

- [ ] Merge the `feature/job-agent` branch in the API and admin repos.
- [ ] Run migration `0013` on Neon (`npm run db:migrate`).
- [ ] Create the Job Agent account, then make it an editor:
  1. `npm run admin:create -- job-agent@careersreads.com "Job Agent"` (with `DATABASE_URL` set to Neon). This creates a **super admin** with a temporary password that nobody needs to use.
  2. In the admin, open **Users**, find Job Agent and change its role to **Editor**. The import also works with a super admin account, but an editor has fewer rights.
- [ ] Add `JOB_IMPORT_API_KEY` (`openssl rand -hex 32`) and `JOB_IMPORT_USER_EMAIL` to the production API and redeploy.
- [ ] Add the same key to the cloud task's environment.
- [ ] First week: review and bulk-publish the drafts each morning. After that, optionally set `JOB_IMPORT_AUTO_PUBLISH=true`.

## 5. Things to decide

1. **Draft or publish straight away?** Recommended: drafts for the first week.
2. **Categories.** There are only 8 job categories today (Software & IT, Design, Marketing, Sales, Finance, Support, Operations/Admin, Education). Many Pakistan jobs are in engineering, healthcare, banking, government and teaching. Should I add categories such as **Engineering**, **Healthcare & Medical**, **Government** and **Banking** in the admin, or should the agent skip jobs that don't fit?
3. **Run time.** 00:00 PKT, or early morning (e.g. 06:00 PKT) so jobs are fresh when people check them?
4. **Usage.** 50+ jobs a night means many searches and page reads. On a Pro plan the nightly run may hit usage limits; Max handles it comfortably. If limits become a problem, Phase 2 can switch discovery to the Jooble/Careerjet APIs (cheaper per job).
5. **Worldwide later.** Only the search list and the `country` rule change. The endpoint already accepts any country.

## 6. Effort

| Phase | Rough size |
| --- | --- |
| 1. Import endpoint + migration + admin filter + tests | 1 working session |
| 2. Agent instructions, script and trial run | 1 working session |
| 3. Scheduling | Short, once Phase 4's key exists |
