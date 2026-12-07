import { Alert, AlertDescription, AlertTitle } from "@is3a/design-system/alert";
import { Badge } from "@is3a/design-system/badge";
import { BreadcrumbItem, BreadcrumbPage } from "@is3a/design-system/breadcrumb";
import { Button } from "@is3a/design-system/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
} from "@is3a/design-system/card";
import type { JSX } from "react";
import { Form, redirect, useNavigation } from "react-router";

import { DashboardBreadcrumb } from "~/components/dashboard-breadcrumb";
import { requireAdmin } from "~/fragno/admin-auth.server";
import type { ReadonlyRouteProps } from "~/fragno/readonly-route-props";
import { readFormText } from "~/fragno/request-form";
import {
  LeywayConfigurationError,
  LeywayUnavailableError,
  readLeywayConfig,
} from "~/leyway/leyway-client.server";
import {
  connectToLeyway,
  createLeywayInstallationStore,
  leywayWorkspaceScope,
  startLeywayInstall,
} from "~/leyway/leyway-installation.server";
import { missingLeywayPermissions, type LeywayPermission } from "~/leyway/leyway-permissions";
import { formatAssociationDateTime } from "~/lib/date-utils";
import { requestContext } from "~/request-context";

import type { Route } from "./+types/leyway";

/** What admins may see: the installation's shape, never IS3A's client secret or tokens. */
interface LeywayConnectionView {
  readonly status: "connected" | "disconnected";
  readonly organizationId: string;
  readonly permissions: readonly string[];
  /** Requested permissions the organization has not granted, and the features they hold back. */
  readonly missingPermissions: readonly LeywayPermission[];
  readonly resources: "everything" | number;
  readonly connectedAt: string;
}

type LeywayLoaderData =
  | { readonly configured: false; readonly result: ResultKey | undefined }
  | {
      readonly configured: true;
      readonly leywayOrigin: string;
      readonly connection: LeywayConnectionView | undefined;
      readonly result: ResultKey | undefined;
    };

type CheckResult =
  | "connected"
  | "disconnected"
  | "stale"
  | "not-connected"
  | "refused"
  | "unavailable";

interface StatusMessage {
  readonly tone: "success" | "warning" | "destructive";
  readonly text: string;
}

const RESULT_MESSAGES = {
  connected: { tone: "success", text: "IS3A is connected to your Leyway organization." },
  cancelled: { tone: "warning", text: "Connecting was cancelled in Leyway. Nothing changed." },
  "invalid-state": {
    tone: "destructive",
    text: "That link came from another session or expired. Start connecting again from this page.",
  },
  "invalid-code": {
    tone: "destructive",
    text: "Leyway's approval expired before IS3A could use it. Connect again.",
  },
  personal: {
    tone: "destructive",
    text: "IS3A was installed for a personal account. Connect again and choose the IS3A organization.",
  },
  "already-claimed": {
    tone: "destructive",
    text: "That organization's installation is already linked to another site. Uninstall IS3A there in Leyway, then connect again.",
  },
  stale: {
    tone: "warning",
    text: "The installation changed in Leyway while connecting. Connect again.",
  },
  unavailable: { tone: "warning", text: "Leyway could not be reached. Try again shortly." },
  misconfigured: {
    tone: "destructive",
    text: "Leyway rejected IS3A's credentials. A developer needs to run backoffice:connect again.",
  },
  "not-configured": {
    tone: "destructive",
    text: "Leyway is not configured for this site.",
  },
} satisfies Record<string, StatusMessage>;

const CHECK_MESSAGES = {
  connected: { tone: "success", text: "Leyway accepts IS3A's installation." },
  disconnected: {
    tone: "warning",
    text: "IS3A is no longer installed in the Leyway organization. Connect again to restore it.",
  },
  stale: {
    tone: "warning",
    text: "IS3A was installed again in the Leyway organization without connecting from here, so IS3A stopped using it. Connect again to link the new installation.",
  },
  "not-connected": { tone: "warning", text: "IS3A is not connected to Leyway yet." },
  refused: {
    tone: "warning",
    text: "IS3A is installed, but the organization approved only some of its projects.",
  },
  unavailable: { tone: "warning", text: "Leyway could not be reached. Try again shortly." },
} satisfies Record<CheckResult, StatusMessage>;

type ResultKey = keyof typeof RESULT_MESSAGES;

function isResultKey(value: string): value is ResultKey {
  return Object.hasOwn(RESULT_MESSAGES, value);
}

/** The outcome the install callback redirected here with, if any. */
function resultFrom(request: Request): ResultKey | undefined {
  const result = new URL(request.url).searchParams.get("result") ?? "";
  return isResultKey(result) ? result : undefined;
}

export async function loader({
  request,
  context,
}: Readonly<Route.LoaderArgs>): Promise<LeywayLoaderData> {
  const { pool, db } = context.get(requestContext);
  await requireAdmin(request, pool);
  const result = resultFrom(request);
  const config = readLeywayConfig();
  if (config === undefined) {
    return { configured: false, result };
  }
  const record = await createLeywayInstallationStore(db).load(config.clientId);
  return {
    configured: true,
    leywayOrigin: config.origin,
    result,
    connection:
      record === undefined
        ? undefined
        : {
            status: record.status,
            organizationId: record.owner.orgId,
            permissions: record.grantedPermissions.map(
              ({ namespace, permission }) => `${namespace}.${permission}`,
            ),
            missingPermissions: missingLeywayPermissions(record.grantedPermissions),
            resources:
              record.resourceScope.kind === "owner"
                ? "everything"
                : record.resourceScope.projectIds.length,
            connectedAt: record.connectedAt,
          },
  };
}

export async function action({
  request,
  context,
}: Readonly<Route.ActionArgs>): Promise<Response | { readonly check: CheckResult }> {
  const { pool, db } = context.get(requestContext);
  const adminUserId = await requireAdmin(request, pool);
  const config = readLeywayConfig();
  if (config === undefined) {
    throw new Response("Leyway is not configured", { status: 409 });
  }
  const intent = readFormText(await request.formData(), "intent");
  if (intent === "connect") {
    const record = await createLeywayInstallationStore(db).load(config.clientId);
    const { location, setCookie } = startLeywayInstall(config, {
      requestUrl: request.url,
      adminUserId,
      linkedOwner: record?.owner,
    });
    return redirect(location, { headers: { "set-cookie": setCookie } });
  }
  if (intent === "check") {
    try {
      const connection = await connectToLeyway(
        config,
        createLeywayInstallationStore(db),
        leywayWorkspaceScope,
      );
      return { check: connection.status === "issued" ? "connected" : connection.status };
    } catch (error) {
      if (error instanceof LeywayUnavailableError) {
        return { check: "unavailable" };
      }
      if (error instanceof LeywayConfigurationError) {
        throw new Response(error.message, { status: 500 });
      }
      throw error;
    }
  }
  throw new Response("Unknown intent", { status: 400 });
}

function StatusAlert({
  message,
}: Readonly<{
  message: StatusMessage | undefined;
}>): JSX.Element | undefined {
  if (message === undefined) {
    return undefined;
  }
  return (
    <Alert variant={message.tone}>
      <AlertDescription>{message.text}</AlertDescription>
    </Alert>
  );
}

function describeConnection(connection: Readonly<LeywayConnectionView> | undefined): string {
  if (connection === undefined) {
    return "IS3A is not linked to a Leyway organization yet.";
  }
  return connection.status === "connected"
    ? "IS3A acts in this organization as its installation, within what you approved."
    : "IS3A's installation in this organization ended in Leyway: it was uninstalled, or installed again without connecting from here. Its data here is kept; connect again to restore access.";
}

/** Features held back because the organization has not granted what they need. */
function MissingPermissions({
  missing,
}: Readonly<{ missing: readonly LeywayPermission[] }>): JSX.Element | undefined {
  if (missing.length === 0) {
    return undefined;
  }
  return (
    <Alert variant="warning">
      <AlertTitle>Some features are off</AlertTitle>
      <AlertDescription>
        <p>The Leyway organization has not granted IS3A:</p>
        <ul className="list-disc pl-5">
          {missing.map(({ namespace, permission, feature }) => (
            <li key={`${namespace}.${permission}`}>
              <code>
                {namespace}.{permission}
              </code>{" "}
              — {feature}
            </li>
          ))}
        </ul>
        <p>
          Choose Review access in Leyway and tick them; Leyway shows permissions IS3A asked for
          after you connected unticked.
        </p>
      </AlertDescription>
    </Alert>
  );
}

function ConnectionDetails({
  connection,
}: Readonly<{ connection: LeywayConnectionView }>): JSX.Element {
  return (
    <dl className="grid grid-cols-[max-content_1fr] gap-x-6 gap-y-3 text-sm">
      <dt className="text-muted-foreground">Organization ID</dt>
      <dd className="font-mono">{connection.organizationId}</dd>
      <dt className="text-muted-foreground">Resources</dt>
      <dd>
        {connection.resources === "everything"
          ? "Everything in the organization"
          : `${connection.resources} selected project${connection.resources === 1 ? "" : "s"}`}
      </dd>
      <dt className="text-muted-foreground">Permissions</dt>
      <dd className="flex flex-wrap gap-1.5">
        {connection.permissions.length === 0 ? (
          <span className="text-muted-foreground">None</span>
        ) : (
          connection.permissions.map((permission) => (
            <Badge key={permission} variant="secondary">
              {permission}
            </Badge>
          ))
        )}
      </dd>
      <dt className="text-muted-foreground">Connected</dt>
      <dd>{formatAssociationDateTime(new Date(connection.connectedAt))}</dd>
    </dl>
  );
}

export default function LeywayPage({
  loaderData,
  actionData,
}: ReadonlyRouteProps<Route.ComponentProps>): JSX.Element {
  const navigation = useNavigation();
  const busy = navigation.state !== "idle";
  const connection = loaderData.configured ? loaderData.connection : undefined;
  const checkMessage =
    actionData === undefined || !("check" in actionData)
      ? undefined
      : CHECK_MESSAGES[actionData.check];

  return (
    <>
      <DashboardBreadcrumb>
        <BreadcrumbItem>
          <BreadcrumbPage>Leyway</BreadcrumbPage>
        </BreadcrumbItem>
      </DashboardBreadcrumb>

      <div className="flex max-w-3xl flex-1 flex-col gap-6 p-4">
        <div>
          <h2 className="text-2xl font-bold">Leyway</h2>
          <p className="text-muted-foreground">
            Connect IS3A to its Leyway organization to use Leyway&apos;s AI. Leyway asks you to
            choose the organization and approve what IS3A may do there.
          </p>
        </div>

        <StatusAlert
          message={loaderData.result === undefined ? undefined : RESULT_MESSAGES[loaderData.result]}
        />
        <StatusAlert message={checkMessage} />

        {loaderData.configured ? (
          <Card>
            <CardHeader>
              <CardTitle className="flex items-center gap-2">
                Organization
                {connection === undefined ? (
                  <Badge variant="outline">Not connected</Badge>
                ) : (
                  <Badge variant={connection.status === "connected" ? "success" : "warning"}>
                    {connection.status === "connected" ? "Connected" : "Disconnected"}
                  </Badge>
                )}
              </CardTitle>
              <CardDescription>{describeConnection(connection)}</CardDescription>
            </CardHeader>
            {connection !== undefined && (
              <CardContent className="flex flex-col gap-3">
                <p className="text-sm text-muted-foreground">
                  Leyway server: {loaderData.leywayOrigin}
                </p>
                {connection.status === "connected" && (
                  <MissingPermissions missing={connection.missingPermissions} />
                )}
                <ConnectionDetails connection={connection} />
              </CardContent>
            )}
            <CardFooter className="gap-2">
              <Form method="post">
                <input type="hidden" name="intent" value="connect" />
                <Button type="submit" disabled={busy}>
                  {connection?.status === "connected"
                    ? "Review access in Leyway"
                    : "Connect to Leyway"}
                </Button>
              </Form>
              {connection?.status === "connected" && (
                <Form method="post">
                  <input type="hidden" name="intent" value="check" />
                  <Button type="submit" variant="outline" disabled={busy}>
                    Check connection
                  </Button>
                </Form>
              )}
            </CardFooter>
          </Card>
        ) : (
          <Alert variant="warning">
            <AlertTitle>Leyway is not configured</AlertTitle>
            <AlertDescription>
              Set LEYWAY_URL, LEYWAY_OAUTH_CLIENT_ID, and LEYWAY_OAUTH_CLIENT_SECRET for this
              deployment. Locally, <code>vp run backoffice:connect</code> writes them.
            </AlertDescription>
          </Alert>
        )}
      </div>
    </>
  );
}
