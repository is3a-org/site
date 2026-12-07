import {
  AppActionRequestError,
  createAppActionVerifier,
  type AppActionTokenClaims,
} from "@fragno-dev/backoffice-api/v0/app-actions";
import { backofficeScopeRootOwner } from "@fragno-dev/backoffice-api/v0/shared/scope";

import type { FormActionInput } from "./form-actions.server";
import type { LeywayConfig } from "./leyway-client.server";
import {
  IS3A_TENANT,
  type LeywayInstallationRecord,
  type LeywayInstallationStore,
} from "./leyway-installation.server";

type Verifier = ReturnType<typeof createAppActionVerifier>;

/** Verifiers cache Leyway's signing keys, so each lives as long as the isolate. */
const verifiers = new Map<string, Verifier>();

function verifierFor(config: Readonly<LeywayConfig>, endpointUrl: string): Verifier {
  const key = `${config.origin} ${endpointUrl}`;
  const existing = verifiers.get(key);
  if (existing !== undefined) {
    return existing;
  }
  const verifier = createAppActionVerifier({
    backofficeOrigin: config.origin,
    endpointUrl,
    fetch: config.fetch,
  });
  verifiers.set(key, verifier);
  return verifier;
}

function message(status: number, text: string): Response {
  return Response.json({ message: text }, { status });
}

/**
 * Whether the signed request is for the installation IS3A claimed: same app, activation, and linked
 * account, in the organization IS3A links to. A reinstall that IS3A has not claimed yet fails this.
 */
function isLinkedInstallation(
  claims: Readonly<AppActionTokenClaims>,
  record: LeywayInstallationRecord | undefined,
): boolean {
  if (record?.status !== "connected") {
    return false;
  }
  const owner = backofficeScopeRootOwner(claims.scopeRestriction);
  return (
    claims.installation.appId === record.appId &&
    claims.installation.activation === record.activation &&
    claims.installation.externalAccount.id === IS3A_TENANT.id &&
    owner.kind === "org" &&
    owner.orgId === record.owner.orgId
  );
}

/**
 * The largest action request IS3A reads. Inputs are a form's fields at most; the bound stops an
 * unauthenticated sender from making the Worker buffer a large body before its signature is checked.
 */
export const MAX_ACTION_REQUEST_BYTES = 256 * 1024;

class RequestTooLargeError extends Error {
  public override readonly name = "RequestTooLargeError";
}

/** Passes bytes through until more than `limit` have passed, then fails the stream. */
function byteLimit(limit: number): TransformStream<Uint8Array, Uint8Array> {
  let total = 0;
  return new TransformStream({
    transform(chunk, controller): void {
      total += chunk.byteLength;
      if (total > limit) {
        controller.error(new RequestTooLargeError());
        return;
      }
      controller.enqueue(chunk);
    },
  });
}

/**
 * The request with its body read, or undefined when the body exceeds `MAX_ACTION_REQUEST_BYTES`,
 * whether or not it declared its length. The verifier hashes the exact bytes, which this keeps.
 */
async function withBoundedBody(request: Request): Promise<Request | undefined> {
  const declared = Number(request.headers.get("content-length") ?? "0");
  if (declared > MAX_ACTION_REQUEST_BYTES) {
    return undefined;
  }
  let body: ArrayBuffer;
  try {
    const limited = request.body?.pipeThrough(byteLimit(MAX_ACTION_REQUEST_BYTES));
    body = await new Response(limited).arrayBuffer();
  } catch (error) {
    if (error instanceof RequestTooLargeError) {
      return undefined;
    }
    throw error;
  }
  return new Request(request.url, { method: request.method, headers: request.headers, body });
}

export interface LeywayActionContext {
  readonly config: LeywayConfig;
  /** The exact URL registered as IS3A's action endpoint; tokens are addressed to it. */
  readonly endpointUrl: string;
  readonly store: LeywayInstallationStore;
  /**
   * Runs a verified call to one of IS3A's actions and answers as HTTP would: a status and a JSON
   * body, the action's output or `{ message }`. Unknown action IDs answer 404.
   */
  readonly runAction: (
    actionId: string,
    input: FormActionInput,
  ) => Promise<Readonly<{ status: number; body: string }>>;
}

/**
 * Serves the actions IS3A declares to Leyway. Leyway signs each request for one installation; any
 * member Leyway lets call IS3A's actions acts on IS3A's forms, within what the organization approved.
 */
export async function handleLeywayAction(
  request: Request,
  context: Readonly<LeywayActionContext>,
): Promise<Response> {
  const bounded = await withBoundedBody(request);
  if (bounded === undefined) {
    return message(413, "The request is too large.");
  }
  let verified;
  try {
    verified = await verifierFor(context.config, context.endpointUrl)(bounded);
  } catch (error) {
    if (error instanceof AppActionRequestError) {
      return message(error.status, error.message);
    }
    throw error;
  }
  const { claims, request: call } = verified;
  const record = await context.store.load(context.config.clientId);
  if (!isLinkedInstallation(claims, record)) {
    return message(
      403,
      "This Leyway installation is not the one linked to IS3A. Connect it again.",
    );
  }
  if (call.type === "ping") {
    return Response.json({ ok: true });
  }
  // IS3A routes no Leyway events to itself, so a notification is someone else's mistake.
  if (call.type === "event") {
    return message(404, "IS3A does not take Leyway events.");
  }
  const result = await context.runAction(call.actionId, call.input);
  return new Response(result.body, {
    status: result.status,
    headers: { "content-type": "application/json" },
  });
}
