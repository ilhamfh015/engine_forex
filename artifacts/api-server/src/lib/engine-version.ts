/**
 * Engine version tag used by the development ledger.
 *
 * Set ENGINE_VERSION on each deployment (for example "v2-lean-htf") so the
 * ledger can compare decisions and outcomes between engine versions on the
 * same pair/candle. The default is intentionally generic for local work.
 */
export const ENGINE_VERSION = (process.env.ENGINE_VERSION?.trim() || "dev").slice(0, 64);

/** Payload shape version written to analysis_ledger. */
export const LEDGER_SCHEMA_VERSION = 1;
