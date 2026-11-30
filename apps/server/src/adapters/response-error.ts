import type { AdapterUsage } from "@contextkeep/shared";
import { ApiError } from "../lib/errors.js";

/** Request-local billing evidence for a refused provider response, never HTTP details. */
export class AdapterResponseError extends ApiError {
  constructor(code: string, message: string, readonly usage: AdapterUsage | null) {
    super(409, code, message);
  }
}
