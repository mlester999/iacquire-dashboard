import "server-only";

export interface PostgresPoolOptions {
  max: number;
  idleTimeoutMillis: number;
  connectionTimeoutMillis: number;
  allowExitOnIdle: boolean;
}

const TRANSIENT_POOL_SQLSTATES = new Set(["53300", "57P03"]);
const SESSION_POOL_EXHAUSTED_RE = /EMAXCONNSESSION|MaxClientsInSessionMode|max clients reached|too many clients/i;

/**
 * Supabase's shared Supavisor session pooler (port 5432 on `*.pooler.supabase.com`) enforces a
 * tight concurrent session cap (for example 15 connections across every serverless instance).
 */
export function isSupabaseSessionPooler(connectionString: string): boolean {
  try {
    const url = new URL(connectionString);
    if (!url.hostname.toLowerCase().endsWith(".pooler.supabase.com")) return false;
    return !url.port || url.port === "5432";
  } catch {
    return false;
  }
}

/**
 * Selects safe node-postgres pool sizing for the active runtime. On Vercel serverless, each warm
 * container gets its own pool; keeping `max` small (1 on Supabase session mode, 2 otherwise) and
 * releasing idle sockets promptly stops concurrent functions from saturating the shared pooler.
 */
export function planPostgresPoolOptions(input: {
  connectionString: string;
  isServerless: boolean;
  envPoolMax?: string;
}): PostgresPoolOptions {
  const parsedMax = input.envPoolMax?.trim() ? Number(input.envPoolMax.trim()) : Number.NaN;
  const hasExplicitMax = Number.isFinite(parsedMax) && parsedMax >= 1;
  const explicitMax = hasExplicitMax ? Math.min(20, Math.floor(parsedMax)) : null;

  if (input.isServerless) {
    const sessionPooler = isSupabaseSessionPooler(input.connectionString);
    return {
      max: explicitMax ?? (sessionPooler ? 1 : 2),
      idleTimeoutMillis: sessionPooler ? 1500 : 3000,
      connectionTimeoutMillis: 10000,
      allowExitOnIdle: true,
    };
  }

  return {
    max: explicitMax ?? 4,
    idleTimeoutMillis: 10000,
    connectionTimeoutMillis: 10000,
    allowExitOnIdle: false,
  };
}

/**
 * Identifies transient connection-acquisition saturation from PostgreSQL or Supavisor.
 * These failures occur before any SQL statement executes, so retrying connection acquisition
 * cannot duplicate writes.
 */
export function isTransientPoolSaturationError(error: unknown): boolean {
  const seen = new Set<unknown>();
  let current: unknown = error;
  for (let depth = 0; depth < 8 && typeof current === "object" && current !== null && !seen.has(current); depth++) {
    seen.add(current);
    const rec = current as Record<string, unknown>;
    const code = typeof rec.code === "string" ? rec.code : null;
    const message = typeof rec.message === "string" ? rec.message : "";
    if (code && TRANSIENT_POOL_SQLSTATES.has(code)) return true;
    if (code === "XX000" && SESSION_POOL_EXHAUSTED_RE.test(message)) return true;
    if (SESSION_POOL_EXHAUSTED_RE.test(message)) return true;
    current = rec.cause;
  }
  return false;
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Retries connection checkout with bounded jittered exponential backoff when the shared pooler
 * briefly rejects new clients. Non-saturation errors fail immediately.
 */
export async function withPoolConnectRetry<T>(
  run: () => Promise<T>,
  options: {
    maxAttempts?: number;
    baseDelayMs?: number;
    jitter?: () => number;
    sleep?: (ms: number) => Promise<void>;
  } = {},
): Promise<T> {
  const maxAttempts = Math.max(1, options.maxAttempts ?? 4);
  const baseDelayMs = Math.max(1, options.baseDelayMs ?? 120);
  const jitter = options.jitter ?? Math.random;
  const sleep = options.sleep ?? defaultSleep;

  let lastError: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await run();
    } catch (error) {
      lastError = error;
      if (attempt >= maxAttempts || !isTransientPoolSaturationError(error)) {
        throw error;
      }
      const delay = Math.round(baseDelayMs * 2 ** (attempt - 1) + jitter() * Math.round(baseDelayMs * 0.5));
      await sleep(delay);
    }
  }
  throw lastError;
}
