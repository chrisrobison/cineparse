import { StudioError } from '../util/errors.js';

export class ProviderError extends StudioError {
  constructor(message, { status = 502, code = 'PROVIDER_ERROR', httpStatus = null, retriable = false, body = null } = {}) {
    super(message, { code, status });
    this.name = 'ProviderError';
    this.httpStatus = httpStatus;
    this.retriable = retriable;
    this.body = body;
  }
}
/** Raised by stages when the capability has no usable provider. The stage runner records the stage as `skipped`. */
export class ProviderNotConfigured extends StudioError {
  constructor(capability, detail) {
    super(`provider not configured for ${capability}${detail ? ': ' + detail : ''}. Add one with "video-studio providers add" and select it with "video-studio providers use ${capability} <provider> <model>" (or PUT /api/projects/:p/ai).`, { code: 'PROVIDER_NOT_CONFIGURED', status: 409, details: { capability } });
    this.capability = capability;
  }
}
export class SpendCapError extends StudioError {
  constructor(message, details) { super(message, { code: 'SPEND_CAP', status: 402, details }); this.name = 'SpendCapError'; }
}
export const isCapError = (e) => e?.code === 'SPEND_CAP';
/** The subscription/plan or API rate limit was hit. Never retried: stages pause in a resumable state instead. */
export class RateLimitError extends ProviderError {
  constructor(message, { retryAfterSec = null, body = null, hint = null } = {}) {
    super(message, { code: 'PROVIDER_RATE_LIMITED', status: 429, retriable: false, body });
    this.name = 'RateLimitError';
    this.retryAfterSec = retryAfterSec;
    this.hint = hint;   // e.g. "3pm" / "in 2 hours" when the CLI said when the limit resets
  }
}
export const isRateLimited = (e) => e?.code === 'PROVIDER_RATE_LIMITED';
export const isAuthError = (e) => e?.code === 'PROVIDER_AUTH';

/** why a cap error stopped a stage: 'stage_budget' (the stage used its share of the cap, later stages still run) | 'usage_cap' (calls/tokens) | 'spend_cap' (USD) */
export const stopKind = (e) => (e?.details?.reason === 'stage_budget' ? 'stage_budget' : e?.details?.metric ? 'usage_cap' : 'spend_cap');
