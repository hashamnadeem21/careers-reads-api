import { Body, Controller, Get, HttpCode, HttpStatus, Post, Query } from "@nestjs/common";
import { ApiTags } from "@nestjs/swagger";
import type { z } from "zod";
import { ApiZodBody, ApiZodQuery, ZodPipe } from "../common/zod.js";
import { JobImportOnly } from "./job-import.guard.js";
import { importBatchSchema, knownSourcesQuerySchema } from "./job-import.schemas.js";
import { JobImportService } from "./job-import.service.js";

/** For the nightly job agent only (`X-Job-Import-Key`). See docs/JOB_AGENT_PLAN.md. */
@ApiTags("job import")
@Controller("jobs/import")
@JobImportOnly()
export class JobImportController {
  constructor(private readonly imports: JobImportService) {}

  /** Up to 60 new jobs. Each is checked on its own: the response lists created, duplicate and rejected jobs. */
  @Post()
  @HttpCode(HttpStatus.OK)
  @ApiZodBody(importBatchSchema)
  import(@Body(new ZodPipe(importBatchSchema)) body: z.infer<typeof importBatchSchema>) {
    return this.imports.import(body.jobs);
  }

  /** Source URLs already imported in the last `days` days (default 30). */
  @Get("known")
  @ApiZodQuery(knownSourcesQuerySchema)
  known(@Query(new ZodPipe(knownSourcesQuerySchema)) query: z.infer<typeof knownSourcesQuerySchema>) {
    return this.imports.known(query.days);
  }
}
