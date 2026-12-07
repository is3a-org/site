/**
 * What IS3A asks each Leyway organization to grant, and the feature each permission enables.
 * `backoffice:connect` requests this list and the admin page shows which ones the organization has
 * not granted. This module imports nothing at runtime, so the setup script can load it with Node.
 */
export interface LeywayPermission {
  readonly namespace: string;
  readonly permission: string;
  /** What IS3A does with it, as the admin page tells admins. */
  readonly feature: string;
}

/**
 * Request only what IS3A's own calls use: owners review this list on the install page. A permission
 * added later stays ungranted in an organization until an admin grants it there.
 */
export const LEYWAY_REQUESTED_PERMISSIONS: readonly LeywayPermission[] = [
  {
    namespace: "events",
    permission: "emit",
    feature: "Form events: Leyway hears when forms change or receive submissions.",
  },
];

/** The requested permissions `granted` lacks. */
export function missingLeywayPermissions(
  granted: readonly Readonly<{ namespace: string; permission: string }>[],
): readonly LeywayPermission[] {
  return LEYWAY_REQUESTED_PERMISSIONS.filter(
    (requested) =>
      !granted.some(
        ({ namespace, permission }) =>
          namespace === requested.namespace && permission === requested.permission,
      ),
  );
}
