"use client";

import {
  sourceReceipts,
  type SourceReceipt,
} from "@/lib/pkm/living-source-receipts";

import { PkmDomainResourceService } from "@/lib/pkm/pkm-domain-resource";
import { buildPersonalKnowledgeModelStructureArtifacts } from "@/lib/personal-knowledge-model/manifest";
import { PkmWriteCoordinator } from "@/lib/services/pkm-write-coordinator";
import { PersonalKnowledgeModelService } from "@/lib/services/personal-knowledge-model-service";
import type { PkmRequestedWorkflowAuthorization } from "@/lib/personal-knowledge-model/mutation-plan";
import type { LocationPkmFinalizeAuthorizationV1 } from "@/lib/services/one-location-onboarding-run-client";
import type { OneLocationPreVaultDraft } from "@/lib/services/one-location-pre-vault-draft-service";
import type { DomainManifest } from "@/lib/personal-knowledge-model/manifest";
import { haversineMeters } from "@/lib/one-location/marker-interpolation";
import { splitCheckInPlaceLabel } from "@/lib/one-location/check-in-place-label";
import { recordSavedPlaceChanges } from "@/lib/one-location/saved-place-activity";
import { snapshotLiveActivityOwner } from "@/lib/pkm/live-activity/live-activity-journal";
import { normalizeCheckedInPlaceCategory, type CheckedInPlaceCategory } from "@/lib/one-location/nearby-places";
import {
  normalizeSavedLocationAddressDetails,
  type SavedLocationAddressDetails,
} from "@/lib/one-location/saved-location-address";

export const LOCATION_PKM_DOMAIN = "location";

const SAVED_PLACES_KEY = "saved_places";
// v2 adds addressBase + addressDetails. v1 entries stay valid and readable --
// both fields are optional, and a place saved before this simply has no parts
// recorded, which the edit flow handles by treating its address as the base.
const SAVED_PLACES_SCHEMA_VERSION = 2;
const MAX_LABEL_LENGTH = 40;
const MAX_ADDRESS_LENGTH = 300;
export const SAVED_LOCATION_DUPLICATE_RADIUS_METERS = 25;

export type SavedLocationCategory = "home" | "work" | "other";

const SAVED_LOCATION_CATEGORY_PRIORITY: Record<SavedLocationCategory, number> =
  {
    home: 0,
    work: 1,
    other: 2,
  };

/**
 * Which label to pre-select when someone saves a place.
 *
 * The picker used to open with nothing chosen, so the primary button sat dead
 * behind "Pick Home, Work or Other first." -- an extra tap demanded before the
 * screen would do the one thing it exists for. On the first save the answer is
 * almost always Home, so ask for nothing and pre-select it.
 *
 * It cannot simply always be Home: `generateId` gives Home and Work fixed ids,
 * so they are singletons, and pre-selecting an occupied one would quietly
 * overwrite a place already saved when the person pressed Save. So this walks
 * Home -> Work -> Other and returns the first that is still free. "Other" holds
 * many places, so there is always an answer and the button is never dead.
 */
export function defaultSavedLocationCategory(
  existing: readonly Pick<SavedLocation, "category">[] = [],
): SavedLocationCategory {
  const taken = new Set(existing.map((location) => location.category));
  if (!taken.has("home")) return "home";
  if (!taken.has("work")) return "work";
  return "other";
}

export type SavedLocation = {
  id: string;
  category: SavedLocationCategory;
  label: string;
  latitude: number;
  longitude: number;
  /** The composed, human-readable line. What every reader displays. */
  address?: string | null;
  /**
   * The street address on its own, before the entrance details were folded in.
   *
   * Kept so an edit can rebuild `address` from its parts instead of composing
   * on top of the previous composition. Without it, saving an edit prepended
   * the entrance details to a string that already began with them -- "Flat 5C,
   * Flat 4B, Blue gate building, ..." -- growing until it hit the 300-character
   * ceiling and was truncated.
   */
  addressBase?: string | null;
  /**
   * The entrance details as the owner entered them, so re-opening a saved
   * place shows what they typed rather than empty fields it then refuses to
   * save without.
   */
  addressDetails?: SavedLocationAddressDetails | null;
  savedAt: string;
  /** Venue identity and visit time, when recorded by a check-in. */
  placeName?: string | null;
  placeId?: string | null;
  placeCategory?: CheckedInPlaceCategory | null;
  checkedInAt?: string | null;
  /** Explicit saves from the check-out flow belong in Checked In Places. */
  savedFrom?: "check_in";
};

export type SavedLocationVaultContext = {
  userId: string;
  vaultKey: string | null;
  vaultOwnerToken: string | null;
  beforeEffect?: () => Promise<void>;
};

export class DuplicateSavedLocationError extends Error {
  readonly code = "duplicate_saved_location";
  readonly existingCategory: SavedLocationCategory;
  readonly existingLabel: string;

  constructor(existingLocation: SavedLocation) {
    super(duplicateSavedLocationMessage(existingLocation));
    this.name = "DuplicateSavedLocationError";
    this.existingCategory = existingLocation.category;
    this.existingLabel = duplicateLocationLabel(existingLocation);
  }
}

type SavedPlacesEnvelope = {
  schema_version: number;
  locations: SavedLocation[];
  updated_at: string;
};

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

/**
 * Read back the entrance details, tolerating anything. A malformed or missing
 * block means "no parts recorded", never a rejected saved place: losing a
 * person's Home over an unexpected field would be far worse than showing its
 * detail fields empty.
 */
function sanitizeAddressDetails(
  value: unknown,
): SavedLocationAddressDetails | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  const details = normalizeSavedLocationAddressDetails({
    houseOrFlat: typeof raw.houseOrFlat === "string" ? raw.houseOrFlat : "",
    buildingColor:
      typeof raw.buildingColor === "string" ? raw.buildingColor : "",
    landmark: typeof raw.landmark === "string" ? raw.landmark : "",
    postalCode: typeof raw.postalCode === "string" ? raw.postalCode : "",
  });
  const hasAnything =
    details.houseOrFlat ||
    details.buildingColor ||
    details.landmark ||
    details.postalCode;
  return hasAnything ? details : null;
}

function isValidLocation(value: unknown): value is SavedLocation {
  if (!value || typeof value !== "object") return false;
  const location = value as Record<string, unknown>;
  return (
    typeof location.id === "string" &&
    location.id.length > 0 &&
    (location.category === "home" ||
      location.category === "work" ||
      location.category === "other") &&
    typeof location.label === "string" &&
    location.label.length > 0 &&
    typeof location.latitude === "number" &&
    Number.isFinite(location.latitude) &&
    location.latitude >= -90 &&
    location.latitude <= 90 &&
    typeof location.longitude === "number" &&
    Number.isFinite(location.longitude) &&
    location.longitude >= -180 &&
    location.longitude <= 180 &&
    (location.address === undefined ||
      location.address === null ||
      typeof location.address === "string") &&
    typeof location.savedAt === "string" &&
    Number.isFinite(Date.parse(location.savedAt))
  );
}

/** Coerce benign legacy fields on stored entries so historical places never deadlock writes. */
function normalizeStoredLocation(value: unknown): SavedLocation | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  const id = typeof raw.id === "string" ? raw.id.trim() : "";
  const rawCategory =
    typeof raw.category === "string" ? raw.category.trim().toLowerCase() : "";
  const category: SavedLocationCategory | null =
    rawCategory === "home" || rawCategory === "work" || rawCategory === "other"
      ? rawCategory
      : null;
  const latitude =
    typeof raw.latitude === "number"
      ? raw.latitude
      : typeof raw.latitude === "string" && raw.latitude.trim() !== ""
        ? Number(raw.latitude)
        : NaN;
  const longitude =
    typeof raw.longitude === "number"
      ? raw.longitude
      : typeof raw.longitude === "string" && raw.longitude.trim() !== ""
        ? Number(raw.longitude)
        : NaN;
  if (
    !id ||
    !category ||
    !Number.isFinite(latitude) ||
    latitude < -90 ||
    latitude > 90 ||
    !Number.isFinite(longitude) ||
    longitude < -180 ||
    longitude > 180
  ) {
    return null;
  }
  const label =
    (typeof raw.label === "string" ? raw.label.trim() : "") ||
    (category === "home" ? "Home" : category === "work" ? "Work" : "Other");
  const savedAt =
    typeof raw.savedAt === "string" && Number.isFinite(Date.parse(raw.savedAt))
      ? raw.savedAt
      : new Date().toISOString();
  const address =
    typeof raw.address === "string"
      ? raw.address
      : raw.address === null || raw.address === undefined
        ? null
        : String(raw.address);
  return {
    ...(raw as SavedLocation),
    id,
    category,
    label,
    latitude,
    longitude,
    address,
    savedAt,
  };
}

/** A tolerant reader must never silently remove unreadable records on a write. */
function savedLocationsForWrite(domainData: Record<string, unknown>): SavedLocation[] {
  const stored = asRecord(domainData[SAVED_PLACES_KEY]).locations;
  if (stored === undefined) return [];
  if (!Array.isArray(stored)) {
    throw new Error(
      "Review your existing saved places before saving changes. Your records have been preserved.",
    );
  }
  const normalized: SavedLocation[] = [];
  for (const item of stored) {
    const valid = isValidLocation(item) ? item : normalizeStoredLocation(item);
    if (!valid) {
      throw new Error(
        "Review your existing saved places before saving changes. Your records have been preserved.",
      );
    }
    normalized.push(valid);
  }
  return normalized;
}

function locationsFromDomain(
  domainData: Record<string, unknown> | null | undefined,
): SavedLocation[] {
  const savedPlaces = asRecord(domainData?.[SAVED_PLACES_KEY]);
  const locations = savedPlaces.locations;
  if (!Array.isArray(locations)) return [];
  return locations
    .map((item) => (isValidLocation(item) ? item : normalizeStoredLocation(item)))
    .filter((item): item is SavedLocation => item !== null)
    .map((location) => ({
    ...location,
    savedFrom: location.savedFrom === "check_in" ? "check_in" : undefined,
    addressBase:
      typeof location.addressBase === "string" ? location.addressBase : null,
    addressDetails: sanitizeAddressDetails(location.addressDetails),
    placeName: typeof location.placeName === "string" ? location.placeName : null,
    placeId: typeof location.placeId === "string" ? location.placeId : null,
    placeCategory: normalizeCheckedInPlaceCategory(location.placeCategory),
    checkedInAt:
      typeof location.checkedInAt === "string" &&
      Number.isFinite(Date.parse(location.checkedInAt))
        ? location.checkedInAt
        : null,
  }));
}

function requireUnlockedVault(
  context: SavedLocationVaultContext,
): asserts context is SavedLocationVaultContext & {
  vaultKey: string;
  vaultOwnerToken: string;
} {
  if (!context.userId || !context.vaultKey || !context.vaultOwnerToken) {
    throw new Error("Unlock your vault before managing saved locations.");
  }
}

function cleanText(
  value: string | null | undefined,
  maxLength: number,
): string | null {
  const cleaned = String(value || "")
    .trim()
    .slice(0, maxLength);
  return cleaned || null;
}

function generateId(category: SavedLocationCategory): string {
  if (category === "home" || category === "work") return category;
  const randomId = globalThis.crypto?.randomUUID?.();
  if (randomId) return `other-${randomId}`;
  return `other-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function savedPlacesEnvelope(
  locations: SavedLocation[],
  updatedAt: string,
): SavedPlacesEnvelope {
  return {
    schema_version: SAVED_PLACES_SCHEMA_VERSION,
    locations,
    updated_at: updatedAt,
  };
}

async function mutateSavedLocations(params: {
  context: SavedLocationVaultContext;
  source: string;
  mutate: (locations: SavedLocation[]) => SavedLocation[];
}): Promise<SavedLocation[]> {
  requireUnlockedVault(params.context);
  const { userId, vaultKey, vaultOwnerToken } = params.context;
  const activityOwner = snapshotLiveActivityOwner();
  let previousLocations: SavedLocation[] = [];
  let persistedLocations: SavedLocation[] = [];

  const fetchSharingImpact = async (timeoutMs: number) =>
    typeof PersonalKnowledgeModelService.getMutationSharingImpact === "function"
      ? await Promise.race([
          PersonalKnowledgeModelService.getMutationSharingImpact({
            userId,
            domain: LOCATION_PKM_DOMAIN,
            scopePath: SAVED_PLACES_KEY,
            vaultOwnerToken,
          }).catch(() => undefined),
          new Promise<undefined>((resolve) => {
            setTimeout(() => resolve(undefined), timeoutMs);
          }),
        ])
      : undefined;

  // Bound the optional sharing-impact probe so a slow GET never stalls Save Place
  // for 45+ seconds before the actual vault write even starts. If sharing changed
  // or the initial probe timed out, refresh sharing impact and retry once cleanly.
  let sharingImpact = await fetchSharingImpact(8_000);
  let result: Awaited<ReturnType<typeof PkmWriteCoordinator.saveMergedDomain>> | null = null;
  for (let impactAttempt = 0; impactAttempt < 2; impactAttempt += 1) {
    result = await PkmWriteCoordinator.saveMergedDomain({
      userId,
      domain: LOCATION_PKM_DOMAIN,
      vaultKey,
      vaultOwnerToken,
      confirmation: {
        confirmedByUser: true,
        surface: "web",
        source: params.source,
        ...(sharingImpact
          ? {
              sharingImpact,
              sharingImpactAcknowledged: sharingImpact.activeRecipientCount > 0,
            }
          : {}),
      },
      beforeEffect: params.context.beforeEffect,
      build: (writeContext) => {
        const updatedAt = new Date().toISOString();
        savedLocationsForWrite(writeContext.currentDomainData);
        previousLocations = locationsFromDomain(writeContext.currentDomainData);
        persistedLocations = params.mutate(previousLocations);
        if (persistedLocations === previousLocations) {
          return {
            unchanged: true,
            domainData: writeContext.currentDomainData,
            summary: {},
          };
        }
        return savedPlacesWrite(
          writeContext.currentDomainData,
          writeContext.currentManifest,
          persistedLocations,
          updatedAt,
        );
      },
    });
    if (result.success) break;
    const shouldRetryImpact =
      impactAttempt === 0 &&
      (result.conflict ||
        !sharingImpact ||
        Boolean(result.message && /sharing changed/i.test(result.message)));
    if (!shouldRetryImpact) break;
    const refreshedImpact = await fetchSharingImpact(10_000);
    if (!refreshedImpact) break;
    sharingImpact = refreshedImpact;
  }

  if (!result?.success) throw new Error(result?.message || "Could not save locations to your vault.");
  if (params.source !== "one_location_saved_place_edit_confirm") recordSavedPlaceChanges(previousLocations, persistedLocations, activityOwner);
  return persistedLocations;
}

function savedPlacesWrite(
  current: Record<string, unknown>,
  previousManifest: DomainManifest | null,
  locations: SavedLocation[],
  updatedAt: string,
) {
  const previousLocations = locationsFromDomain(current);
  const receipts = sourceReceipts(
    (asRecord(current[SAVED_PLACES_KEY]).source_receipts as Record<
      string,
      SourceReceipt
    >) ?? {},
    Object.fromEntries(previousLocations.map((place) => [place.id, place])),
    Object.fromEntries(locations.map((place) => [place.id, place])),
    updatedAt,
  );
  const domainData = {
    ...current,
    [SAVED_PLACES_KEY]: {
      ...asRecord(current[SAVED_PLACES_KEY]),
      ...savedPlacesEnvelope(locations, updatedAt),
      source_receipts: receipts,
    },
  };
  const { manifest, structureDecision } = buildPersonalKnowledgeModelStructureArtifacts({
    domain: LOCATION_PKM_DOMAIN,
    domainData,
    previousManifest,
  });
  return {
    domainData,
    manifest: {
      ...manifest,
      structure_decision: structureDecision,
    },
    scopePath: SAVED_PLACES_KEY,
    // Only non-sensitive inventory metadata leaves encrypted PKM.
    summary: {
      saved_places_configured: locations.length > 0,
      saved_places_count: locations.length,
    },
  };
}

/** Same encrypted saved-place writer, with authority limited to the requested setup run. */
export async function saveRequestedLocationWorkflowPlace(params: {
  context: SavedLocationVaultContext;
  draft: OneLocationPreVaultDraft;
  authorization: PkmRequestedWorkflowAuthorization;
  finalize: LocationPkmFinalizeAuthorizationV1;
  beforeEffect: () => Promise<void>;
}) {
  requireUnlockedVault(params.context);
  const runId = params.authorization.workflowAuthority.run_id;
  if (
    params.finalize.runId !== runId ||
    params.draft.category !== "other" ||
    params.draft.label !== "Current location"
  ) {
    throw new Error(
      "The private Location draft does not match this setup task.",
    );
  }
  const entry: SavedLocation = {
    id: `location_setup_${runId}`,
    category: "other",
    label: "Current location",
    latitude: params.draft.latitude,
    longitude: params.draft.longitude,
    address: null,
    savedAt: params.draft.capturedAt,
  };
  if (!isValidLocation(entry))
    throw new Error("The Location draft is invalid.");
  return PkmWriteCoordinator.saveMergedDomain({
    userId: params.context.userId,
    domain: LOCATION_PKM_DOMAIN,
    vaultKey: params.context.vaultKey,
    vaultOwnerToken: params.context.vaultOwnerToken,
    confirmation: params.authorization,
    locationFinalizeAuthorization: params.finalize,
    beforeEffect: params.beforeEffect,
    idempotencyScope: `one.location.pre_vault_finalize.v1:${runId}:${params.finalize.draftDigest}`,
    build: (context) => {
      // This setup appends one private place. It does not normalize, migrate or
      // silently filter records the owner already saved.
      const existing = savedLocationsForWrite(context.currentDomainData);
      // A stable run identity never overwrites Home, Work or an unrelated place.
      const locations = existing.some((location) => location.id === entry.id)
        ? existing
        : [...existing, entry];
      return {
        ...savedPlacesWrite(
          context.currentDomainData,
          context.currentManifest,
          locations,
          entry.savedAt,
        ),
        operation: context.currentManifest ? "merge" : "create",
      };
    },
  });
}

/** Default display label for a category. */
export function defaultLabelForCategory(
  category: SavedLocationCategory,
): string {
  if (category === "home") return "Home";
  if (category === "work") return "Work";
  return "Other";
}

function duplicateLocationLabel(location: SavedLocation): string {
  if (location.category !== "other") {
    return defaultLabelForCategory(location.category);
  }
  const label = cleanText(location.label, MAX_LABEL_LENGTH);
  return label && label.toLowerCase() !== "other"
    ? `${label} (Other)`
    : "Other";
}

export function duplicateSavedLocationMessage(location: SavedLocation): string {
  return `This place is already saved as ${duplicateLocationLabel(location)}. Choose a different place or remove it first.`;
}

/** Find the preferred saved point representing the same physical place. */
export function findDuplicateSavedLocation(
  existing: SavedLocation[],
  candidate: Pick<SavedLocation, "latitude" | "longitude">,
): SavedLocation | null {
  return (
    existing
      .filter(
        (location) =>
          haversineMeters(
            { lat: location.latitude, lng: location.longitude },
            { lat: candidate.latitude, lng: candidate.longitude },
          ) <= SAVED_LOCATION_DUPLICATE_RADIUS_METERS,
      )
      .sort((left, right) => {
        const categoryOrder =
          SAVED_LOCATION_CATEGORY_PRIORITY[left.category] -
          SAVED_LOCATION_CATEGORY_PRIORITY[right.category];
        if (categoryOrder !== 0) return categoryOrder;
        const labelOrder = left.label.localeCompare(right.label);
        return labelOrder !== 0 ? labelOrder : left.id.localeCompare(right.id);
      })[0] ?? null
  );
}

/**
 * Synchronously peek already-decrypted saved places from the in-memory PKM
 * domain cache for this unlocked session. Never touches device storage or
 * network; returns `null` when cold so callers can distinguish unloaded from
 * an empty saved-places list.
 */
export function peekSavedLocations(
  userId: string | null | undefined,
): SavedLocation[] | null {
  if (!userId || typeof PkmDomainResourceService.peek !== "function") {
    return null;
  }
  const snapshot = PkmDomainResourceService.peek({
    userId,
    domain: LOCATION_PKM_DOMAIN,
  });
  // `PkmDomainResourceService.peek()` returns `CacheSnapshot<PkmDomainResourceSnapshot>`.
  // Unwrap `snapshot.data.data` (the Location domain record), not `snapshot.data`.
  const domainData = snapshot?.data?.data;
  if (!domainData || typeof domainData !== "object" || Array.isArray(domainData)) {
    return null;
  }
  return locationsFromDomain(domainData);
}

/** Read saved places from the encrypted Location PKM domain. */
export async function loadSavedLocations(
  context: SavedLocationVaultContext,
): Promise<SavedLocation[]> {
  requireUnlockedVault(context);
  const resourceParams = {
    userId: context.userId,
    domain: LOCATION_PKM_DOMAIN,
    vaultKey: context.vaultKey,
    vaultOwnerToken: context.vaultOwnerToken,
  };
  const snapshot = await PkmDomainResourceService.getStaleFirst({
    ...resourceParams,
    backgroundRefresh: false,
  });
  if (!snapshot || snapshot.audit.source === "network") {
    return locationsFromDomain(snapshot?.data);
  }

  // Prefer fresh cross-device truth, but retain the encrypted device snapshot
  // when the user is offline.
  const refreshed = await PkmDomainResourceService.refresh(
    resourceParams,
  ).catch(() => null);
  return locationsFromDomain(refreshed?.data ?? snapshot.data);
}

/**
 * Add or replace a saved place in encrypted PKM. Home and Work are singletons,
 * and one physical place can exist under only one category.
 */
export async function addSavedLocation(params: {
  context: SavedLocationVaultContext;
  input: {
    category: SavedLocationCategory;
    label?: string | null;
    latitude: number;
    longitude: number;
    address?: string | null;
    /** The street address alone, so a later edit rebuilds rather than re-composes. */
    addressBase?: string | null;
    addressDetails?: SavedLocationAddressDetails | null;
    savedFrom?: "check_in";
    placeName?: string | null;
    placeId?: string | null;
    placeCategory?: CheckedInPlaceCategory | null;
    checkedInAt?: string | null;
  };
}): Promise<SavedLocation[]> {
  const { input } = params;
  if (
    !Number.isFinite(input.latitude) ||
    input.latitude < -90 ||
    input.latitude > 90 ||
    !Number.isFinite(input.longitude) ||
    input.longitude < -180 ||
    input.longitude > 180
  ) {
    throw new Error("The captured location is invalid. Try again.");
  }

  const label =
    cleanText(input.label, MAX_LABEL_LENGTH) ||
    defaultLabelForCategory(input.category);
  const entry: SavedLocation = {
    id: generateId(input.category),
    category: input.category,
    label,
    latitude: input.latitude,
    longitude: input.longitude,
    address: cleanText(input.address, MAX_ADDRESS_LENGTH),
    addressBase: cleanText(input.addressBase, MAX_ADDRESS_LENGTH),
    addressDetails: input.addressDetails
      ? sanitizeAddressDetails(input.addressDetails)
      : null,
    savedAt: new Date().toISOString(),
    placeName: cleanText(input.placeName, 200),
    placeId: cleanText(input.placeId, 300),
    placeCategory: normalizeCheckedInPlaceCategory(input.placeCategory),
    checkedInAt:
      input.checkedInAt && Number.isFinite(Date.parse(input.checkedInAt))
        ? input.checkedInAt
        : null,
    ...(input.savedFrom === "check_in" ? { savedFrom: "check_in" as const } : {}),
  };

  let duplicateLocation: SavedLocation | null = null;

  const locations = await mutateSavedLocations({
    context: params.context,
    source: "one_location_saved_place_confirm",
    mutate: (existing) => {
      const duplicate = findDuplicateSavedLocation(existing, entry);
      duplicateLocation = duplicate;
      if (duplicate) {
        return existing;
      }
      if (input.category === "home" || input.category === "work") {
        return [
          entry,
          ...existing.filter(
            (location) => location.category !== input.category,
          ),
        ];
      }
      return [...existing, entry];
    },
  });
  if (duplicateLocation) {
    throw new DuplicateSavedLocationError(duplicateLocation);
  }
  return locations;
}

/**
 * Update an existing saved place in place — its category, label, address, and
 * (optionally) its pinned coordinate. Home and Work stay singletons, and the
 * duplicate check excludes the entry being edited so re-saving the same place
 * does not falsely trip the "already saved" guard. Used by the Settings edit
 * flow so a place can be added OR updated with the same pin + details screens.
 */
export async function updateSavedLocation(params: {
  context: SavedLocationVaultContext;
  id: string;
  input: {
    category: SavedLocationCategory;
    label?: string | null;
    latitude: number;
    longitude: number;
    address?: string | null;
    /** The street address alone, so a later edit rebuilds rather than re-composes. */
    addressBase?: string | null;
    addressDetails?: SavedLocationAddressDetails | null;
  };
}): Promise<SavedLocation[]> {
  const { id, input } = params;
  if (!id) {
    throw new Error("This saved place could not be identified.");
  }
  if (
    !Number.isFinite(input.latitude) ||
    input.latitude < -90 ||
    input.latitude > 90 ||
    !Number.isFinite(input.longitude) ||
    input.longitude < -180 ||
    input.longitude > 180
  ) {
    throw new Error("The captured location is invalid. Try again.");
  }

  const label =
    cleanText(input.label, MAX_LABEL_LENGTH) ||
    defaultLabelForCategory(input.category);
  // Home/Work use fixed ids; keep the existing id for "other" so identity and
  // ordering are preserved across an edit.
  const nextId =
    input.category === "home" || input.category === "work"
      ? input.category
      : id;
  const entry: SavedLocation = {
    id: nextId,
    category: input.category,
    label,
    latitude: input.latitude,
    longitude: input.longitude,
    address: cleanText(input.address, MAX_ADDRESS_LENGTH),
    addressBase: cleanText(input.addressBase, MAX_ADDRESS_LENGTH),
    addressDetails: input.addressDetails
      ? sanitizeAddressDetails(input.addressDetails)
      : null,
    savedAt: new Date().toISOString(),
  };

  let duplicateLocation: SavedLocation | null = null;

  const locations = await mutateSavedLocations({
    context: params.context,
    source: "one_location_saved_place_edit_confirm",
    mutate: (existing) => {
      const previous = existing.find((location) => location.id === id);
      const updatedEntry = {
        ...entry,
        placeName: previous?.placeName ? cleanText(input.label, 200) : null,
        placeId: previous?.placeId ?? null,
        placeCategory: normalizeCheckedInPlaceCategory(previous?.placeCategory),
        checkedInAt: previous?.checkedInAt ?? null,
        ...(previous?.savedFrom ? { savedFrom: previous.savedFrom } : {}),
      };
      // Drop the entry being edited (by its old id and its new id) so the
      // duplicate check below never matches the place against itself.
      const withoutSelf = existing.filter(
        (location) => location.id !== id && location.id !== nextId,
      );
      const duplicate = findDuplicateSavedLocation(withoutSelf, updatedEntry);
      duplicateLocation = duplicate;
      if (duplicate) {
        return existing;
      }
      if (input.category === "home" || input.category === "work") {
        return [
          updatedEntry,
          ...withoutSelf.filter(
            (location) => location.category !== input.category,
          ),
        ];
      }
      return [...withoutSelf, updatedEntry];
    },
  });
  if (duplicateLocation) {
    throw new DuplicateSavedLocationError(duplicateLocation);
  }
  return locations;
}

/** Move the existing checked-in place to Favorites without duplicating its pin. */
export async function favoriteSavedLocation(params: {
  context: SavedLocationVaultContext;
  id: string;
}): Promise<SavedLocation[]> {
  return mutateSavedLocations({
    context: params.context,
    source: "one_location_saved_place_edit_confirm",
    mutate: (existing) => {
      if (!existing.some((location) => location.id === params.id)) {
        throw new Error("This saved place is no longer available.");
      }
      return existing.map((location) =>
        location.id === params.id && location.savedFrom === "check_in"
          ? {
              ...location,
              placeName: location.placeName || splitCheckInPlaceLabel(location.label).name,
              savedFrom: undefined,
            }
          : location,
      );
    },
  });
}

/** Remove a saved place from encrypted PKM. */
export async function removeSavedLocation(params: {
  context: SavedLocationVaultContext;
  id: string;
}): Promise<SavedLocation[]> {
  return mutateSavedLocations({
    context: params.context,
    source: "one_location_saved_place_remove_confirm",
    mutate: (existing) =>
      existing.filter((location) => location.id !== params.id),
  });
}

/** Fill or replace a friendly address without changing the saved point. */
export async function updateSavedLocationAddress(params: {
  context: SavedLocationVaultContext;
  id: string;
  address: string;
}): Promise<SavedLocation[]> {
  const address = cleanText(params.address, MAX_ADDRESS_LENGTH);
  if (!params.id || !address) return loadSavedLocations(params.context);
  return mutateSavedLocations({
    context: params.context,
    source: "one_location_saved_place_address_repair",
    mutate: (existing) =>
      existing.map((location) =>
        location.id === params.id ? { ...location, address } : location,
      ),
  });
}

/** Order for display: Home first, then Work, then Others by most recent. */
export function sortSavedLocationsForDisplay(
  locations: SavedLocation[],
): SavedLocation[] {
  const weight = (category: SavedLocationCategory): number => {
    if (category === "home") return 0;
    if (category === "work") return 1;
    return 2;
  };
  return [...locations].sort((a, b) => {
    const byCategory = weight(a.category) - weight(b.category);
    if (byCategory !== 0) return byCategory;
    return (b.savedAt || "").localeCompare(a.savedAt || "");
  });
}
