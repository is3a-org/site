import {
  BackofficeApiRequestError,
  BackofficeApiUnreachableError,
} from "@fragno-dev/backoffice-api/v0/client";

import type {
  FormCreatedHookPayload,
  FormDeletedHookPayload,
  FormResponseSubmittedHookPayload,
  FormsConfig,
  StoredFormHookPayload,
} from "@fragno-dev/forms";

import {
  LeywayUnavailableError,
  type DeepReadonly,
  type LeywayConfig,
} from "./leyway-client.server.ts";
import {
  connectToLeyway,
  leywayOrganizationScope,
  type LeywayInstallationStore,
} from "./leyway-installation.server.ts";

/**
 * An event IS3A fires into its Leyway organization. Payloads name what changed, not what people
 * answered: agents read a submission's answers with the forms.submissions.get action, so personal
 * data only leaves IS3A when an agent asks for it.
 */
export interface LeywayFormEvent {
  readonly eventType: "form.created" | "form.updated" | "form.deleted" | "form.submitted";
  readonly payload: Readonly<Record<string, string | number | null>>;
  /** When it happened in IS3A, not when the hook ran. */
  readonly occurredAt: string;
  /** Stable across the hook's retries, so Leyway stores each event once. */
  readonly idempotencyKey: string;
}

/** What the durable hook knows about its own delivery. */
export interface FormHookDelivery {
  readonly hookName: string;
  readonly idempotencyKey: string;
}

function eventKey(delivery: Readonly<FormHookDelivery>): string {
  return `is3a:${delivery.hookName}:${delivery.idempotencyKey}`;
}

export function formCreatedEvent(
  form: DeepReadonly<FormCreatedHookPayload>,
  delivery: Readonly<FormHookDelivery>,
): LeywayFormEvent {
  return {
    eventType: "form.created",
    payload: { formId: form.id, title: form.title, slug: form.slug, status: form.status },
    occurredAt: form.createdAt,
    idempotencyKey: eventKey(delivery),
  };
}

export function formUpdatedEvent(
  form: DeepReadonly<StoredFormHookPayload>,
  delivery: Readonly<FormHookDelivery>,
): LeywayFormEvent {
  return {
    eventType: "form.updated",
    payload: {
      formId: form.id,
      title: form.title,
      slug: form.slug,
      status: form.status,
      version: form.version,
    },
    occurredAt: form.updatedAt,
    idempotencyKey: eventKey(delivery),
  };
}

export function formDeletedEvent(
  form: DeepReadonly<FormDeletedHookPayload>,
  delivery: Readonly<FormHookDelivery>,
): LeywayFormEvent {
  return {
    eventType: "form.deleted",
    payload: { formId: form.id, title: form.title, slug: form.slug },
    occurredAt: form.deletedAt,
    idempotencyKey: eventKey(delivery),
  };
}

export function formSubmittedEvent(
  response: DeepReadonly<FormResponseSubmittedHookPayload>,
  delivery: Readonly<FormHookDelivery>,
): LeywayFormEvent {
  return {
    eventType: "form.submitted",
    payload: {
      submissionId: response.id,
      formId: response.formId,
      formVersion: response.formVersion,
    },
    occurredAt: response.submittedAt,
    idempotencyKey: eventKey(delivery),
  };
}

export type FireResult =
  | "fired"
  /** IS3A is not linked to a Leyway organization, or its link ended: uninstalled or reinstalled. */
  | "not-connected"
  /** The organization approved only some projects, so its own scope is out of reach. */
  | "scope-refused"
  /** The organization did not grant events.emit. */
  | "not-permitted";

/**
 * Fires `event` into the linked organization as IS3A's installation. Throws when the outcome is
 * unknown, such as Leyway being down, so the durable hook retries; the idempotency key keeps a
 * retry from storing the event twice. Refusals are final and return why.
 */
export async function fireLeywayFormEvent(
  config: Readonly<LeywayConfig>,
  store: Readonly<LeywayInstallationStore>,
  event: Readonly<LeywayFormEvent>,
): Promise<FireResult> {
  const connection = await connectToLeyway(config, store, leywayOrganizationScope);
  if (
    connection.status === "not-connected" ||
    connection.status === "disconnected" ||
    connection.status === "stale"
  ) {
    return "not-connected";
  }
  if (connection.status === "refused") {
    return "scope-refused";
  }
  try {
    await connection.client.call(leywayOrganizationScope(connection.record), "events.fire", {
      eventType: event.eventType,
      payload: { ...event.payload },
      occurredAt: event.occurredAt,
      idempotencyKey: event.idempotencyKey,
    });
    return "fired";
  } catch (error) {
    if (error instanceof BackofficeApiRequestError && error.code === "forbidden") {
      return "not-permitted";
    }
    if (
      error instanceof BackofficeApiUnreachableError ||
      (error instanceof BackofficeApiRequestError && error.code === null)
    ) {
      throw new LeywayUnavailableError(error);
    }
    throw error;
  }
}

/** Where hooks fire events: IS3A's Leyway client and installation, or undefined when unconfigured. */
export type LeywayEventTarget = () =>
  | { readonly config: LeywayConfig; readonly store: LeywayInstallationStore }
  | undefined;

/**
 * The forms fragment's hooks that tell IS3A's Leyway organization what happened to its forms.
 * Durable hooks run them after the change commits, and retry them when they throw.
 */
export function leywayFormHooks(
  target: LeywayEventTarget,
): Pick<FormsConfig, "onFormCreated" | "onFormUpdated" | "onFormDeleted" | "onResponseSubmitted"> {
  async function fire(event: Readonly<LeywayFormEvent>): Promise<void> {
    const resolved = target();
    if (resolved === undefined) {
      return;
    }
    const result = await fireLeywayFormEvent(resolved.config, resolved.store, event);
    if (result !== "fired" && result !== "not-connected") {
      console.warn("[Leyway] Form event not delivered", { eventType: event.eventType, result });
    }
  }
  return {
    onFormCreated: async (form, context): Promise<void> => fire(formCreatedEvent(form, context)),
    onFormUpdated: async (form, context): Promise<void> => fire(formUpdatedEvent(form, context)),
    onFormDeleted: async (form, context): Promise<void> => fire(formDeletedEvent(form, context)),
    onResponseSubmitted: async (response, context): Promise<void> =>
      fire(formSubmittedEvent(response, context)),
  };
}
