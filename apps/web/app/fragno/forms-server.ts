import type { AuthMeResponse } from "@fragno-dev/auth";
import { createFormsFragment } from "@fragno-dev/forms";

import {
  createDrizzleDatabase,
  createPostgresPool,
  resolvePostgresPool,
  type PostgresPool,
} from "../db/postgres/is3a-postgres.ts";
import { leywayFormHooks } from "../leyway/form-events.server.ts";
import { readLeywayConfig } from "../leyway/leyway-client.server.ts";
import { createLeywayInstallationStore } from "../leyway/leyway-installation.server.ts";
import { createAdapter } from "./database-adapter.ts";
import { membershipRequestForm } from "./membership-request-form.ts";
import { createSimpleAuthServer } from "./simple-auth-server.ts";

type FormsFragment = ReturnType<typeof createFormsFragment>;

/** Where the forms fragment's routes live; `StripeFragmentDurableObject` forwards this path. */
export const FORMS_MOUNT_ROUTE = "/api/forms";

function createFormsFragmentWithHooks(pool: PostgresPool): FormsFragment {
  return createFormsFragment(
    {
      staticForms: [membershipRequestForm],
      // Tell IS3A's Leyway organization about form changes. StripeFragmentDurableObject runs these,
      // and only hears of them for writes through the instances it hosts, so every forms write goes
      // through it. A hook goes to the Leyway link of the deployment that runs it, so deployments
      // must not share a database (postgres.schema.ts).
      ...leywayFormHooks(() => {
        const config = readLeywayConfig();
        return config === undefined
          ? undefined
          : { config, store: createLeywayInstallationStore(createDrizzleDatabase(pool)) };
      }),
    },
    { databaseAdapter: createAdapter(pool), mountRoute: FORMS_MOUNT_ROUTE },
  );
}

export function createFormsServer(pool: PostgresPool | (() => PostgresPool)): FormsFragment {
  const resolvedPool = resolvePostgresPool(pool);
  const auth = createSimpleAuthServer(resolvedPool);

  const getSession = async (headers: Headers): Promise<AuthMeResponse["user"] | null> => {
    const response = await auth.callRoute("GET", "/me", { headers });
    if (response.type === "json") {
      return response.data.user;
    }
    // oxlint-disable-next-line unicorn/no-null -- COMPATIBILITY: Session lookup returns a nullable user, matching the authentication API contract.
    return null;
  };

  return createFormsFragmentWithHooks(resolvedPool).withMiddleware(
    async ({ path, headers }, { error }): Promise<Response | undefined> => {
      // Admin routes require admin role
      if (path.startsWith("/admin")) {
        const user = await getSession(headers);
        if (user?.role !== "admin") {
          return error({ message: "Unauthorized", code: "UNAUTHORIZED" }, 401);
        }
      }
      // Public routes (form viewing/submission) - no auth required
      return undefined;
    },
  );
}

/**
 * The forms fragment without the admin session check, for server code that authorizes its callers
 * itself, such as Leyway's signed action requests. Never mount it as a route handler, and write
 * through the one `StripeFragmentDurableObject` hosts, so its hooks run.
 */
export function createTrustedFormsServer(pool: PostgresPool): FormsFragment {
  return createFormsFragmentWithHooks(pool);
}

export const fragment: FormsFragment = createFormsServer(() => createPostgresPool());
