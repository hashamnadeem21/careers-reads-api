import {
  applyDecorators,
  type CanActivate,
  type ExecutionContext,
  HttpStatus,
  Injectable,
  UseGuards,
} from "@nestjs/common";
import { ApiHeader } from "@nestjs/swagger";
import type { Request } from "express";
import { Public } from "../auth/decorators.js";
import { ApiError } from "../common/api-error.js";
import { safeEqual } from "../common/request.js";
import { env } from "../config/env.js";

export const JOB_IMPORT_HEADER = "x-job-import-key";

/**
 * Lets a request through only with the job agent's `X-Job-Import-Key`. With no key configured
 * the import endpoints answer 404, as if they didn't exist.
 */
@Injectable()
export class JobImportGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const { JOB_IMPORT_API_KEY } = env();
    if (!JOB_IMPORT_API_KEY) throw new ApiError(HttpStatus.NOT_FOUND, "not_found", "Not found.");
    const key = context.switchToHttp().getRequest<Request>().header(JOB_IMPORT_HEADER) ?? "";
    if (!key || !safeEqual(key, JOB_IMPORT_API_KEY)) {
      throw new ApiError(HttpStatus.UNAUTHORIZED, "unauthorized", "A valid job import key is required.");
    }
    return true;
  }
}

/** No sign-in, but the job agent's key is required. */
export const JobImportOnly = () =>
  applyDecorators(
    Public(),
    UseGuards(JobImportGuard),
    ApiHeader({ name: JOB_IMPORT_HEADER, required: true, description: "The job agent's key" }),
  );
