import type { DecodedIdToken } from "firebase-admin/auth";
import { describe, expect, it } from "vitest";
import { createFirebaseAuthProvider } from "../../src/auth/providers/firebase/index.ts";
import { bearer } from "../fakes/auth.ts";
import { buildTestApp } from "../helpers.ts";

const decoded = (overrides: Partial<DecodedIdToken> = {}): DecodedIdToken => ({
  uid: "firebase_uid_1",
  sub: "firebase_uid_1",
  aud: "project",
  iss: "https://securetoken.google.com/project",
  iat: 0,
  exp: 0,
  auth_time: 0,
  firebase: { identities: {}, sign_in_provider: "password" },
  email: "fire@example.com",
  name: "Fire Base",
  ...overrides,
});

const firebaseError = (code: string) => Object.assign(new Error(code), { code });

const buildWith = (
  verifyIdToken: (token: string, checkRevoked?: boolean) => Promise<DecodedIdToken>,
  options: { checkRevoked?: boolean } = {},
) => buildTestApp({ auth: createFirebaseAuthProvider({ auth: { verifyIdToken }, ...options }) });

describe("Firebase auth provider", () => {
  it("maps a verified ID token to the user", async () => {
    const app = await buildWith(async (token) => {
      expect(token).toBe("id-token");
      return decoded();
    });

    const response = await app.inject({ method: "GET", url: "/api/me", headers: bearer("id-token") });

    expect(response.json()).toEqual({
      id: "firebase_uid_1",
      email: "fire@example.com",
      emailVerified: false,
      name: "Fire Base",
    });
    await app.close();
  });

  it("says the email is verified only when the token does", async () => {
    const app = await buildWith(async () => decoded({ email_verified: true }));

    const response = await app.inject({ method: "GET", url: "/api/me", headers: bearer("id-token") });

    expect(response.json()).toMatchObject({ emailVerified: true });
    await app.close();
  });

  it("asks Firebase whether the token was revoked only when told to", async () => {
    const calls: (boolean | undefined)[] = [];
    const verifyIdToken = async (_token: string, checkRevoked?: boolean) => {
      calls.push(checkRevoked);
      return decoded();
    };

    for (const options of [{}, { checkRevoked: true }]) {
      const app = await buildWith(verifyIdToken, options);
      await app.inject({ method: "GET", url: "/api/me", headers: bearer("id-token") });
      await app.close();
    }

    expect(calls).toEqual([false, true]);
  });

  it.each(["auth/id-token-revoked", "auth/user-disabled", "auth/user-not-found"])(
    "returns 401 for %s",
    async (code) => {
      const app = await buildWith(
        async () => {
          throw firebaseError(code);
        },
        { checkRevoked: true },
      );

      const response = await app.inject({ method: "GET", url: "/api/me", headers: bearer("revoked") });

      expect(response.statusCode).toBe(401);
      await app.close();
    },
  );

  it("returns 401 for invalid or expired tokens", async () => {
    const app = await buildWith(async () => {
      throw firebaseError("auth/id-token-expired");
    });

    const response = await app.inject({ method: "GET", url: "/api/me", headers: bearer("old") });

    expect(response.statusCode).toBe(401);
    await app.close();
  });

  // A wrong setup must not look like every user having a bad token
  it.each([
    "app/network-error",
    "auth/internal-error",
    "auth/invalid-credential",
    "auth/insufficient-permission",
  ])("returns 500 for %s, which is not about the token", async (code) => {
    const app = await buildWith(async () => {
      throw firebaseError(code);
    });

    const response = await app.inject({ method: "GET", url: "/api/me", headers: bearer("x") });

    expect(response.statusCode).toBe(500);
    await app.close();
  });
});
