import { z } from "zod";
import { slugify } from "../common/slug.js";
import { jobBodySchema } from "./job-input.js";

/** Kinds of sites the job agent imports from. */
export const JOB_SOURCES = ["company-site", "ats", "government", "jooble", "careerjet", "other"] as const;
export type JobSource = (typeof JOB_SOURCES)[number];

export const MAX_IMPORT_BATCH = 60;

/**
 * One imported job: the admin form's fields, minus what only staff decide (slug, status,
 * featured, on-site applications, screening questions, company account), plus where it came from.
 */
export const importJobSchema = jobBodySchema
  .omit({ slug: true, status: true, featured: true, onsiteApply: true, questions: true, companyId: true })
  .extend({
    sourceUrl: z.url({ protocol: /^https?$/, message: "Give the original posting's http(s) URL" }).max(2000),
    source: z.enum(JOB_SOURCES).default("other"),
  })
  .strip();
export type ImportJob = z.infer<typeof importJobSchema>;

/** Items are checked one by one, so one bad job doesn't reject the batch. */
export const importBatchSchema = z.object({
  jobs: z
    .array(z.unknown())
    .min(1, "Send at least one job")
    .max(MAX_IMPORT_BATCH, `Send at most ${MAX_IMPORT_BATCH} jobs per request`),
});

export const knownSourcesQuerySchema = z.object({
  days: z.preprocess(
    (v) => (typeof v === "string" && v.trim() === "" ? undefined : v),
    z.coerce.number().int().min(1).max(365).default(30),
  ),
});

/** Query parameters that only track a click, never which page it is. */
const TRACKING_PARAM = /^(utm_\w+|gclid|gbraid|wbraid|fbclid|msclkid|mc_cid|mc_eid|_ga|_gl|igshid|trk|trackingid|ref|referrer|src)$/i;

/**
 * The same posting always gives the same string: lowercase host without "www.", no fragment,
 * no tracking parameters, the rest sorted, and no trailing slash. Null when it isn't an http(s) URL.
 */
export function normalizeSourceUrl(raw: string): string | null {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  url.protocol = "https:";
  url.hostname = url.hostname.toLowerCase().replace(/^www\./, "");
  url.hash = "";
  url.username = "";
  url.password = "";
  if (url.port === "443" || url.port === "80") url.port = "";
  const params = [...url.searchParams.entries()]
    .filter(([key]) => !TRACKING_PARAM.test(key))
    .sort(([a], [b]) => a.localeCompare(b));
  url.search = new URLSearchParams(params).toString();
  const path = url.pathname.replace(/\/+$/, "");
  return `${url.protocol}//${url.host}${path}${url.search}`;
}

/** The first of `base`, `base-2`, `base-3`… that isn't in `taken`, within the 100-character slug limit. */
export function freeSlug(base: string, taken: ReadonlySet<string>): string {
  const root = slugify(base).slice(0, 90).replace(/-+$/, "") || "job";
  if (!taken.has(root)) return root;
  let n = 2;
  while (taken.has(`${root}-${n}`)) n++;
  return `${root}-${n}`;
}
