import { HttpStatus, Injectable, Logger } from "@nestjs/common";
import { and, eq, gt, inArray, isNotNull, like, or, sql } from "drizzle-orm";
import { ApiError } from "../common/api-error.js";
import { AuditService } from "../common/audit.service.js";
import { fieldErrors } from "../common/zod.js";
import { limitKey, RateLimitService } from "../common/rate-limit.service.js";
import { RevalidateSiteService } from "../common/revalidate-site.service.js";
import { escapeLike, slugify } from "../common/slug.js";
import { env } from "../config/env.js";
import type { Database } from "../db/client.js";
import { InjectDb } from "../db/db.module.js";
import { categories, jobs, users } from "../db/schema.js";
import { STAFF_ROLES } from "../auth/auth-user.js";
import { type JobBody, jobSlugFrom, parseJobBody } from "./job-input.js";
import { freeSlug, importJobSchema, normalizeSourceUrl } from "./job-import.schemas.js";
import { toRow } from "./jobs.service.js";

export interface ImportResult {
  status: "draft" | "published";
  created: { slug: string; title: string; sourceUrl: string }[];
  duplicates: { index: number; title: string; sourceUrl: string }[];
  rejected: { index: number; title: string; errors: Record<string, string> }[];
}

const IMPORTS_PER_HOUR = 10;
/** Tries per job when another run takes the chosen slug first. */
const SLUG_ATTEMPTS = 3;

/** A Postgres unique violation on `constraint`, also when the driver error is wrapped (`cause`). */
export function isUniqueViolation(error: unknown, constraint: string): boolean {
  for (let e: unknown = error, depth = 0; e && typeof e === "object" && depth < 5; e = (e as { cause?: unknown }).cause, depth++) {
    const { code, constraint: name } = e as { code?: unknown; constraint?: unknown };
    if (code === "23505" && name === constraint) return true;
  }
  return false;
}
const LOOKUPS_PER_HOUR = 30;

/**
 * Adds jobs found by the nightly job agent. It can only create Career Reads jobs (no company
 * account), never edit or delete one, and it never sets featured or screening questions.
 * Every imported job offers both ways to apply: on Career Reads, and on the original posting.
 */
@Injectable()
export class JobImportService {
  private readonly logger = new Logger("JobImport");

  constructor(
    @InjectDb() private readonly db: Database,
    private readonly audit: AuditService,
    private readonly rateLimit: RateLimitService,
    private readonly revalidateSite: RevalidateSiteService,
  ) {}

  /** The staff account imports run as. Misconfigured → 503, so the agent reports it instead of guessing. */
  private async agentUser(): Promise<{ id: string }> {
    const email = env().JOB_IMPORT_USER_EMAIL;
    const [user] = email
      ? await this.db
          .select({ id: users.id, role: users.role })
          .from(users)
          .where(eq(users.email, email.toLowerCase()))
          .limit(1)
      : [];
    if (!user || !(STAFF_ROLES as readonly string[]).includes(user.role)) {
      throw new ApiError(
        HttpStatus.SERVICE_UNAVAILABLE,
        "job_import_not_configured",
        "JOB_IMPORT_USER_EMAIL must name an existing editor or super admin account.",
      );
    }
    return user;
  }

  /** Source URLs imported in the last `days` days, so the agent can skip them before writing them up. */
  async known(days: number): Promise<{ sourceUrls: string[] }> {
    await this.rateLimit.enforce(limitKey("job-import-known", "agent"), LOOKUPS_PER_HOUR, 3600, "Too many lookups. Try again later.");
    const rows = await this.db
      .select({ sourceUrl: jobs.sourceUrl })
      .from(jobs)
      .where(and(isNotNull(jobs.sourceUrl), gt(jobs.createdAt, sql`now() - make_interval(days => ${days})`)));
    return { sourceUrls: rows.map((r) => r.sourceUrl!) };
  }

  async import(items: unknown[]): Promise<ImportResult> {
    await this.rateLimit.enforce(limitKey("job-import", "agent"), IMPORTS_PER_HOUR, 3600, "Too many imports. Try again later.");
    const agent = await this.agentUser();
    const status = env().JOB_IMPORT_AUTO_PUBLISH === "true" ? "published" : "draft";
    const result: ImportResult = { status, created: [], duplicates: [], rejected: [] };

    // The request's shape first. Duplicates, the site's own rules and saving are per job, below.
    const candidates: { index: number; title: string; sourceUrl: string; source: string; body: JobBody }[] = [];
    items.forEach((item, index) => {
      const title = typeof (item as { title?: unknown })?.title === "string" ? (item as { title: string }).title : "";
      const parsed = importJobSchema.safeParse(item);
      if (!parsed.success) {
        result.rejected.push({ index, title, errors: fieldErrors(parsed.error) });
        return;
      }
      const job = parsed.data;
      const sourceUrl = normalizeSourceUrl(job.sourceUrl);
      if (!sourceUrl) {
        result.rejected.push({ index, title, errors: { sourceUrl: "Give the original posting's http(s) URL" } });
        return;
      }
      const { sourceUrl: original, source, ...fields } = job;
      candidates.push({
        index,
        title: job.title,
        sourceUrl,
        source,
        body: {
          ...fields,
          // Both ways to apply: on Career Reads, and on the original posting.
          applyUrl: fields.applyUrl.trim() || original.trim(),
          onsiteApply: true,
          slug: "",
          status,
          featured: false,
          questions: [],
          companyId: "",
        },
      });
    });

    // Already on Career Reads. Repeats within the batch are caught in the loop, against saved jobs only.
    const urls = [...new Set(candidates.map((c) => c.sourceUrl))];
    const existing = urls.length
      ? await this.db.select({ sourceUrl: jobs.sourceUrl }).from(jobs).where(inArray(jobs.sourceUrl, urls))
      : [];
    /** Source links on Career Reads: before this batch, plus every job this batch saves. */
    const saved = new Set(existing.map((r) => r.sourceUrl));

    const jobCategories = new Set(
      (await this.db.select({ slug: categories.slug }).from(categories).where(eq(categories.kind, "job"))).map((c) => c.slug),
    );
    const takenSlugs = await this.slugsLike(candidates.map((c) => jobSlugFrom(c.body.title.trim(), c.body.company.trim())));

    for (const c of candidates) {
      const duplicate = () => result.duplicates.push({ index: c.index, title: c.title, sourceUrl: c.sourceUrl });
      // Only a saved job counts: a rejected item earlier in the batch leaves its link free for a valid one.
      if (saved.has(c.sourceUrl)) {
        duplicate();
        continue;
      }
      const parsed = parseJobBody(c.body);
      if (parsed.data && !jobCategories.has(parsed.data.category)) parsed.errors.category = "Not a job category on Career Reads";
      if (!parsed.data || Object.keys(parsed.errors).length) {
        result.rejected.push({ index: c.index, title: c.title, errors: parsed.errors });
        continue;
      }
      const data = parsed.data;
      try {
        const created = await this.insertWithFreeSlug(parsed.slug, takenSlugs, (slug) =>
          this.db
            .insert(jobs)
            .values({
              ...toRow(data, { status, review: null }),
              slug,
              companyId: null,
              sourceUrl: c.sourceUrl,
              source: c.source,
              createdBy: agent.id,
            })
            .onConflictDoNothing({ target: jobs.sourceUrl })
            .returning({ slug: jobs.slug, title: jobs.title }),
        );
        if (!created) {
          // Saved by another run between our check and the insert.
          saved.add(c.sourceUrl);
          duplicate();
          continue;
        }
        saved.add(c.sourceUrl);
        result.created.push({ ...created, sourceUrl: c.sourceUrl });
        await this.audit.log(agent, status === "published" ? "imported and published" : "imported", "job", created.slug, created.title);
      } catch (error) {
        this.logger.error(`Could not import "${c.title}": ${error instanceof Error ? error.message : String(error)}`);
        result.rejected.push({ index: c.index, title: c.title, errors: { _: "Could not be saved. Try again in the next run." } });
      }
    }

    // One refresh for the whole batch, and only when something went live.
    if (status === "published" && result.created.length) {
      await this.revalidateSite.revalidate({
        tags: ["jobs"],
        paths: ["/", "/jobs", "/sitemap.xml", ...result.created.map((j) => `/jobs/${j.slug}`)],
      });
    }
    result.rejected.sort((a, b) => a.index - b.index);
    result.duplicates.sort((a, b) => a.index - b.index);
    return result;
  }

  /**
   * Inserts with the first free slug. Another run can take that slug between our read and the
   * insert (the jobs primary key): then the taken slugs are read again and it tries the next one.
   * A source link conflict isn't an error: `insert` returns no row and the caller counts a duplicate.
   */
  private async insertWithFreeSlug<T>(
    base: string,
    taken: Set<string>,
    insert: (slug: string) => Promise<T[]>,
  ): Promise<T | undefined> {
    for (let attempt = 1; ; attempt++) {
      const slug = freeSlug(base, taken);
      try {
        const [row] = await insert(slug);
        taken.add(slug);
        return row;
      } catch (error) {
        if (attempt >= SLUG_ATTEMPTS || !isUniqueViolation(error, "jobs_pkey")) throw error;
        taken.add(slug);
        for (const s of await this.slugsLike([base])) taken.add(s);
      }
    }
  }

  /** Every existing slug that one of these could collide with (the slug itself or a "-2", "-3"… variant). */
  private async slugsLike(bases: string[]): Promise<Set<string>> {
    const roots = [...new Set(bases.map((b) => slugify(b).slice(0, 90).replace(/-+$/, "") || "job"))];
    if (!roots.length) return new Set();
    const rows = await this.db
      .select({ slug: jobs.slug })
      .from(jobs)
      .where(or(...roots.map((r) => like(jobs.slug, `${escapeLike(r)}%`))));
    return new Set(rows.map((r) => r.slug));
  }
}
