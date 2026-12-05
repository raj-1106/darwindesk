export class LiveGuardError extends Error {}
/** Facilitator / RPC unreachable or timed out after the retry. Routes map this to HTTP 503. */
export class UpstreamError extends Error {}
/** The facilitator answered and said the payment is not valid. Routes map this to HTTP 402. */
export class PaymentInvalidError extends Error {}
export class ConfigError extends Error {}

export interface CallOpts { live?: boolean }

/** Every state-changing or money-moving call needs LIVE_MODE=yes in env AND the per-call flag. */
export function requireLive(action: string, perCall: boolean | undefined, env: Record<string, string | undefined> = process.env): void {
  if (env.LIVE_MODE !== "yes") throw new LiveGuardError(`${action}: refused, LIVE_MODE is not "yes"`);
  if (perCall !== true) throw new LiveGuardError(`${action}: refused, per-call live flag not set`);
}
