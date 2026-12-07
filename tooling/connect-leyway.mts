/**
 * Connects IS3A to a Leyway server through the Leyway CLI: signs in as a Leyway global
 * administrator, creates or repairs IS3A's OAuth client, registers IS3A as a third-party app, and
 * writes the client's credentials to an ignored env file. Every step converges, so rerunning keeps
 * the same client and app and only repairs what drifted.
 */
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import { z } from "zod";

import { IS3A_LEYWAY_ACTIONS, LEYWAY_ACTIONS_PATH } from "../apps/web/app/leyway/form-actions.ts";
import { LEYWAY_REQUESTED_PERMISSIONS } from "../apps/web/app/leyway/leyway-permissions.ts";

const webDir = fileURLToPath(new URL("../apps/web/", import.meta.url));
/**
 * Production credentials live outside the repository: a dev server serves files in its workspace,
 * and through a tunnel anyone can ask it for them.
 */
const stateDir = path.join(
  process.env.XDG_STATE_HOME ?? path.join(homedir(), ".local", "state"),
  "is3a",
);
const CALLBACK_PATH = "/api/leyway/install-callback";
// Also wrangler.jsonc's LEYWAY_URL, which local .env files override.
const PRODUCTION_LEYWAY = "https://leyway.com";
const LOOPBACK_HOSTNAMES = new Set(["127.0.0.1", "localhost", "[::1]"]);

// IS3A only acts as its installation, never as a person, so the client needs no identity scopes.
const OAUTH_SCOPES = ["backoffice"];

/** What IS3A asks each organization to grant; the admin page shows what it has not granted. */
const REQUESTED_PERMISSIONS = LEYWAY_REQUESTED_PERMISSIONS.map(({ namespace, permission }) => ({
  namespace,
  permission,
}));

const HELP = `Usage: vp run backoffice:connect -- [options]

Signs in to Leyway with the Leyway CLI (a Leyway global administrator is required), creates or
repairs IS3A's OAuth client, registers IS3A as a third-party Leyway app, and writes its credentials
to an ignored env file. Rerunning converges on the same client and app.

Options:
  --leyway-url URL   Leyway origin (default: LEYWAY_URL, or https://leyway.com)
  --app-url URL      This site's origin, for the install callback (default: http://localhost:5173)
  --dev              The app URL is a tunnel to the local dev server, such as
                     https://you.example.dev: set it up as development, like a loopback URL
  --slug SLUG        Permanent app slug (default: is3a, or is3a-dev for development)
  --name NAME        OAuth client name for a new client (default: IS3A, or IS3A (development))
  --leyway-cli PATH  Leyway CLI command or bin/run.js (default: LEYWAY_CLI, or leyway on PATH)
  --new-client       Create a new OAuth client when the stored one is not found on this server
  --rotate-secret    Issue the client a new secret when this machine has none for it. Anything
                     using the current secret, such as the deployed Worker, stops working until
                     it gets the new one.
  -h, --help         Show this help

Development (a loopback app URL, or --dev) writes apps/web/.env; with --dev it also lets the dev
server answer the tunnel's host. Leyway sends actions to the app URL, so only a Leyway on this
machine reaches a loopback one: use a tunnel with --dev to try actions against Leyway Cloud.
Any other app URL writes ${path.join(stateDir, "leyway.<Leyway host>.env")}, outside the
repository, to upload with wrangler secret bulk.

Without a stored secret, an existing client keeps its secret: registration is still updated, and
only --rotate-secret issues a new one. Leyway and app URLs other than loopback must use HTTPS.`;

const { values: flags } = parseArgs({
  // Vite+ forwards its task-argument separator to package scripts.
  args: process.argv.slice(2).filter((arg) => arg !== "--"),
  options: {
    "leyway-url": { type: "string" },
    "app-url": { type: "string", default: "http://localhost:5173" },
    slug: { type: "string" },
    name: { type: "string" },
    "leyway-cli": { type: "string" },
    "new-client": { type: "boolean" },
    "rotate-secret": { type: "boolean" },
    dev: { type: "boolean" },
    help: { type: "boolean", short: "h" },
  },
});

/** The URL's origin; HTTPS unless it is loopback, since IS3A sends secrets and tokens there. */
function originOf(value: string, flag: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`${flag} must be an absolute URL, got '${value}'.`);
  }
  if (
    url.protocol !== "https:" &&
    !(url.protocol === "http:" && LOOPBACK_HOSTNAMES.has(url.hostname))
  ) {
    throw new Error(`${flag} must use HTTPS unless it is loopback, got '${value}'.`);
  }
  return url.origin;
}

function readEnvFile(filePath: string): Map<string, string> {
  const values = new Map<string, string>();
  if (!existsSync(filePath)) {
    return values;
  }
  for (const line of readFileSync(filePath, "utf8").split("\n")) {
    const match = /^([A-Z0-9_]+)=(.*)$/u.exec(line);
    if (match !== null) {
      values.set(match[1], match[2]);
    }
  }
  return values;
}

/** Replaces the given keys in place and appends missing ones, keeping every other line. */
function writeEnvFile(filePath: string, updates: ReadonlyMap<string, string>): void {
  const lines = existsSync(filePath) ? readFileSync(filePath, "utf8").split("\n") : [];
  const pending = new Map(updates);
  const next = lines.map((line) => {
    const key = /^([A-Z0-9_]+)=/u.exec(line)?.[1];
    const value = key === undefined ? undefined : pending.get(key);
    if (key === undefined || value === undefined) {
      return line;
    }
    pending.delete(key);
    return `${key}=${value}`;
  });
  while (next.length > 0 && next.at(-1) === "") {
    next.pop();
  }
  for (const [key, value] of pending) {
    next.push(`${key}=${value}`);
  }
  // A temporary file renamed over the old one: an interrupted write leaves the old file whole, and
  // the result is private even when the old file was not. `.env.*` names stay unserved by Vite.
  mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const temporaryPath = `${path.dirname(filePath)}/.env.${String(process.pid)}.tmp`;
  writeFileSync(temporaryPath, `${next.join("\n")}\n`, { mode: 0o600 });
  chmodSync(temporaryPath, 0o600);
  renameSync(temporaryPath, filePath);
}

function runCli(cli: string, args: readonly string[], output: "inherit" | "capture"): string {
  // A path to the CLI's bin/run.js, as in a Leyway checkout, runs with this Node.
  const [command, commandArgs] = cli.endsWith(".js")
    ? [process.execPath, [cli, ...args]]
    : [cli, [...args]];
  const result = spawnSync(command, commandArgs, {
    env: { ...process.env, LEYWAY_OPEN_BROWSER: "0" },
    encoding: "utf8",
    stdio: ["inherit", output === "inherit" ? "inherit" : "pipe", "inherit"],
  });
  if (result.error !== undefined) {
    throw new Error(
      `Could not run the Leyway CLI (${cli}): ${result.error.message}. Pass --leyway-cli or set LEYWAY_CLI.`,
    );
  }
  if (result.status !== 0) {
    throw new Error(`leyway ${args[0] ?? ""} failed (exit ${String(result.status ?? "signal")}).`);
  }
  return result.stdout;
}

/**
 * Runs codemode in System scope and returns what it printed. The code returns JSON that is not a
 * string, since the CLI prints strings verbatim.
 */
function execSystem(cli: string, leywayUrl: string, code: string): string {
  return runCli(cli, ["exec", "system", code, "--base-url", leywayUrl], "capture");
}

const accountSchema = z.object({ userId: z.string().min(1), email: z.string() });
const clientResultSchema = z.object({
  clientId: z.string().min(1),
  clientSecret: z.string().min(1).nullable(),
  created: z.boolean(),
  secretMissing: z.boolean(),
  problems: z.array(z.string()),
});
const appResultSchema = z.object({
  appId: z.string(),
  slug: z.string(),
  created: z.boolean(),
  permissionsChanged: z.boolean(),
  actionsChanged: z.boolean(),
  actionsRevision: z.number(),
  problems: z.array(z.string()),
});

function connectLeyway(): void {
  if (flags.help === true) {
    console.log(HELP);
    return;
  }

  const appUrl = originOf(flags["app-url"], "--app-url");
  const appHost = new URL(appUrl).hostname;
  const loopback = LOOPBACK_HOSTNAMES.has(appHost);
  const development = loopback || flags.dev === true;
  const developmentEnv = readEnvFile(`${webDir}.env`);
  const leywayUrl = originOf(
    flags["leyway-url"] ??
      process.env.LEYWAY_URL ??
      (development ? developmentEnv.get("LEYWAY_URL") : undefined) ??
      PRODUCTION_LEYWAY,
    "--leyway-url",
  );
  // Not .env.production.local or anything in the repository: Vite and Wrangler load .env* files,
  // dev servers serve the workspace, and production secrets belong in the Worker's secret store.
  const envPath = development
    ? `${webDir}.env`
    : path.join(stateDir, `leyway.${new URL(leywayUrl).host.replace(":", "-")}.env`);
  const stored = development ? developmentEnv : readEnvFile(envPath);
  const cli = flags["leyway-cli"] ?? process.env.LEYWAY_CLI ?? "leyway";
  // Development and production use separate clients, and a slug belongs to one client forever.
  const slug = flags.slug ?? (development ? "is3a-dev" : "is3a");
  const name = flags.name ?? (development ? "IS3A (development)" : "IS3A");
  const callbackUrl = `${appUrl}${CALLBACK_PATH}`;
  const actionsUrl = `${appUrl}${LEYWAY_ACTIONS_PATH}`;
  // A third-party app's changed actions run only once each organization approves them.
  const actions = {
    kind: "endpoint",
    endpointUrl: actionsUrl,
    changeApproval: "installation",
    actions: IS3A_LEYWAY_ACTIONS,
  };

  console.log(`Leyway: ${leywayUrl}\nIS3A:   ${appUrl}\nApp:    app#${slug}\n`);

  console.log("1/4 Signing in to Leyway");
  // The CLI prints the approval link and code; open it and approve as a global administrator.
  runCli(cli, ["login", "--base-url", leywayUrl], "inherit");
  const account = accountSchema.parse(
    JSON.parse(execSystem(cli, leywayUrl, "async () => account.me()")),
  );
  console.log(`Signed in as ${account.email}`);

  console.log("\n2/4 Creating or repairing the OAuth client");
  // The app holding the slug keeps its client; otherwise the stored client is repaired, or a new
  // one is created. An existing client's secret changes only with --rotate-secret.
  const clientOutput = execSystem(
    cli,
    leywayUrl,
    `async () => {
      const want = ${JSON.stringify({
        storedClientId: stored.get("LEYWAY_OAUTH_CLIENT_ID") ?? "",
        // A stored client from another Leyway server is expected to be missing here. Otherwise a
        // missing client may only be one Leyway has not listed yet, and creating clients is not
        // idempotent, so a new one needs --new-client.
        mayCreate:
          flags["new-client"] === true ||
          (stored.get("LEYWAY_URL") ?? leywayUrl) !== leywayUrl ||
          (stored.get("LEYWAY_OAUTH_CLIENT_ID") ?? "") === "",
        hasStoredSecret: (stored.get("LEYWAY_OAUTH_CLIENT_SECRET") ?? "") !== "",
        rotateSecret: flags["rotate-secret"] === true,
        slug,
        name,
        redirectUris: [callbackUrl],
        scopes: OAUTH_SCOPES,
        applicationType: loopback ? "native" : "web",
      })};
      const listClients = async () => {
        const clients = [];
        let cursor = null;
        do {
          const page = await admin.oauthClientsList({ pageSize: 100, cursor });
          clients.push(...page.clients);
          cursor = page.nextCursor;
        } while (cursor !== null);
        return clients;
      };
      const findApp = async (matches) => {
        let cursor = null;
        do {
          const page = await admin.appsList({ pageSize: 100, cursor });
          const app = page.apps.find(matches);
          if (app) return app;
          cursor = page.nextCursor;
        } while (cursor !== null);
        return null;
      };
      // Everything below is checked before the first change: a wrong slug or a missing secret
      // must not leave another app's registration or a deployed secret half-changed.
      const appWithSlug = await findApp((app) => app.slug === want.slug);
      const wantedClientId = appWithSlug?.oauthClientId ?? want.storedClientId;
      const appOfClient = wantedClientId
        ? await findApp((app) => app.oauthClientId === wantedClientId)
        : null;
      if (appOfClient && appOfClient.slug !== want.slug) {
        throw new Error("OAuth client " + wantedClientId + " is registered as app#" + appOfClient.slug + ", not app#" + want.slug + ". Slugs never change: pass --slug " + appOfClient.slug + ", or --new-client for a new app.");
      }
      const existing = wantedClientId
        ? (await listClients()).find((client) => client.clientId === wantedClientId)
        : undefined;
      if (!existing && !want.mayCreate) {
        throw new Error("The stored OAuth client " + wantedClientId + " was not found on this Leyway server. If it was removed, rerun with --new-client to create another.");
      }
      if (appWithSlug && !existing) {
        throw new Error("app#" + want.slug + " is registered with OAuth client " + appWithSlug.oauthClientId + ", which no longer exists. Slugs never move to another client; pass another --slug.");
      }
      const needsSecret = existing && (existing.clientId !== want.storedClientId || !want.hasStoredSecret);
      if (needsSecret && existing.clientId !== want.storedClientId && !want.rotateSecret) {
        throw new Error("app#" + want.slug + " uses OAuth client " + existing.clientId + ", but the credentials file names " + (want.storedClientId || "no client") + ". Copy that client's secret into the file, or pass --rotate-secret to issue a new one (anything using the current secret stops working until it gets the new one).");
      }
      let clientId;
      let clientSecret = null;
      let created = false;
      let secretMissing = false;
      if (existing) {
        clientId = existing.clientId;
        // Reapplying is idempotent and restores client credentials, which listing cannot show.
        await admin.oauthClientsUpdate({
          clientId,
          redirectUris: want.redirectUris,
          scopes: want.scopes,
          clientCredentials: true,
        });
        if (needsSecret && want.rotateSecret) {
          clientSecret = (await admin.oauthClientsRotateSecret({ clientId })).clientSecret;
        } else if (needsSecret) {
          // The deployed Worker may hold the only copy; rotating would lock it out.
          secretMissing = true;
        }
      } else {
        const result = await admin.oauthClientsCreate({
          name: want.name,
          redirectUris: want.redirectUris,
          scopes: want.scopes,
          clientType: "confidential",
          applicationType: want.applicationType,
          clientCredentials: true,
        });
        clientId = result.clientId;
        clientSecret = result.clientSecret;
        created = true;
      }
      const saved = (await listClients()).find((client) => client.clientId === clientId);
      const problems = [];
      if (!saved) problems.push("the client is missing after saving it");
      else {
        if (saved.disabled) problems.push("the client is disabled");
        if (!(saved.redirectUris ?? []).includes(want.redirectUris[0])) problems.push("the callback URL is not registered");
        for (const scope of want.scopes) {
          if (!(saved.scopes ?? []).includes(scope)) problems.push("scope " + scope + " is missing");
        }
        if (saved.tokenEndpointAuthMethod !== "client_secret_basic") problems.push("the client is not confidential");
      }
      return { clientId, clientSecret, created, secretMissing, problems };
    }`,
  );
  const client = clientResultSchema.parse(JSON.parse(clientOutput));
  // Keep a newly issued secret even if a later step fails, so a rerun repairs the same client.
  // Deployed Workers read LEYWAY_URL from wrangler.jsonc, which a secret of that name would clash with.
  const credentials = new Map([["LEYWAY_OAUTH_CLIENT_ID", client.clientId]]);
  if (development) {
    credentials.set("LEYWAY_URL", leywayUrl);
    credentials.set("LEYWAY_ACTIONS_URL", actionsUrl);
  }
  if (development && !loopback) {
    // Vite answers only localhost unless told otherwise (vite.config.ts).
    credentials.set("IS3A_DEV_ALLOWED_HOSTS", appHost);
  }
  if (client.clientSecret !== null) {
    credentials.set("LEYWAY_OAUTH_CLIENT_SECRET", client.clientSecret);
  }
  writeEnvFile(envPath, credentials);
  if (client.problems.length > 0) {
    throw new Error(
      `OAuth client ${client.clientId} is not usable: ${client.problems.join("; ")}.`,
    );
  }
  const rotated = client.clientSecret !== null && !client.created ? " (issued a new secret)" : "";
  console.log(
    `${client.created ? "Created" : "Verified"} OAuth client ${client.clientId}${rotated}`,
  );
  if (client.secretMissing) {
    console.log(
      `  Kept its secret, which ${envPath} lacks: copy it there, or rerun with --rotate-secret.`,
    );
  }

  console.log("\n3/4 Registering IS3A as a third-party app");
  const appOutput = execSystem(
    cli,
    leywayUrl,
    `async () => {
      const want = ${JSON.stringify({
        slug,
        oauthClientId: client.clientId,
        requestedPermissions: REQUESTED_PERMISSIONS,
        requestedMemberReach: { kind: "none" },
        actions,
        trust: { kind: "third-party" },
      })};
      const findApp = async () => {
        let cursor = null;
        do {
          const page = await admin.appsList({ pageSize: 100, cursor });
          const app = page.apps.find((app) => app.oauthClientId === want.oauthClientId);
          if (app) return app;
          cursor = page.nextCursor;
        } while (cursor !== null);
        return null;
      };
      let app = await findApp();
      if (app && app.slug !== want.slug) {
        throw new Error("OAuth client " + want.oauthClientId + " is registered as app#" + app.slug + ", not app#" + want.slug + "; slugs never change. Nothing was changed.");
      }
      let created = false;
      let permissionsChanged = false;
      let actionsChanged = false;
      if (!app) {
        await admin.appsCreate(want);
        created = true;
      } else {
        permissionsChanged = (await admin.appsUpdatePermissions({ appId: app.id, requestedPermissions: want.requestedPermissions, requestedMemberReach: want.requestedMemberReach })).changed;
        actionsChanged = (await admin.appsUpdateActions({ appId: app.id, actions: want.actions })).changed;
        await admin.appsUpdateTrust({ appId: app.id, trust: want.trust });
      }
      app = await findApp();
      const problems = [];
      if (!app) problems.push("the app is missing after registering it");
      else {
        if (app.slug !== want.slug) problems.push("it is registered as app#" + app.slug + "; slugs never change, so pass --slug " + app.slug + " or connect with a new client");
        if (JSON.stringify(app.trust) !== JSON.stringify(want.trust)) problems.push("it is not registered as a third-party app");
        if (JSON.stringify(app.actions) !== JSON.stringify(want.actions)) problems.push("its stored actions differ from IS3A's");
        const requested = app.requestedPermissions.map((p) => p.namespace + "." + p.permission).sort();
        const wanted = want.requestedPermissions.map((p) => p.namespace + "." + p.permission).sort();
        if (JSON.stringify(requested) !== JSON.stringify(wanted)) problems.push("it requests [" + requested.join(", ") + "] instead of [" + wanted.join(", ") + "]");
      }
      return { appId: app?.id ?? "", slug: app?.slug ?? "", created, permissionsChanged, actionsChanged, actionsRevision: app?.actionsRevision ?? 0, problems };
    }`,
  );
  const app = appResultSchema.parse(JSON.parse(appOutput));
  if (app.problems.length > 0) {
    throw new Error(`App ${app.appId} is not usable: ${app.problems.join("; ")}.`);
  }
  const permissionsNote = app.permissionsChanged ? ", requested permissions updated" : "";
  const actionsNote = app.actionsChanged ? ", actions updated" : "";
  console.log(
    `${app.created ? "Registered" : "Verified"} app#${app.slug} (app ID ${app.appId}, actions revision ${String(app.actionsRevision)}${permissionsNote}${actionsNote})`,
  );

  console.log(`\n4/4 Wrote the client's credentials to ${envPath}`);
  const uploadPath = JSON.stringify(envPath);
  console.log(`
Next:
  ${
    development
      ? "1. Restart the dev server so it reads the new .env."
      : `1. Upload the credentials to the Worker:
       (cd apps/web && vp exec wrangler secret bulk ${uploadPath})
     Check that LEYWAY_ACTIONS_URL in apps/web/wrangler.jsonc is ${actionsUrl}.${
       leywayUrl === PRODUCTION_LEYWAY
         ? ""
         : `\n     Set LEYWAY_URL to ${leywayUrl} there too before deploying.`
     }`
  }
  2. Sign in to IS3A as an admin, open ${appUrl}/dashboard/admin/leyway, and choose
     Connect to Leyway. Pick the IS3A organization and approve IS3A's access.${
       app.permissionsChanged || app.actionsChanged
         ? `
  3. IS3A's requested permissions or actions changed. Organizations that installed it keep what
     they approved: an admin chooses Review access in Leyway on that page, ticks each newly
     requested permission (Leyway shows them unticked), and approves the new actions. Until then
     the page lists the permissions the organization has not granted.`
         : ""
     }
  Then check the actions from the organization's Leyway terminal:
       integrations.verify --connection-id 'app#${app.slug}'`);
}

try {
  connectLeyway();
} catch (error) {
  console.error(`\nError: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
}
