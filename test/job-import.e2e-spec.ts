import type { NestExpressApplication } from "@nestjs/platform-express";
import { eq, sql } from "drizzle-orm";
import request from "supertest";
import { resetEnvCache } from "../src/config/env.js";
import type { DbConnection } from "../src/db/client.js";
import { auditLog, jobs } from "../src/db/schema.js";
import { JobImportService } from "../src/jobs/job-import.service.js";
import { createTestApp } from "./helpers/app.js";
import { bearer, createCategory, createJob, createUser, login } from "./helpers/seed.js";
import { connectTestDb, resetTestDb } from "./helpers/test-db.js";

const KEY = "test-job-import-key-0123456789abcdef0123456789";
const AGENT_EMAIL = "job-agent@careersreads.test";

let connection: DbConnection;
let app: NestExpressApplication;
let editor: { authorization: string };
const http = () => request(app.getHttpServer());
const asAgent = { "x-job-import-key": KEY };

let n = 0;
const job = (over: Record<string, unknown> = {}) => ({
  title: "Backend Engineer",
  company: "Systems Ltd",
  city: "Lahore",
  country: "Pakistan",
  workModel: "hybrid",
  employmentType: "full-time",
  category: "software-it",
  experience: "mid",
  description:
    "<h2>About the role</h2><p>Build and run reliable APIs for a fast-growing product used across Pakistan.</p>",
  postedAt: new Date(Date.now() - 86_400_000).toISOString().slice(0, 10),
  deadline: new Date(Date.now() + 14 * 86_400_000).toISOString().slice(0, 10),
  sourceUrl: `https://careers.systemsltd.test/jobs/${++n}`,
  source: "company-site",
  ...over,
});

/** A complete job row for inserting directly (everything but slug and source link). */
async function createJobValues() {
  return {
    title: "Race Engineer",
    company: "Acme",
    country: "Pakistan",
    workModel: "hybrid",
    employmentType: "full-time",
    category: "software-it",
    experience: "mid",
    summary: "A job used to test what happens when two runs pick the same address.",
    applyUrl: "https://acme.test/apply",
    status: "draft" as const,
    postedAt: new Date(),
  };
}

const setEnv = (values: Record<string, string>) => {
  Object.assign(process.env, values);
  resetEnvCache();
};

beforeAll(async () => {
  connection = await connectTestDb();
  setEnv({ JOB_IMPORT_API_KEY: KEY, JOB_IMPORT_USER_EMAIL: AGENT_EMAIL, JOB_IMPORT_AUTO_PUBLISH: "false" });
  await resetTestDb(connection);
  app = await createTestApp();
  await createCategory(connection.db, { slug: "software-it", kind: "job", name: "Software & IT" });
  await createUser(connection.db, { role: "editor", email: AGENT_EMAIL, name: "Job Agent" });
  const staff = await createUser(connection.db, { role: "editor" });
  editor = bearer((await login(app, staff.email)).accessToken);
});

beforeEach(async () => {
  await connection.db.execute(sql`delete from rate_limits`);
  setEnv({ JOB_IMPORT_API_KEY: KEY, JOB_IMPORT_USER_EMAIL: AGENT_EMAIL, JOB_IMPORT_AUTO_PUBLISH: "false" });
});

afterAll(async () => {
  for (const name of ["JOB_IMPORT_API_KEY", "JOB_IMPORT_USER_EMAIL", "JOB_IMPORT_AUTO_PUBLISH"]) delete process.env[name];
  resetEnvCache();
  await app.close();
  await connection.end();
});

describe("job import: access", () => {
  it("needs the import key", async () => {
    await http().post("/jobs/import").send({ jobs: [job()] }).expect(401);
    await http().post("/jobs/import").set({ "x-job-import-key": `${KEY}x` }).send({ jobs: [job()] }).expect(401);
    await http().get("/jobs/import/known").expect(401);
  });

  it("doesn't accept a staff sign-in instead of the key", async () => {
    await http().post("/jobs/import").set(editor).send({ jobs: [job()] }).expect(401);
  });

  it("is off when no key is configured", async () => {
    setEnv({ JOB_IMPORT_API_KEY: "" });
    await http().post("/jobs/import").set(asAgent).send({ jobs: [job()] }).expect(404);
  });

  it("refuses to run without a staff account to run as", async () => {
    setEnv({ JOB_IMPORT_USER_EMAIL: "nobody@careersreads.test" });
    const res = await http().post("/jobs/import").set(asAgent).send({ jobs: [job()] }).expect(503);
    expect(res.body.code ?? res.body.error).toBeDefined();
  });

  it("limits batch size", async () => {
    await http().post("/jobs/import").set(asAgent).send({ jobs: [] }).expect(400);
    await http()
      .post("/jobs/import")
      .set(asAgent)
      .send({ jobs: Array.from({ length: 61 }, () => job()) })
      .expect(400);
  });
});

describe("job import", () => {
  it("saves drafts with both ways to apply, owned by Career Reads", async () => {
    const input = job({ sourceUrl: "https://careers.systemsltd.test/jobs/backend?utm_source=google" });
    const res = await http().post("/jobs/import").set(asAgent).send({ jobs: [input] }).expect(200);
    expect(res.body).toMatchObject({ status: "draft", duplicates: [], rejected: [] });
    expect(res.body.created).toHaveLength(1);

    const [row] = await connection.db.select().from(jobs).where(eq(jobs.slug, res.body.created[0].slug));
    expect(row).toMatchObject({
      status: "draft",
      review: null,
      companyId: null,
      company: "Systems Ltd",
      onsiteApply: true,
      // No apply link given: the original posting is the apply link.
      applyUrl: "https://careers.systemsltd.test/jobs/backend?utm_source=google",
      sourceUrl: "https://careers.systemsltd.test/jobs/backend",
      source: "company-site",
      featured: false,
    });

    const [audit] = await connection.db.select().from(auditLog).where(eq(auditLog.entitySlug, row.slug));
    expect(audit).toMatchObject({ action: "imported", entity: "job" });
  });

  it("keeps the posting's own apply link when one is given", async () => {
    const res = await http()
      .post("/jobs/import")
      .set(asAgent)
      .send({ jobs: [job({ applyUrl: "https://careers.systemsltd.test/apply/77" })] })
      .expect(200);
    const [row] = await connection.db.select().from(jobs).where(eq(jobs.slug, res.body.created[0].slug));
    expect(row).toMatchObject({ applyUrl: "https://careers.systemsltd.test/apply/77", onsiteApply: true });
  });

  it("ignores fields only staff set", async () => {
    const res = await http()
      .post("/jobs/import")
      .set(asAgent)
      .send({ jobs: [job({ featured: true, status: "published", slug: "my-own-slug", questions: [{ id: "x" }] })] })
      .expect(200);
    const [row] = await connection.db.select().from(jobs).where(eq(jobs.slug, res.body.created[0].slug));
    expect(row).toMatchObject({ featured: false, status: "draft" });
    expect(row.slug).not.toBe("my-own-slug");
  });

  it("skips jobs it already has, and repeats within one batch", async () => {
    const first = job({ sourceUrl: "https://boards.greenhouse.test/acme/jobs/1" });
    await http().post("/jobs/import").set(asAgent).send({ jobs: [first] }).expect(200);

    const again = job({ sourceUrl: "https://www.boards.greenhouse.test/acme/jobs/1/?gclid=zz" });
    const twin = job({ sourceUrl: "https://boards.greenhouse.test/acme/jobs/2" });
    const twinAgain = job({ sourceUrl: "https://boards.greenhouse.test/acme/jobs/2#top" });
    const res = await http().post("/jobs/import").set(asAgent).send({ jobs: [again, twin, twinAgain] }).expect(200);
    expect(res.body.created).toHaveLength(1);
    expect(res.body.duplicates.map((d: { index: number }) => d.index)).toEqual([0, 2]);
  });

  it("doesn't let a rejected job block a valid one with the same link", async () => {
    const sourceUrl = "https://careers.systemsltd.test/jobs/retry-in-batch";
    const res = await http()
      .post("/jobs/import")
      .set(asAgent)
      .send({ jobs: [job({ sourceUrl, category: "astronauts" }), job({ sourceUrl }), job({ sourceUrl })] })
      .expect(200);
    expect(res.body.rejected.map((r: { index: number }) => r.index)).toEqual([0]);
    expect(res.body.created).toHaveLength(1);
    expect(res.body.created[0].sourceUrl).toBe(sourceUrl);
    // Only a job that was saved makes a later one a duplicate.
    expect(res.body.duplicates.map((d: { index: number }) => d.index)).toEqual([2]);
  });

  it("gives jobs with the same title and company their own addresses", async () => {
    const same = { title: "QA Engineer", company: "Arbisoft" };
    const res = await http()
      .post("/jobs/import")
      .set(asAgent)
      .send({ jobs: [job(same), job(same)] })
      .expect(200);
    expect(res.body.created.map((j: { slug: string }) => j.slug)).toEqual(["qa-engineer-arbisoft", "qa-engineer-arbisoft-2"]);
  });

  it("rejects bad jobs without blocking the rest", async () => {
    const res = await http()
      .post("/jobs/import")
      .set(asAgent)
      .send({
        jobs: [
          job({ title: "Data Analyst" }),
          job({ sourceUrl: "" }),
          job({ category: "astronauts" }),
          job({ workModel: "sometimes" }),
          "not a job",
        ],
      })
      .expect(200);
    expect(res.body.created).toHaveLength(1);
    expect(res.body.rejected.map((r: { index: number }) => r.index)).toEqual([1, 2, 3, 4]);
    expect(res.body.rejected[0].errors).toHaveProperty("sourceUrl");
    expect(res.body.rejected[1].errors).toHaveProperty("category");
    expect(res.body.rejected[2].errors).toHaveProperty("workModel");
  });

  it("publishes straight away when JOB_IMPORT_AUTO_PUBLISH is on", async () => {
    setEnv({ JOB_IMPORT_AUTO_PUBLISH: "true" });
    const res = await http().post("/jobs/import").set(asAgent).send({ jobs: [job({ title: "DevOps Engineer" })] }).expect(200);
    expect(res.body.status).toBe("published");
    const slugs = (await http().get("/public/jobs").expect(200)).body.map((j: { slug: string }) => j.slug);
    expect(slugs).toContain(res.body.created[0].slug);
  });

  it("lists recently imported source links, not jobs made in the admin", async () => {
    await createJob(connection.db, { category: "software-it", slug: "made-in-admin" });
    const res = await http().get("/jobs/import/known?days=7").set(asAgent).expect(200);
    expect(res.body.sourceUrls).toContain("https://careers.systemsltd.test/jobs/backend");
    expect(res.body.sourceUrls.every((u: string) => u.startsWith("https://"))).toBe(true);
  });

  it("tries the next slug when another run took the chosen one first", async () => {
    // As if another run saved this slug after our list of taken slugs was read.
    await createJob(connection.db, { category: "software-it", slug: "race-engineer-acme" });
    const service = app.get(JobImportService) as unknown as {
      insertWithFreeSlug: (base: string, taken: Set<string>, insert: (slug: string) => Promise<{ slug: string }[]>) => Promise<{ slug: string } | undefined>;
    };
    const tried: string[] = [];
    const row = await service.insertWithFreeSlug("race-engineer-acme", new Set(), async (slug) => {
      tried.push(slug);
      return connection.db
        .insert(jobs)
        .values({ ...(await createJobValues()), slug, sourceUrl: `https://acme.test/race/${slug}` })
        .returning({ slug: jobs.slug });
    });
    expect(tried).toEqual(["race-engineer-acme", "race-engineer-acme-2"]);
    expect(row?.slug).toBe("race-engineer-acme-2");
  });

  it("still reports other database errors", async () => {
    const service = app.get(JobImportService) as unknown as {
      insertWithFreeSlug: (base: string, taken: Set<string>, insert: (slug: string) => Promise<unknown[]>) => Promise<unknown>;
    };
    let calls = 0;
    await expect(
      service.insertWithFreeSlug("boom", new Set(), () => {
        calls++;
        return Promise.reject(Object.assign(new Error("connection lost"), { code: "08006" }));
      }),
    ).rejects.toThrow("connection lost");
    expect(calls).toBe(1);
  });

  it("rate-limits imports", async () => {
    for (let i = 0; i < 10; i++) await http().post("/jobs/import").set(asAgent).send({ jobs: [job()] }).expect(200);
    await http().post("/jobs/import").set(asAgent).send({ jobs: [job()] }).expect(429);
  });
});

describe("admin: imported jobs", () => {
  it("filters the jobs list by who made them", async () => {
    const agent = await http().get("/jobs?origin=agent").set(editor).expect(200);
    expect(agent.body.total).toBeGreaterThan(0);
    expect(agent.body.rows.every((r: { job: { sourceUrl: string | null } }) => r.job.sourceUrl)).toBe(true);

    const manual = await http().get("/jobs?origin=manual").set(editor).expect(200);
    expect(manual.body.rows.map((r: { job: { slug: string } }) => r.job.slug)).toContain("made-in-admin");
  });

  it("can edit an imported job, and a copy of it is a fresh job", async () => {
    const { body } = await http().get("/jobs?origin=agent").set(editor).expect(200);
    const slug = body.rows[0].job.slug as string;
    const copy = await http().post(`/jobs/${slug}/duplicate`).set(editor).expect(201);
    const [row] = await connection.db.select().from(jobs).where(eq(jobs.slug, copy.body.slug));
    expect(row).toMatchObject({ sourceUrl: null, source: null, status: "draft" });
  });
});
