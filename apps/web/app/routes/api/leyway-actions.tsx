import { getStripeFragment } from "~/fragno/stripe-durable-object";
import { handleLeywayAction } from "~/leyway/leyway-actions.server";
import { readLeywayConfig } from "~/leyway/leyway-client.server";
import { createLeywayInstallationStore } from "~/leyway/leyway-installation.server";
import { readServerEnvironmentVariable } from "~/lib/server-environment";
import { requestContext } from "~/request-context";

import type { Route } from "./+types/leyway-actions";

/** Leyway's signed calls to the form actions IS3A declares; see `~/leyway/form-actions`. */
export async function action({ request, context }: Readonly<Route.ActionArgs>): Promise<Response> {
  if (request.method !== "POST") {
    return new Response("Method Not Allowed", { status: 405, headers: { allow: "POST" } });
  }
  const config = readLeywayConfig();
  const endpointUrl = readServerEnvironmentVariable("LEYWAY_ACTIONS_URL");
  if (config === undefined || endpointUrl === "") {
    return Response.json({ message: "Leyway is not configured for this site." }, { status: 503 });
  }
  const { db, cloudflare } = context.get(requestContext);
  const siteOrigin = new URL(endpointUrl).origin;
  return handleLeywayAction(request, {
    config,
    endpointUrl,
    store: createLeywayInstallationStore(db),
    // Forms change in the Durable Object that runs their hooks, so Leyway hears of them at once.
    runAction: async (actionId, input) =>
      getStripeFragment(cloudflare.env).runFormAction(actionId, JSON.stringify(input), siteOrigin),
  });
}
