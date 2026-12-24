/** Cloud Run keeps uploaded files in memory, so their size has to be bounded. */
export const MAX_UPLOAD_BYTES = 2 * 1024 * 1024;
export const MAX_SPREADSHEET_ROWS = 5000;

/** Per-IP limits for endpoints that write data or can be used to guess passwords. */
export const STRICT_RATE_LIMIT = { default: { ttl: 60_000, limit: 10 } };
