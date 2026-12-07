import { redirect } from "react-router";

import { requireAdmin } from "~/fragno/admin-auth.server";
import {
  LeywayConfigurationError,
  LeywayUnavailableError,
  readLeywayConfig,
} from "~/leyway/leyway-client.server";
import {
  clearLeywayInstallCookie,
  completeLeywayInstall,
  createLeywayInstallationStore,
  LEYWAY_ADMIN_PATH,
  type InstallResult,
} from "~/leyway/leyway-installation.server";
import { requestContext } from "~/request-context";

import type { Route } from "./+types/leyway-install-callback";

/** Where Leyway's install page sends the admin back, with a code to claim or a cancellation. */
export async function loader({ request, context }: Readonly<Route.LoaderArgs>): Promise<Response> {
  const { pool, db } = context.get(requestContext);
  const adminUserId = await requireAdmin(request, pool);
  const config = readLeywayConfig();
  let result: InstallResult | "not-configured" | "unavailable" | "misconfigured";
  if (config === undefined) {
    result = "not-configured";
  } else {
    try {
      result = await completeLeywayInstall(config, createLeywayInstallationStore(db), {
        callbackUrl: request.url,
        cookieHeader: request.headers.get("cookie") ?? "",
        adminUserId,
      });
    } catch (error) {
      if (error instanceof LeywayUnavailableError) {
        result = "unavailable";
      } else if (error instanceof LeywayConfigurationError) {
        console.error(error.message);
        result = "misconfigured";
      } else {
        throw error;
      }
    }
  }
  return redirect(`${LEYWAY_ADMIN_PATH}?result=${result}`, {
    headers: { "set-cookie": clearLeywayInstallCookie(request.url) },
  });
}
