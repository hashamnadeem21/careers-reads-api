import { freeSlug, importJobSchema, normalizeSourceUrl } from "./job-import.schemas.js";
import { isUniqueViolation } from "./job-import.service.js";

describe("normalizeSourceUrl", () => {
  it("gives one string for the same posting", () => {
    const variants = [
      "https://www.Example.com/careers/123/?utm_source=google&utm_medium=cpc#apply",
      "http://example.com/careers/123",
      "https://example.com:443/careers/123/?gclid=abc",
      "https://example.com/careers/123?ref=jooble",
    ];
    for (const url of variants) expect(normalizeSourceUrl(url)).toBe("https://example.com/careers/123");
  });

  it("keeps parameters that pick the job, sorted", () => {
    expect(normalizeSourceUrl("https://jobs.lever.co/acme?team=eng&id=42&utm_campaign=x")).toBe(
      "https://jobs.lever.co/acme?id=42&team=eng",
    );
  });

  it("refuses what isn't an http(s) URL", () => {
    expect(normalizeSourceUrl("not a url")).toBeNull();
    expect(normalizeSourceUrl("ftp://example.com/job")).toBeNull();
    expect(normalizeSourceUrl("javascript:alert(1)")).toBeNull();
  });
});

describe("freeSlug", () => {
  it("adds -2, -3… only when the slug is taken", () => {
    expect(freeSlug("backend-engineer-acme", new Set())).toBe("backend-engineer-acme");
    expect(freeSlug("backend-engineer-acme", new Set(["backend-engineer-acme"]))).toBe("backend-engineer-acme-2");
    expect(
      freeSlug("backend-engineer-acme", new Set(["backend-engineer-acme", "backend-engineer-acme-2"])),
    ).toBe("backend-engineer-acme-3");
  });

  it("stays within the 100-character slug limit", () => {
    const long = "a".repeat(200);
    const first = freeSlug(long, new Set());
    expect(first.length).toBeLessThanOrEqual(100);
    expect(freeSlug(long, new Set([first]))).toBe(`${first}-2`);
  });
});

describe("importJobSchema", () => {
  it("requires the original posting's link", () => {
    const parsed = importJobSchema.safeParse({ title: "Backend Engineer" });
    expect(parsed.success).toBe(false);
    expect(parsed.error?.issues.map((i) => i.path.join("."))).toContain("sourceUrl");
  });

  it("drops fields only staff decide", () => {
    const parsed = importJobSchema.parse({
      sourceUrl: "https://example.com/job/1",
      featured: true,
      status: "published",
      companyId: "00000000-0000-0000-0000-000000000000",
      questions: [{ id: "q" }],
    });
    expect(parsed).not.toHaveProperty("featured");
    expect(parsed).not.toHaveProperty("status");
    expect(parsed).not.toHaveProperty("companyId");
    expect(parsed).not.toHaveProperty("questions");
    expect(parsed.source).toBe("other");
  });
});

describe("isUniqueViolation", () => {
  const violation = { code: "23505", constraint: "jobs_pkey" };
  it("finds the violation, also when the driver error is wrapped", () => {
    expect(isUniqueViolation(violation, "jobs_pkey")).toBe(true);
    expect(isUniqueViolation(new Error("query failed", { cause: violation }), "jobs_pkey")).toBe(true);
  });
  it("ignores other constraints and other errors", () => {
    expect(isUniqueViolation({ code: "23505", constraint: "jobs_source_url_unique" }, "jobs_pkey")).toBe(false);
    expect(isUniqueViolation({ code: "08006" }, "jobs_pkey")).toBe(false);
    expect(isUniqueViolation(null, "jobs_pkey")).toBe(false);
  });
});
