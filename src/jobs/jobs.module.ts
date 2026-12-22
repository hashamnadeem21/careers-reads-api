import { Module } from "@nestjs/common";
import { JobImportController } from "./job-import.controller.js";
import { JobImportService } from "./job-import.service.js";
import { JobsController } from "./jobs.controller.js";
import { JobsService } from "./jobs.service.js";

@Module({
  // JobImportController first: its POST /jobs/import must not be read as a job slug.
  controllers: [JobImportController, JobsController],
  providers: [JobsService, JobImportService],
})
export class JobsModule {}
