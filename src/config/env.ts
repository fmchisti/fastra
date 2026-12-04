import { existsSync } from "node:fs";
import { z } from "zod";

// Load .env when present (development). Variables that are already set win.
if (existsSync(".env")) process.loadEnvFile();

/** Invalid or missing environment variables. The message lists every problem. */
export class EnvError extends Error {
  override name = "EnvError";
}

/** Print an `EnvError` without a stack trace and exit: the message is all a developer needs. */
export const exitWithEnvError = (error: EnvError): never => {
  process.stderr.write(
    `\n${error.message}\n\nCompare your .env with .env.example (create it with: pnpm env:init).\n\n`,
  );
  process.exit(1);
};

/**
 * Validate environment variables against a Zod schema.
 * Core config uses it below; each provider (auth, storage, ...) calls it with
 * its own schema, so only the selected provider's variables are required.
 */
export const loadEnv = <TSchema extends z.ZodType>(
  schema: TSchema,
  source: NodeJS.ProcessEnv = process.env,
  label = "environment variables",
): z.output<TSchema> => {
  // `KEY=` in .env (how .env.example lists optional variables) means unset, not an empty string
  const defined = Object.fromEntries(Object.entries(source).filter(([, value]) => value !== ""));
  const result = schema.safeParse(defined);
  if (!result.success) {
    throw new EnvError(`Invalid ${label}:\n${z.prettifyError(result.error)}`);
  }
  return result.data;
};

const booleanString = z.enum(["true", "false"]).transform((value) => value === "true");

const commaList = z.string().transform((value) =>
  value
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean),
);

/**
 * Fastify `trustProxy`: how far `x-forwarded-for` is believed when working out `request.ip`
 * (rate limits, logs, auth).
 * - "false" (default): not at all. Right when clients connect directly.
 * - The proxy's IPs/CIDRs, or the names loopback, linklocal, uniquelocal ("10.0.0.0/8,127.0.0.1"):
 *   only what those addresses added. A client cannot choose its own address.
 * - "true": all of it. Safe only if the proxy replaces the header. If it adds to what the client
 *   sent, a client picks its own address, and with it a fresh rate limit.
 * Hop counts are rejected: Fastify 5.12+ ignores them and trusts no proxy.
 * On a platform whose proxy addresses you do not know, set REAL_IP_HEADER instead.
 */
export const TrustProxySchema = z
  .string()
  .default("false")
  .refine((value) => !/^\d+$/.test(value.trim()), {
    message: "TRUST_PROXY hop counts are not supported; use true, false, or proxy IPs/CIDRs",
  })
  .transform((value): boolean | string[] => {
    if (value === "true") return true;
    if (value === "false" || value === "") return false;
    return value
      .split(",")
      .map((item) => item.trim())
      .filter(Boolean);
  });

const coreEnvSchema = z
  .object({
    NODE_ENV: z
      .enum(["development", "production", "test"], {
        message: "NODE_ENV must be 'development', 'production', or 'test'",
      })
      .default("development"),
    PORT: z.coerce.number<string>("PORT must be a number").int().positive().default(3000),
    HOST: z.string().min(1).default("0.0.0.0"),
    LOG_LEVEL: z.enum(["trace", "debug", "info", "warn", "error", "fatal", "silent"]).optional(),

    // Public URL of this API (used in OpenAPI servers)
    BACKEND_URL: z.url("BACKEND_URL must be a valid URL").optional(),
    // Browser origins allowed by CORS (and Better Auth), comma-separated
    CORS_ORIGINS: commaList.pipe(z.array(z.url("CORS_ORIGINS must be comma-separated URLs"))).default([]),
    TRUST_PROXY: TrustProxySchema,
    // Header in which the platform's proxy sends the client IP, replacing whatever the client sent
    // (Railway: x-real-ip, Fly: fly-client-ip, Cloudflare: cf-connecting-ip). Used instead of
    // TRUST_PROXY. Only for apps that cannot be reached except through that proxy.
    REAL_IP_HEADER: z
      .string()
      .trim()
      .toLowerCase()
      .regex(/^[a-z0-9-]+$/, "REAL_IP_HEADER must be a header name, e.g. x-real-ip")
      .refine((name) => name !== "x-forwarded-for", {
        message: "x-forwarded-for is a list of addresses: use TRUST_PROXY for it",
      })
      .optional(),

    // Per-IP request limit for all routes except health checks
    RATE_LIMIT_MAX: z.coerce.number<string>().int().positive().default(300),
    RATE_LIMIT_WINDOW: z.string().min(1).default("1 minute"),

    // Seconds to finish in-flight requests on SIGTERM before forcing exit
    SHUTDOWN_TIMEOUT_SECONDS: z.coerce.number<string>().positive().default(10),
    // Seconds a client has to send a complete request (headers and body). Stops slow clients
    // from holding connections open. Raise it if large uploads arrive over slow links.
    REQUEST_TIMEOUT_SECONDS: z.coerce.number<string>().positive().default(60),
    // Seconds /api/health/ready reuses its last result, so probes (or anyone calling the
    // public endpoint in a loop) cannot put load on the database. 0 checks on every request.
    HEALTH_CACHE_SECONDS: z.coerce.number<string>().min(0).default(5),

    // API docs: enabled by default except in production.
    // When DOCS_USERNAME and DOCS_PASSWORD are set, /api/docs requires HTTP Basic Auth.
    // Only one of them is an error: the docs would be served without asking for a password.
    DOCS_ENABLED: booleanString.optional(),
    DOCS_USERNAME: z.string().min(1).optional(),
    DOCS_PASSWORD: z.string().min(1).optional(),
  })
  .refine((env) => env.REAL_IP_HEADER === undefined || env.TRUST_PROXY === false, {
    path: ["REAL_IP_HEADER"],
    message: "Set either TRUST_PROXY or REAL_IP_HEADER, not both: each is a way to find the client IP",
  })
  .refine((env) => (env.DOCS_USERNAME === undefined) === (env.DOCS_PASSWORD === undefined), {
    path: ["DOCS_PASSWORD"],
    message:
      "Set both DOCS_USERNAME and DOCS_PASSWORD, or neither: with only one, /api/docs asks for no password",
  })
  .transform(({ DOCS_ENABLED, ...env }) => ({
    ...env,
    DOCS_ENABLED: DOCS_ENABLED ?? env.NODE_ENV !== "production",
  }));

export type Env = z.infer<typeof coreEnvSchema>;

/** Validate core env. Exported so tests can build variants without touching process.env. */
export const parseEnv = (source: NodeJS.ProcessEnv): Env => loadEnv(coreEnvSchema, source);

const loadProcessEnv = (): Env => {
  try {
    return parseEnv(process.env);
  } catch (error) {
    // Thrown while modules load, before any handler in index.ts exists
    if (error instanceof EnvError) return exitWithEnvError(error);
    throw error;
  }
};

export const env: Env = loadProcessEnv();
