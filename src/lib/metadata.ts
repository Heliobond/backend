/**
 * Project metadata store (#24).
 *
 * Holds descriptive, non-telemetry information about a project: name,
 * description, location, installation date and arbitrary custom fields.
 * Solar panel specifications live in their own store (`lib/panels`) and are
 * surfaced alongside metadata at the route layer.
 */

export interface GeoLocation {
  /** Free-form label, e.g. "Lagos, Nigeria". */
  label: string;
  latitude?: number;
  longitude?: number;
}

export interface ProjectMetadata {
  project_id: number;
  name: string;
  description: string;
  location: GeoLocation;
  /** ISO-8601 date (YYYY-MM-DD) the installation went live. */
  installation_date: string;
  /** Arbitrary string-keyed custom fields. */
  custom: Record<string, string | number | boolean>;
  updated_at: string;
}

export interface MetadataInput {
  name?: unknown;
  description?: unknown;
  location?: unknown;
  installation_date?: unknown;
  custom?: unknown;
  /**
   * Array of custom field keys to delete (PATCH only).
   * Keys listed here will be removed from the custom fields object.
   */
  custom_delete?: unknown;
}

export class MetadataValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MetadataValidationError";
  }
}

const store = new Map<number, ProjectMetadata>();

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

function isCalendarDate(value: string): boolean {
  const date = new Date(value);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

export const MAX_METADATA_NAME_LENGTH = 255;
export const MAX_CUSTOM_FIELDS = 50;
export const MAX_CUSTOM_SERIALIZED_BYTES = 8 * 1024;

function validateLocation(raw: unknown): GeoLocation {
  if (typeof raw !== "object" || raw === null) {
    throw new MetadataValidationError("location must be an object with a label");
  }
  const loc = raw as Record<string, unknown>;
  if (typeof loc.label !== "string" || loc.label.trim().length === 0) {
    throw new MetadataValidationError("location.label must be a non-empty string");
  }
  const result: GeoLocation = { label: loc.label.trim() };
  if (loc.latitude !== undefined) {
    if (
      typeof loc.latitude !== "number" ||
      !Number.isFinite(loc.latitude) ||
      loc.latitude < -90 ||
      loc.latitude > 90
    ) {
      throw new MetadataValidationError("location.latitude must be a number between -90 and 90");
    }
    result.latitude = loc.latitude;
  }
  if (loc.longitude !== undefined) {
    if (
      typeof loc.longitude !== "number" ||
      !Number.isFinite(loc.longitude) ||
      loc.longitude < -180 ||
      loc.longitude > 180
    ) {
      throw new MetadataValidationError("location.longitude must be a number between -180 and 180");
    }
    result.longitude = loc.longitude;
  }
  return result;
}

function validateCustom(raw: unknown): Record<string, string | number | boolean> {
  if (raw === undefined) return {};
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new MetadataValidationError("custom must be an object of scalar values");
  }
  const entries = Object.entries(raw);
  if (entries.length > MAX_CUSTOM_FIELDS) {
    throw new MetadataValidationError(
      `custom must contain no more than ${MAX_CUSTOM_FIELDS} fields`,
    );
  }
  const out: Record<string, string | number | boolean> = {};
  for (const [key, value] of entries) {
    if (typeof value !== "string" && typeof value !== "number" && typeof value !== "boolean") {
      throw new MetadataValidationError(`custom.${key} must be a string, number or boolean`);
    }
    if (typeof value === "number" && !Number.isFinite(value)) {
      throw new MetadataValidationError(`custom.${key} must be a finite number`);
    }
    out[key] = value;
  }
  if (Buffer.byteLength(JSON.stringify(out), "utf8") > MAX_CUSTOM_SERIALIZED_BYTES) {
    throw new MetadataValidationError(
      `custom values must be no larger than ${MAX_CUSTOM_SERIALIZED_BYTES} bytes in total`,
    );
  }
  return out;
}

/**
 * Validate an array of custom field keys to delete.
 * Returns the validated array of keys.
 */
function validateCustomDelete(raw: unknown): string[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) {
    throw new MetadataValidationError("custom_delete must be an array of strings");
  }
  const keys: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") {
      throw new MetadataValidationError("custom_delete must contain only string keys");
    }
    if (item.trim().length === 0) {
      throw new MetadataValidationError("custom_delete keys must be non-empty strings");
    }
    keys.push(item);
  }
  return keys;
}

/** Validate a full metadata payload, returning a normalised object. */
export function validateMetadata(
  input: MetadataInput,
): Omit<ProjectMetadata, "project_id" | "updated_at"> {
  const { name, description, location, installation_date, custom } = input;

  if (typeof name !== "string" || name.trim().length === 0) {
    throw new MetadataValidationError("name must be a non-empty string");
  }
  if (name.trim().length > MAX_METADATA_NAME_LENGTH) {
    throw new MetadataValidationError(
      `name must be no longer than ${MAX_METADATA_NAME_LENGTH} characters`,
    );
  }
  if (typeof description !== "string") {
    throw new MetadataValidationError("description must be a string");
  }
  if (
    typeof installation_date !== "string" ||
    !ISO_DATE.test(installation_date) ||
    !isCalendarDate(installation_date)
  ) {
    throw new MetadataValidationError("installation_date must be a valid ISO date (YYYY-MM-DD)");
  }

  return {
    name: name.trim(),
    description,
    location: validateLocation(location),
    installation_date,
    custom: validateCustom(custom),
  };
}

export function setMetadata(projectId: number, input: MetadataInput): ProjectMetadata {
  const validated = validateMetadata(input);
  const meta: ProjectMetadata = {
    project_id: projectId,
    ...validated,
    updated_at: new Date().toISOString(),
  };
  store.set(projectId, meta);
  // Return a defensive copy to prevent external mutation of stored data
  return cloneMetadata(meta);
}

export function updateMetadata(projectId: number, patch: MetadataInput): ProjectMetadata {
  const existing = store.get(projectId);
  if (!existing) {
    throw new MetadataValidationError("no metadata exists for this project");
  }
  
  // Validate deletion keys first
  const keysToDelete = validateCustomDelete(patch.custom_delete);
  
  // Validate the incoming custom fields
  const incomingCustom = validateCustom(patch.custom);
  
  // Build merged custom fields: start with existing, exclude deleted keys, add new ones
  const keysToDeleteSet = new Set(keysToDelete);
  const mergedCustom: Record<string, string | number | boolean> = {};
  
  // Copy existing fields that are not marked for deletion
  for (const [key, value] of Object.entries(existing.custom)) {
    if (!keysToDeleteSet.has(key)) {
      mergedCustom[key] = value;
    }
  }
  
  // Apply additions/updates
  Object.assign(mergedCustom, incomingCustom);
  
  // Validate the final result against limits
  const entries = Object.entries(mergedCustom);
  if (entries.length > MAX_CUSTOM_FIELDS) {
    throw new MetadataValidationError(
      `custom must contain no more than ${MAX_CUSTOM_FIELDS} fields`,
    );
  }
  if (Buffer.byteLength(JSON.stringify(mergedCustom), "utf8") > MAX_CUSTOM_SERIALIZED_BYTES) {
    throw new MetadataValidationError(
      `custom values must be no larger than ${MAX_CUSTOM_SERIALIZED_BYTES} bytes in total`,
    );
  }

  const merged: MetadataInput = {
    name: patch.name ?? existing.name,
    description: patch.description ?? existing.description,
    location: patch.location ?? existing.location,
    installation_date: patch.installation_date ?? existing.installation_date,
    custom: mergedCustom,
  };
  return setMetadata(projectId, merged);
}

/**
 * Create a deep copy of ProjectMetadata to prevent external mutation.
 * Returns a defensive snapshot that is safe to expose at the read boundary.
 */
function cloneMetadata(meta: ProjectMetadata): ProjectMetadata {
  return {
    project_id: meta.project_id,
    name: meta.name,
    description: meta.description,
    location: {
      label: meta.location.label,
      ...(meta.location.latitude !== undefined && { latitude: meta.location.latitude }),
      ...(meta.location.longitude !== undefined && { longitude: meta.location.longitude }),
    },
    installation_date: meta.installation_date,
    custom: { ...meta.custom },
    updated_at: meta.updated_at,
  };
}

export function getMetadata(projectId: number): ProjectMetadata | undefined {
  const meta = store.get(projectId);
  return meta ? cloneMetadata(meta) : undefined;
}

export function listMetadata(): ProjectMetadata[] {
  return Array.from(store.values()).map(cloneMetadata);
}
