import { getStripeFragment } from "~/fragno/stripe-durable-object";
import { requestContext } from "~/request-context";

import type { Route } from "./+types/forms";

// The forms fragment runs in the Durable Object that runs its durable hooks, which hears of a
// change only when the change is made there.
export async function loader({ request, context }: Readonly<Route.LoaderArgs>): Promise<Response> {
  return getStripeFragment(context.get(requestContext).cloudflare.env).fetch(request);
}

export async function action({ request, context }: Readonly<Route.ActionArgs>): Promise<Response> {
  return getStripeFragment(context.get(requestContext).cloudflare.env).fetch(request);
}
