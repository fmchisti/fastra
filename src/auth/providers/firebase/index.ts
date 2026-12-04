import { type App, cert, getApps, initializeApp } from "firebase-admin/app";
import { type Auth, getAuth } from "firebase-admin/auth";
import { z } from "zod";
import { loadEnv } from "../../../config/env.ts";
import { getBearerToken } from "../../bearer.ts";
import type { AuthProvider, AuthProviderContext } from "../../types.ts";

const firebaseEnvSchema = z.object({
  FIREBASE_PROJECT_ID: z.string().min(1),
  // Service account credentials are optional for token verification,
  // but required if you call other Admin APIs (e.g. managing users).
  FIREBASE_CLIENT_EMAIL: z.email().optional(),
  FIREBASE_PRIVATE_KEY: z.string().min(1).optional(),
  // "true": also reject tokens that were revoked and tokens of disabled or deleted users. Without
  // it they stay valid until they expire (up to an hour). Costs one call to Firebase per request
  // and needs credentials: the two variables above, or the ones Google Cloud provides.
  FIREBASE_CHECK_REVOKED: z
    .enum(["true", "false"])
    .default("false")
    .transform((value) => value === "true"),
});

type FirebaseEnv = z.infer<typeof firebaseEnvSchema>;

const FIREBASE_APP_NAME = "fastify-auth";

const createFirebaseApp = (env: FirebaseEnv): App => {
  const existing = getApps().find((app) => app.name === FIREBASE_APP_NAME);
  if (existing) return existing;

  const { FIREBASE_CLIENT_EMAIL: clientEmail, FIREBASE_PRIVATE_KEY: privateKey } = env;
  return initializeApp(
    {
      projectId: env.FIREBASE_PROJECT_ID,
      ...(clientEmail &&
        privateKey && {
          credential: cert({
            projectId: env.FIREBASE_PROJECT_ID,
            clientEmail,
            // Env files usually store the key with escaped newlines
            privateKey: privateKey.replace(/\\n/g, "\n"),
          }),
        }),
    },
    FIREBASE_APP_NAME,
  );
};

export interface FirebaseAuthOptions {
  /** The Auth instance. Only `verifyIdToken` is used, so tests pass a fake. */
  auth: Pick<Auth, "verifyIdToken">;
  /** Also ask Firebase whether the token was revoked or its user disabled (FIREBASE_CHECK_REVOKED). */
  checkRevoked?: boolean;
}

/**
 * Codes that say this token is not acceptable. Other `auth/` codes (internal-error,
 * invalid-credential, insufficient-permission) are about the setup or Firebase itself: they must
 * fail loudly instead of looking like every user having a bad token.
 */
const TOKEN_REJECTED = new Set([
  "auth/argument-error",
  "auth/id-token-expired",
  "auth/id-token-revoked",
  "auth/user-disabled",
  "auth/user-not-found",
]);

const isTokenRejected = (error: unknown): boolean =>
  typeof error === "object" &&
  error !== null &&
  "code" in error &&
  typeof error.code === "string" &&
  TOKEN_REJECTED.has(error.code);

/** Verifies Firebase ID tokens sent as `Authorization: Bearer <idToken>`. */
export const createFirebaseAuthProvider = ({
  auth,
  checkRevoked = false,
}: FirebaseAuthOptions): AuthProvider => {
  return {
    name: "firebase",
    getUser: async (request) => {
      const token = getBearerToken(request);
      if (!token) return null;

      try {
        const decoded = await auth.verifyIdToken(token, checkRevoked);
        const name: unknown = decoded.name;
        return {
          id: decoded.uid,
          email: decoded.email ?? null,
          emailVerified: decoded.email_verified === true,
          name: typeof name === "string" ? name : null,
        };
      } catch (error) {
        // Invalid and expired tokens (and, with checkRevoked, revoked ones) are auth failures;
        // anything else is infrastructure
        if (isTokenRejected(error)) return null;
        throw error;
      }
    },
  };
};

export const createAuthProvider = (_context: AuthProviderContext): AuthProvider => {
  const env = loadEnv(firebaseEnvSchema, process.env, "Firebase auth env");
  return createFirebaseAuthProvider({
    auth: getAuth(createFirebaseApp(env)),
    checkRevoked: env.FIREBASE_CHECK_REVOKED,
  });
};
