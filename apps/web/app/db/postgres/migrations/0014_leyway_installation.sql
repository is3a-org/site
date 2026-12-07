CREATE TABLE "leyway_installation" (
	"oauthClientId" text PRIMARY KEY NOT NULL,
	"leywayOrigin" text NOT NULL,
	"installationId" text NOT NULL,
	"appId" text NOT NULL,
	"owner" jsonb NOT NULL,
	"grantedPermissions" jsonb NOT NULL,
	"resourceScope" jsonb NOT NULL,
	"activation" integer NOT NULL,
	"status" text NOT NULL,
	"connectedByUserId" text NOT NULL,
	"connectedAt" timestamp NOT NULL,
	"updatedAt" timestamp NOT NULL
);
