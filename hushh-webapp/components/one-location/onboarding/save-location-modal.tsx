"use client";

import { NativeLocationLayer, useNativeLocationEnabled } from "../redesign/native-location-workspace";
import { useBackLayer } from "@/lib/navigation/back-layers";
import { ROUTES } from "@/lib/navigation/routes";
import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type PointerEvent,
  type ReactNode,
} from "react";
import { haversineMeters } from "@/lib/one-location/marker-interpolation";
import {
  ArrowLeft,
  Briefcase,
  Check,
  Home,
  Loader2,
  Map as MapIcon,
  MapPin,
  Pencil,
  Search,
  X,
} from "@/components/icons";

import { Dialog, DialogContent as UnscopedDialogContent, DialogTitle } from "@/components/ui/dialog";
import { Sheet, SheetContent as UnscopedSheetContent, useSheetDragHandle } from "@/components/ui/sheet";
import {
  LocationPickerMap,
  type LocationPickerMapHandle,
  type PickedLocation,
} from "@/components/one-location/onboarding/location-picker-map";
import {
  ADDRESS_LABEL_ROW_CLASSNAME,
  COMPACT_ONBOARDING_DIALOG_RADIUS_CLASSNAME,
  COMPACT_ONBOARDING_DIALOG_SIZE_CLASSNAME,
  DIALOG_SURFACE_CLASSNAME,
  OPTIONAL_BADGE_CLASSNAME,
  REQUIRED_BADGE_CLASSNAME,
  SAVE_LOCATION_SURFACE_BORDER_CLASSNAME,
  SAVE_LOCATION_SURFACE_SHADOW_CLASSNAME,
  SHEET_BODY_CLASSNAME,
  SHEET_DETAILS_SHELL_CLASSNAME,
  SHEET_FOOTER_CLASSNAME,
  SHEET_HEADER_CLASSNAME,
  SHEET_INDICATOR_SLOT_CLASSNAME,
  SHEET_PLAIN_SHELL_CLASSNAME,
  SHEET_PRESENTATION_QUERY,
  SHEET_SURFACE_CLASSNAME,
  SHEET_TAKEOVER_DETAILS_TOP_CLASSNAME,
  SHEET_TAKEOVER_PLAIN_TOP_CLASSNAME,
  SHEET_TAKEOVER_SURFACE_CLASSNAME,
  STEP_DOT_REACHED_CLASSNAME,
  STEP_DOT_UPCOMING_CLASSNAME,
  TAKEOVER_OVERLAY_Z_CLASSNAME,
  TAKEOVER_SURFACE_Z_CLASSNAME,
} from "@/components/one-location/onboarding/save-location-sheet-layout";
import { SavedLocationDetailFields } from "./saved-location-detail-fields";
import { ONBOARDING_PLACE_TITLE, OnboardingPlaceScreen } from "./onboarding-place-screen";
import { OnboardingLiveMap } from "./onboarding-live-map";
import { isNative } from "@/lib/capacitor/platform";
import { useGoogleMaps } from "@/lib/one-location/use-google-maps";
import { useSessionChromeSuppression } from "@/lib/auth/use-session-chrome-suppression";
import { cn } from "@/lib/utils";
import { SearchClearButton } from "@/components/app-ui/search-clear-button";
import {
  defaultSavedLocationCategory,
  type SavedLocation,
  type SavedLocationCategory,
} from "@/lib/one-location/saved-locations";
import {
  EMPTY_SAVED_LOCATION_ADDRESS_DETAILS,
  inferPostalCode,
  inferSavedLocationAddressDetails,
  normalizeSavedLocationAddressDetails,
  stripPlusCodeSegment,
  type SavedLocationAddressDetails,
} from "@/lib/one-location/saved-location-address";
import { withLocationTypography } from "../redesign/location-typography";

const DialogContent = withLocationTypography(UnscopedDialogContent);
const SheetContent = withLocationTypography(UnscopedSheetContent);

/**
 * Grows the tappable region to 44x44 while the visible control keeps its size,
 * because the `::after` box is painted rather than laid out.
 *
 * Deliberately does NOT include `relative`. Adding it to an element that is
 * already `absolute` puts two positioning utilities in one class string, and
 * tailwind-merge keeps the last — which drops the element out of absolute
 * positioning entirely. That collapsed the sheet's corner buttons from 36px
 * to 18px. Elements that are not already positioned add `relative` themselves.
 */
const touchTargetClassName =
  "after:absolute after:left-1/2 after:top-1/2 after:h-11 after:w-11 after:-translate-x-1/2 after:-translate-y-1/2 after:content-['']";

const iconButtonClassName = `press-scale absolute flex h-10 w-10 min-h-10 min-w-10 items-center justify-center rounded-full bg-transparent text-[color:var(--app-secondary-label)] transition-colors hover:bg-foreground/[0.05] hover:text-[color:var(--app-label)] disabled:opacity-45 ${touchTargetClassName}`;

/**
 * The same control, laid out instead of absolutely positioned. Written as its
 * own string rather than merged from the one above, because dropping
 * `absolute` through tailwind-merge needs a competing utility from the same
 * key and `relative` is the only one -- which is exactly the trap documented
 * on `touchTargetClassName`.
 */
const inlineIconButtonClassName = `press-scale relative flex h-10 w-10 min-h-10 min-w-10 shrink-0 items-center justify-center rounded-full bg-transparent text-[color:var(--app-secondary-label)] transition-colors hover:bg-foreground/[0.05] hover:text-[color:var(--app-label)] disabled:opacity-45 ${touchTargetClassName}`;

const controlLabelClassName =
  "mb-1.5 block text-one-label font-semibold text-muted-foreground";

const controlInputClassName =
  "h-12 w-full rounded-[14px] border border-border/70 bg-[color:var(--app-card-surface-default-solid)] px-4 text-[15px] leading-5 text-foreground outline-none transition-colors placeholder:text-[color:var(--app-tertiary-label)] focus:border-[color:var(--app-accent)] focus:ring-2 focus:ring-inset focus:ring-[color:var(--app-accent)]/25 disabled:opacity-60";

/**
 * Blue is a promise that the tap moves you forward. When it cannot, the button
 * goes neutral instead of dimming the same blue -- a 45%-opacity primary still
 * reads as the live action and earns a dead tap.
 */
function primaryActionClassName(enabled: boolean): string {
  return cn(
    "press-scale ui-text-button-label mx-auto flex h-11 min-h-11 w-fit max-w-full items-center justify-center gap-2 rounded-full px-5 transition-colors disabled:cursor-not-allowed",
    enabled
      ? "bg-[color:var(--app-accent)] text-[color:var(--app-accent-fg)] hover:bg-[color:var(--app-accent-hover)]"
      : "bg-[color:var(--app-neutral-fill-strong)] text-[color:var(--app-tertiary-label)]",
  );
}

const secondaryActionClassName =
  "ui-text-button-label mx-auto block h-11 min-h-11 w-fit max-w-full rounded-none px-5 text-muted-foreground transition-colors hover:text-foreground disabled:opacity-50";

/**
 * Where you are in the pin-then-details pair, and a way to move without
 * hunting for the button. Replaces the "Step 1 of 2" / "Step 2 of 2" labels,
 * which announced the flow as longer than it is.
 *
 * Three visual states, not two -- colour says "reached", width says "here":
 *
 *   completed  7px accent    upcoming  7px grey    active  24px accent
 */
function CarouselDots({
  index,
  count,
  labels,
  onSelect,
  canAdvance,
}: {
  index: number;
  count: number;
  labels: string[];
  onSelect: (next: number) => void;
  canAdvance: boolean;
}) {
  return (
    <div
      className="flex items-center justify-center gap-1"
      role="tablist"
      aria-label="Save this place"
    >
      {Array.from({ length: count }, (_, dot) => {
        const active = dot === index;
        const completed = dot < index;
        const reachable = dot <= index || canAdvance;
        return (
          <button
            key={dot}
            type="button"
            role="tab"
            aria-selected={active}
            aria-label={labels[dot]}
            disabled={!reachable}
            onClick={() => onSelect(dot)}
            data-step-state={
              active ? "active" : completed ? "completed" : "upcoming"
            }
            // A real 44x44 each, laid out rather than faked, because two dots
            // sit side by side and overlapping hit regions would send a tap
            // near the boundary to the wrong slide. The rail itself stays 18px
            // so the pinned header stays a header; the rest of the target is
            // given back vertically by the painted `::after` box.
            className={cn(
              "relative flex h-[18px] w-11 items-center justify-center after:h-11 after:w-11 disabled:cursor-not-allowed",
              touchTargetClassName,
            )}
          >
            {/* Fixed-width pill scaled on X: the active/inactive change rides
                the compositor instead of relayouting the rail. 0.2917 = 7/24,
                the inactive dot width over the active one. */}
            <span
              className={cn(
                "block h-[5px] w-[24px] origin-center rounded-full transition-transform duration-150",
                active ? "scale-x-100" : "scale-x-[0.2917]",
                active || completed
                  ? STEP_DOT_REACHED_CLASSNAME
                  : STEP_DOT_UPCOMING_CLASSNAME,
              )}
            />
          </button>
        );
      })}
    </div>
  );
}

/**
 * The plain iOS grabber, for a sheet with only one slide to be on. Same slot
 * and same height as the dot rail, so a sheet with no steps has the identical
 * header geometry as one that has them.
 */
function SheetGrabber() {
  return (
    <div className={SHEET_INDICATOR_SLOT_CLASSNAME} aria-hidden>
      <span
        className={cn(
          "block h-[5px] w-9 rounded-full",
          STEP_DOT_UPCOMING_CLASSNAME,
        )}
      />
    </div>
  );
}

/**
 * The single indicator every pane renders, in the same place, at the same
 * height -- dots when there are steps, the grabber when there are not.
 *
 * It used to be emitted two different ways: nothing at all on the summary
 * pane, and a 44px rail at the BOTTOM of the map pane, under the buttons. Same
 * two steps, two different headers, so the rail appeared to move and resize as
 * the person advanced.
 */
function SheetIndicator({
  carouselMode,
  index,
  count,
  labels,
  onSelect,
  canAdvance,
}: {
  carouselMode: boolean;
  index: number;
  count: number;
  labels: string[];
  onSelect: (next: number) => void;
  canAdvance: boolean;
}) {
  if (!carouselMode) return <SheetGrabber />;
  return (
    <div className={SHEET_INDICATOR_SLOT_CLASSNAME}>
      <CarouselDots
        index={index}
        count={count}
        labels={labels}
        onSelect={onSelect}
        canAdvance={canAdvance}
      />
    </div>
  );
}

/**
 * Makes the row it wraps the sheet's drag surface, so pulling down on the
 * grabber -- or on the slide indicator standing in for it -- dismisses the
 * sheet the way every other bottom sheet in the app does.
 *
 * Inert outside a bottom sheet: on a desktop-width screen this component sits
 * inside a centred dialog, `useSheetDragHandle` returns null, and the wrapper
 * is a plain div with no handlers and no `touch-none`.
 */
function SheetDragRegion({
  className,
  children,
}: {
  className?: string;
  children: ReactNode;
}) {
  const drag = useSheetDragHandle();
  return (
    <div data-location-type-role="row-description"
      data-testid="save-location-sheet-grabber"
      className={cn(drag && "touch-none select-none", className)}
      onPointerDown={(event) => {
        // A press that lands on a dot is a slide change. Letting it start a
        // drag as well would both move the sheet and switch the pane from one
        // gesture, and the pointer capture the drag takes would land the
        // resulting click somewhere the person never pressed.
        if ((event.target as HTMLElement).closest?.("button")) return;
        drag?.onPointerDown(event);
      }}
      onPointerMove={drag?.onPointerMove}
      onPointerUp={drag?.onPointerUp}
      onPointerCancel={drag?.onPointerCancel}
    >
      {children}
    </div>
  );
}

function sheetPresentationSupported(): boolean {
  return (
    typeof window !== "undefined" && typeof window.matchMedia === "function"
  );
}

function subscribeToSheetPresentation(onChange: () => void): () => void {
  if (!sheetPresentationSupported()) return () => {};
  const query = window.matchMedia(SHEET_PRESENTATION_QUERY);
  query.addEventListener("change", onChange);
  return () => query.removeEventListener("change", onChange);
}

/**
 * Read on the first render rather than in an effect. An effect would paint one
 * frame of the centred dialog before swapping to the sheet, which on a phone
 * is a visible flash on every single open.
 */
function useSheetPresentation(): boolean {
  return useSyncExternalStore(
    subscribeToSheetPresentation,
    () =>
      sheetPresentationSupported() &&
      window.matchMedia(SHEET_PRESENTATION_QUERY).matches,
    () => false,
  );
}

/** Distance a horizontal drag must cover before it counts as a slide. */
const CAROUSEL_SWIPE_THRESHOLD_PX = 56;

/**
 * Only the sheet's CONTENT travels. The sheet itself is centred with a
 * translate, so animating it would fight its own positioning.
 */
const CAROUSEL_KEYFRAMES = `
@keyframes saveLocSlideFromRight {
  from { opacity: 0; transform: translate3d(14px, 0, 0); }
  to { opacity: 1; transform: translate3d(0, 0, 0); }
}
@keyframes saveLocSlideFromLeft {
  from { opacity: 0; transform: translate3d(-14px, 0, 0); }
  to { opacity: 1; transform: translate3d(0, 0, 0); }
}
@media (prefers-reduced-motion: reduce) {
  [data-save-location-pane] { animation: none !important; }
}
`;

export type SavedLocationPlaceSuggestion = {
  placeId: string;
  text: string;
};

export type SaveLocationModalProps = {
  open: boolean;
  /** Reverse-geocoded address for display. */
  address?: string | null;
  /** True while the location capture is still resolving. */
  loadingAddress?: boolean;
  /** True while a save is in flight. */
  saving?: boolean;
  /** Actionable save error shown inline above the Save button. */
  saveError?: string | null;
  /** Clear caller-owned save error when inputs change or modal closes. */
  onClearSaveError?: () => void;
  /** Authenticated Maps search; selected place details replace point + copy. */
  onSearchPlaces?: (input: string) => Promise<SavedLocationPlaceSuggestion[]>;
  onSelectPlace?: (placeId: string) => Promise<void>;
  /**
   * Current captured coordinate used to seed the drag-to-pin map picker. When
   * provided together with `onPickExactLocation`, an "Adjust on map" action lets
   * the owner confirm their entrance instead of trusting the coarse GPS fix.
   */
  mapInitial?: { latitude: number; longitude: number } | null;
  /** Server reverse-geocode so the picker keeps the address synced to the pin. */
  reverseGeocode?: (lat: number, lng: number) => Promise<string | null>;
  /** Recenter the picker on the live device GPS fix. */
  onLocateMe?: () => Promise<{ latitude: number; longitude: number } | null>;
  /** Commit the owner-confirmed coordinate + address chosen on the map. */
  onPickExactLocation?: (picked: PickedLocation) => void;
  /** Open directly on the map instead of making the owner find an extra CTA. */
  startWithMapPicker?: boolean;
  /**
   * Present this as an onboarding STEP rather than as a sheet over a screen.
   *
   * Full height, square corners, and layered above the onboarding takeover, so
   * none of the app's chrome -- back arrow, avatar, the Now / People / Links
   * strip -- is visible above a step the person has not finished. Off
   * everywhere else: saving a place from Settings is a sheet over a screen you
   * are coming back to, and that screen SHOULD stay visible behind it.
   */
  takeover?: boolean;
  /** Follow pin confirmation with the complete entrance/address detail step. */
  collectAddressDetails?: boolean;
  /** Present map, address, details, and category together as onboarding step 3. */
  unifiedOnboarding?: boolean;
  /** Compact two-screen onboarding; the existing form still owns the save. */
  compactOnboarding?: boolean;
  onboardingRouteId?: string;
  onRequestLocation?: () => void;
  captureRevision?: number;
  locationAccessBlocked?: boolean;
  lastLocationCheckedMessage?: string | null;
  onOpenLocationSettings?: () => void;
  requestingLocation?: boolean;
  locationError?: string | null;
  onboardingPlaceSaved?: boolean;
  onContinue?: () => void;
  /** Navigate back without treating the place as skipped. */
  onBack?: () => void;
  /** Pre-select a category when editing an existing saved place. */
  initialCategory?: SavedLocationCategory | null;
  /**
   * Places already saved. Only their categories are read, to pre-select a label
   * that is still free -- Home and Work are singletons, so pre-selecting an
   * occupied one would overwrite that place on save.
   */
  existingLocations?: readonly Pick<SavedLocation, "category">[];
  /** Pre-fill the custom label (for an "Other" place) when editing. */
  initialCustomLabel?: string | null;
  /** Pre-fill the structured address detail fields when editing. */
  initialDetails?: SavedLocationAddressDetails | null;
  /** Copy shown on the primary action button (e.g. "Save" vs "Update"). */
  saveLabel?: string;
  /** Explain that a pre-vault draft is held only for the active setup session. */
  deferredUntilVault?: boolean;

  /** Accuracy reported for the initial device fix, never persisted or displayed raw. */
  initialAccuracyM?: number | null;
  /** Existing durable acceptance of the shared Google Maps renderer disclosure. */
  rendererDisclosureAccepted?: boolean;
  /** Persist renderer acceptance when vault authority exists. */
  onAcceptRendererDisclosure?: () => Promise<void>;
  onSave: (
    category: SavedLocationCategory,
    label: string,
    details?: SavedLocationAddressDetails,
    /**
     * The street address as it stands in the Address field -- detected from
     * the pin, or typed over it. Passed separately from `details` so callers
     * compose the saved line from its parts instead of layering this save on
     * top of whatever the last one produced.
     */
    addressLine?: string | null,
    /** Exact map selection committed by the same Save press. */
    picked?: PickedLocation,
  ) => void | boolean | Promise<void | boolean>;
  onSkip: () => void;
};

type SaveLocationFlowStep = "summary" | "map" | "details";

/**
 * Fold what a detected address can tell us into the form, leaving anything the
 * person typed alone.
 *
 * Only House or flat is filled here, because only House or flat is still a box
 * on screen. The PIN is derived at save time from the address line as it
 * actually stands -- see `derivedPostalCode` -- so nobody is asked to retype a
 * number that is already sitting in the line above it.
 */
function detectedAddressDetails(
  current: SavedLocationAddressDetails,
  address: string | null,
  houseOrFlatEdited: boolean,
): SavedLocationAddressDetails {
  const inferred = inferSavedLocationAddressDetails(address);
  return {
    ...current,
    houseOrFlat: houseOrFlatEdited ? current.houseOrFlat : inferred.houseOrFlat,
  };
}

/**
 * The PIN / postcode, worked out rather than requested.
 *
 * It used to be a box on the form, sitting directly under an address line that
 * already contained the number -- so the sheet showed you "…, Pune, Maharashtra
 * 411045, India" and then asked you for 411045.
 *
 * Read from the line as it stands at save time, so retyping the address
 * carries its postcode with it. `seeded` is the value a place being EDITED was
 * saved with: when a line carries no recognisable code, keep what that place
 * already had instead of quietly dropping it.
 */
function derivedPostalCode(addressLine: string, seeded: string): string {
  return inferPostalCode(addressLine) || seeded;
}

const CATEGORY_OPTIONS: {
  category: SavedLocationCategory;
  label: string;
  Icon: typeof Home;
}[] = [
  { category: "home", label: "Home", Icon: Home },
  { category: "work", label: "Work", Icon: Briefcase },
  { category: "other", label: "Other", Icon: MapPin },
];

function SavedLocationCategoryPicker({
  value,
  disabled,
  onChange,
  compact = false,
}: {
  compact?: boolean;
  value: SavedLocationCategory | null;
  disabled: boolean;
  onChange: (category: SavedLocationCategory) => void;
}) {
  return (
    <div role="group" aria-label="Saved location category">
      <p data-location-type-role="row-description" className={compact ? "sr-only" : controlLabelClassName}>Kind of place</p>
      <div className="grid grid-cols-3 gap-2.5">
        {CATEGORY_OPTIONS.map(({ category, label, Icon }) => {
          const selected = value === category;
          return (
            <button
              key={category}
              type="button"
              aria-pressed={selected}
              onClick={() => onChange(category)}
              disabled={disabled}
              className={cn(
                "press-scale flex items-center justify-center gap-2 rounded-[14px] border px-2 transition-colors disabled:opacity-45",
                compact ? "min-h-11 flex-row py-2" : "min-h-[72px] flex-col py-2.5",
                selected
                  ? "border-[color:var(--app-accent)] bg-[color:var(--app-accent)]/10 text-[color:var(--app-accent)]"
                  : "border-border/70 bg-[color:var(--app-card-surface-default-solid)] text-muted-foreground hover:bg-foreground/[0.03]",
              )}
            >
              <Icon className="h-5 w-5" strokeWidth={1.9} aria-hidden />
              <span data-location-type-role="helper" className="text-one-label font-semibold">
                {label}
              </span>
            </button>
          );
        })}
      </div>
    </div>
  );
}

/**
 * SaveLocationModal — a focused, responsive prompt shown during Location
 * onboarding after access is ready. The owner can correct the captured place
 * before tagging it as Home / Work / Other. Because a coarse GPS fix rarely lands
 * on the exact doorstep, the owner can open a drag-to-pin map picker (like other
 * apps) to place their precise spot. The shared dialog primitive owns focus
 * trapping, focus restoration, Escape handling, and screen-reader semantics.
 */
export function SaveLocationModal({
  open,
  address,
  loadingAddress = false,
  saving = false,
  saveError = null,
  onClearSaveError,
  onSearchPlaces,
  onSelectPlace,
  mapInitial,
  reverseGeocode,
  onLocateMe,
  onPickExactLocation,
  startWithMapPicker = false,
  takeover = false,
  collectAddressDetails = false,
  unifiedOnboarding = false,
  compactOnboarding = false,
  onboardingRouteId,
  onRequestLocation,
  captureRevision = 0,
  locationAccessBlocked = false,
  lastLocationCheckedMessage = null,
  onOpenLocationSettings,
  requestingLocation = false,
  locationError = null,
  onboardingPlaceSaved = false,
  onContinue,
  onBack,
  initialCategory = null,
  existingLocations = [],
  initialCustomLabel = null,
  initialDetails = null,
  saveLabel = "Save location",
  deferredUntilVault = false,
  initialAccuracyM = null,

  rendererDisclosureAccepted = false,
  onAcceptRendererDisclosure,
  onSave,
  onSkip,
}: SaveLocationModalProps) {
  const native = useNativeLocationEnabled();
  // Preload the browser Maps JS SDK as soon as onboarding/save-place opens so
  // it downloads in parallel with GPS capture instead of waiting afterward.
  useGoogleMaps({ enabled: open && !isNative() });
  const [nativeField, setNativeField] = useState<"address" | "house" | "landmark" | "label" | null>(null);
  const [editingAddressDetails, setEditingAddressDetails] = useState(false);
  useEffect(() => {
    if (!open) {
      setNativeField(null);
      setEditingAddressDetails(false);
    }
  }, [open]);
  // Native Maps draws below the WebView, so the picker surface is transparent.
  // Isolate the entire saving task from persistent chrome, including native
  // controls, and release only this modal's suppression when it closes.
  useSessionChromeSuppression(open);
  const [category, setCategory] = useState<SavedLocationCategory | null>(null);
  const [customLabel, setCustomLabel] = useState("");
  const [editingPlace, setEditingPlace] = useState(false);
  const [flowStep, setFlowStep] = useState<SaveLocationFlowStep>("summary");
  const [pickedLocation, setPickedLocation] = useState<PickedLocation | null>(null);
  const pickedLocationRef = useRef<PickedLocation | null>(null);
  const pickedCaptureRevisionRef = useRef(captureRevision);
  const [addressDetails, setAddressDetails] =
    useState<SavedLocationAddressDetails>(EMPTY_SAVED_LOCATION_ADDRESS_DETAILS);
  const [placeQuery, setPlaceQuery] = useState("");
  const [placeSuggestions, setPlaceSuggestions] = useState<
    SavedLocationPlaceSuggestion[]
  >([]);
  const [placeSearching, setPlaceSearching] = useState(false);
  const [placeSearchError, setPlaceSearchError] = useState<string | null>(null);
  const [selectingPlaceId, setSelectingPlaceId] = useState<string | null>(null);
  const [rendererDisclosureReady, setRendererDisclosureReady] = useState(
    rendererDisclosureAccepted,
  );
  /** Which edge the incoming slide travels from, so back reads as back. */
  const [slideFrom, setSlideFrom] = useState<"right" | "left" | null>(null);
  /** Mirrors the picker's own "this pin is ready to commit". */
  const [mapReady, setMapReady] = useState(false);
  const rendererReady = rendererDisclosureReady || rendererDisclosureAccepted;
  const descriptionId = useId();
  const addressLineErrorId = useId();
  const mapTitleRef = useRef<HTMLHeadingElement | null>(null);
  const detailsTitleRef = useRef<HTMLHeadingElement | null>(null);
  const detailsBodyRef = useRef<HTMLDivElement | null>(null);
  // The pin, its settle state and its resolved address all live inside the
  // picker, so a swipe or a dot tap has to ask it whether it may commit.
  const mapPickerRef = useRef<LocationPickerMapHandle | null>(null);
  const swipeOriginRef = useRef<{ x: number; y: number } | null>(null);
  // A field the person has typed in is theirs. The pin may fill a blank field
  // and refill it as it moves, but it must never overwrite an answer someone
  // gave -- a prefill that fights the typing is worse than no prefill.
  const houseOrFlatEditedRef = useRef(false);
  const customLabelEditedRef = useRef(false);
  const onClearSaveErrorRef = useRef(onClearSaveError);
  useEffect(() => {
    onClearSaveErrorRef.current = onClearSaveError;
  }, [onClearSaveError]);
  const clearSaveError = useCallback(() => {
    setUnifiedSaveError(null);
    onClearSaveErrorRef.current?.();
  }, []);
  /**
   * The address line itself, editable and separate from the entrance-detail
   * fields below it -- it IS the detected address, not something inferred from
   * it.
   *
   * `null` means "nobody has typed here", which is what makes the box track
   * the pin. It is a nullable STATE rather than the `useRef(edited)` + `""`
   * state pair it used to be, and that is a bug fix, not a tidy-up: with a
   * ref, clearing the box called `setAddressLineValue("")` when the state was
   * ALREADY `""`, so React bailed out of the re-render, the ref flip was never
   * reflected, and the detected address snapped straight back into the field.
   * Selecting all and pressing delete did visibly nothing.
   */
  const [addressLineValue, setAddressLineValue] = useState<string | null>(null);
  /**
   * An empty required field is not an error until the person has had a turn at
   * it. Flipped by leaving the box -- so the sheet never opens already
   * shouting, and never lets a press land on nothing.
   */
  const [addressTouched, setAddressTouched] = useState(false);
  const [unifiedSaveError, setUnifiedSaveError] = useState<string | null>(null);
  const [unifiedSaveInFlight, setUnifiedSaveInFlight] = useState(false);
  const unifiedSaveInFlightRef = useRef(false);
  const unifiedSessionInitializedRef = useRef(false);
  /**
   * Which presentation this surface opened in, held for as long as it stays
   * open.
   *
   * Swapping between Sheet and Dialog swaps the parent element type, so React
   * unmounts and remounts everything inside -- including `LocationPickerMap`,
   * which re-creates the NATIVE map. Rotating an iPhone 15 Pro Max to
   * landscape crosses 640px (932 points wide), so a live read would tear down
   * and rebuild the map under the hand of someone in the middle of placing a
   * pin. That is the exact lifecycle that produces a blank map (bug log B23 /
   * B24), and a presented sheet changing presentation style on rotation is not
   * how iOS behaves anyway.
   *
   * Written during render on purpose: while closed it is a pure mirror of the
   * live value, so the surface always OPENS in the right presentation; the
   * moment it opens it stops following.
   */
  const livePresentation = useSheetPresentation();
  const openedPresentationRef = useRef(livePresentation);
  if (!open) openedPresentationRef.current = livePresentation;
  const sheetPresentation = openedPresentationRef.current;

  // Reset internal selection each time the modal (re)opens. When editing an
  // existing saved place, seed the category/label/detail fields from the
  // provided initial values so the same add flow doubles as an update flow.
  useEffect(() => {
    if (!open) {
      onClearSaveErrorRef.current?.();
      return;
    }
    if (open) {
      if (unifiedOnboarding && unifiedSessionInitializedRef.current) {
        setUnifiedSaveError(null);
        setMapReady(false);
        return;
      }
      if (unifiedOnboarding) unifiedSessionInitializedRef.current = true;
      // Treat a provided House or flat (edit mode) as already user-authored so
      // the detected-address effect does not clobber it.
      houseOrFlatEditedRef.current = Boolean(
        initialDetails && initialDetails.houseOrFlat,
      );
      setAddressLineValue(null);
      setAddressTouched(false);
      setUnifiedSaveError(null);
      // Onboarding waits for an explicit choice instead of silently pre-naming
      // a captured place as Home before or after a fix arrives. Settings opens
      // on the first free singleton label when adding a new place.
      const nextCategory =
        initialCategory ??
        (unifiedOnboarding ? null : defaultSavedLocationCategory(existingLocations));
      setCategory(nextCategory);
      const seededLabel = initialCustomLabel ?? "";
      const trimmedSeed = seededLabel.trim();
      customLabelEditedRef.current = Boolean(
        trimmedSeed && trimmedSeed !== "Home" && trimmedSeed !== "Work",
      );
      setCustomLabel(seededLabel);
      setEditingPlace(false);
      pickedLocationRef.current = null;
      setPickedLocation(null);
      setAddressDetails(
        initialDetails
          ? { ...EMPTY_SAVED_LOCATION_ADDRESS_DETAILS, ...initialDetails }
          : { ...EMPTY_SAVED_LOCATION_ADDRESS_DETAILS },
      );
      setPlaceQuery("");
      setPlaceSuggestions([]);
      setPlaceSearching(false);
      setPlaceSearchError(null);
      setSelectingPlaceId(null);
      setRendererDisclosureReady(false);
      setSlideFrom(null);
      setMapReady(false);
    }
    // Initial* props are read once per open; excluded to avoid mid-session
    // resets while the modal is open.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, unifiedOnboarding]);

  useEffect(() => {
    if (!open || !editingPlace || !onSearchPlaces) return;
    const input = placeQuery.trim();
    if (input.length < 2) {
      setPlaceSuggestions([]);
      setPlaceSearching(false);
      setPlaceSearchError(null);
      return;
    }

    let cancelled = false;
    const timer = window.setTimeout(() => {
      setPlaceSearching(true);
      setPlaceSearchError(null);
      void onSearchPlaces(input)
        .then((suggestions) => {
          if (cancelled) return;
          setPlaceSuggestions(suggestions);
          if (suggestions.length === 0) {
            setPlaceSearchError("No matching places found.");
          }
        })
        .catch(() => {
          if (cancelled) return;
          setPlaceSuggestions([]);
          setPlaceSearchError("Could not search places. Please try again.");
        })
        .finally(() => {
          if (!cancelled) setPlaceSearching(false);
        });
    }, 250);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [editingPlace, onSearchPlaces, open, placeQuery]);

  // A leading plus code is a coordinate wearing an address's clothes. Dropped
  // once, here, so every place this line is shown or saved says the same thing.
  const resolvedAddress = stripPlusCodeSegment(address);
  const changingPlace = selectingPlaceId !== null;
  const interactionBusy = saving || changingPlace || unifiedSaveInFlight || requestingLocation;
  const canEditPlace = Boolean(onSearchPlaces && onSelectPlace);
  const canPickOnMap = Boolean(
    onPickExactLocation &&
    mapInitial &&
    Number.isFinite(mapInitial.latitude) &&
    Number.isFinite(mapInitial.longitude),
  );
  /**
   * The native map is on screen, which means anything painted over the sheet is
   * painted over the map itself. Only true on device: on web the map is an
   * ordinary element inside the sheet and the scrim belongs there.
   */
  const nativeMapShowing = isNative() && canPickOnMap && ((unifiedOnboarding && !onboardingPlaceSaved) || flowStep === "map");
  useEffect(() => {
    if (!open) return;
    if (startWithMapPicker && canPickOnMap) {
      setFlowStep("map");
      return;
    }
    setFlowStep(collectAddressDetails ? "details" : "summary");
  }, [canPickOnMap, collectAddressDetails, open, startWithMapPicker]);

  useEffect(() => {
    if (!open) return;
    const next = (address && address.trim()) || null;
    // Spread the detected address across the field it can actually answer. It
    // was previously only mined for a postal code, so a person looking at
    // "B-284/3, Rd Number 1, ..." on screen still had to retype B-284/3 into
    // the box directly underneath it.
    setAddressDetails((current) =>
      detectedAddressDetails(current, next, houseOrFlatEditedRef.current),
    );
  }, [address, open]);

  useEffect(() => {
    if (!open) return;
    const title =
      flowStep === "map"
        ? mapTitleRef.current
        : flowStep === "details"
          ? detailsTitleRef.current
          : null;
    title?.focus({ preventScroll: true });
  }, [flowStep, open, rendererReady]);

  const activeDetailsError = saveError || unifiedSaveError;
  useLayoutEffect(() => {
    if (!open || flowStep !== "details" || !activeDetailsError) return;
    const scrollToBottom = () => {
      const body = detailsBodyRef.current;
      if (body) body.scrollTop = body.scrollHeight;
    };
    scrollToBottom();
    const frame = window.requestAnimationFrame(scrollToBottom);
    return () => window.cancelAnimationFrame(frame);
  }, [flowStep, open, activeDetailsError]);

  const normalizedAddressDetails =
    normalizeSavedLocationAddressDetails(addressDetails);
  const detectedAddress = (
    pickedLocation && pickedCaptureRevisionRef.current === captureRevision
      ? stripPlusCodeSegment(pickedLocation.address)
      : resolvedAddress
  ) || "";
  /**
   * The Address line box tracks the detected address until the person types
   * over it -- the same "typed wins" rule as House or flat, just for the line
   * that field is extracted from rather than for one piece of it.
   */
  const effectiveAddressLine = addressLineValue ?? detectedAddress;
  /**
   * The one field a saved place cannot do without, so it is first and it is
   * marked required. An unmarked box that quietly accepted nothing read as
   * optional right up until the save would not go.
   *
   * Requiring it is safe precisely because the box is editable. A pinned point
   * does not always come back with an address: on the native build before the
   * vault exists there is no server reverse-geocode and no browser geocoder
   * either, so the lookup returns nothing however good the pin is. That person
   * is not stuck -- they type the line themselves, in the box already in front
   * of them, and the save unblocks.
   */
  const addressLineMissing =
    collectAddressDetails && effectiveAddressLine.trim().length === 0;
  /**
   * Shown beside the box. Immediately when the lookup settled on nothing --
   * that is precisely the moment the person needs telling, and the box has
   * been sitting empty in front of them since it opened. Only on leaving the
   * box when THEY emptied it, so clearing the line to retype does not flash an
   * error at every keystroke.
   */
  const addressLineError =
    addressLineMissing &&
    !loadingAddress &&
    (addressTouched || addressLineValue === null);
  /**
   * Why the primary button is off, in the person's own terms, or null when it
   * is on. This exists because the button used to just sit there dead and
   * nothing on screen said why -- which is what "saving address not working"
   * looked like from the outside.
   *
   * The gate is the one thing saving an address actually needs: an address.
   * House or flat and Landmark are enrichment and never block a save.
   */
  const saveBlockedReason: string | null =
    interactionBusy ||
    (!unifiedOnboarding && loadingAddress) ||
    editingPlace ||
    (!unifiedOnboarding && flowStep === "map")
      ? null
      : category === null
        ? "Pick Home, Work or Other first."
        : addressLineMissing
          ? // Not the field's own wording. The empty Address box already says
            // "Enter the address." right next to itself, and the same sentence
            // twice on one screen reads as a stutter rather than as two places
            // worth looking.
            "Add the address above."
          : null;
  const canSave =
    category !== null &&
    !interactionBusy &&
    (unifiedOnboarding || !loadingAddress) &&
    !editingPlace &&
    (unifiedOnboarding || flowStep !== "map") &&
    !changingPlace &&
    saveBlockedReason === null;
  const unifiedCanSave =
    unifiedOnboarding && canSave && canPickOnMap && mapReady;

  /**
   * The pin and the address details are two slides of one thing, not two
   * steps of a longer setup. Only true when both slides genuinely exist for
   * this caller; a modal with a single pane keeps its plain layout.
   */
  const carouselMode = collectAddressDetails && canPickOnMap;
  const paneProps = {
    "data-save-location-pane": "",
    // Restores the gap the fragment used to inherit from the sheet, so the
    // wrapper is a pure animation host and changes no spacing.
    className: cn(
      "flex min-h-0 flex-col gap-5",
      slideFrom === "right" &&
        "[animation:saveLocSlideFromRight_260ms_cubic-bezier(0.2,0,0,1)_both]",
      slideFrom === "left" &&
        "[animation:saveLocSlideFromLeft_260ms_cubic-bezier(0.2,0,0,1)_both]",
    ),
  };
  const carouselIndex = flowStep === "details" ? 1 : 0;
  const carouselLabels = ["Pin your entrance", "Address details"];
  /**
   * The details pane owns its own scrolling, so the sheet around it stops
   * being a scroll box and becomes a frame: pinned header, one scroller,
   * pinned footer. Scoped to this pane so the map and summary panes keep the
   * plain scrolling sheet they were built against.
   */
  const detailsPaneActive = flowStep === "details" && collectAddressDetails;

  const goToSlide = (next: number) => {
    if (interactionBusy || next === carouselIndex) return;
    if (next === 1) {
      // Moving forward commits the pin, exactly as the Confirm button does.
      // The picker decides whether that is safe right now.
      mapPickerRef.current?.confirm();
      return;
    }
    setSlideFrom("left");
    setMapReady(false);
    setFlowStep("map");
  };

  /**
   * Horizontal drags on the sheet move between the two slides. Gestures that
   * begin on the map surface belong to the map -- panning to place a pin is a
   * horizontal drag too, and stealing it would make the pin impossible to
   * move. Vertical-dominant drags are left to the scroll container.
   */
  const handleSwipeStart = (event: PointerEvent<HTMLDivElement>) => {
    if (!carouselMode || event.pointerType === "mouse") {
      swipeOriginRef.current = null;
      return;
    }
    const target = event.target as HTMLElement | null;
    if (target?.closest?.("[data-location-picker-surface]")) {
      swipeOriginRef.current = null;
      return;
    }
    swipeOriginRef.current = { x: event.clientX, y: event.clientY };
  };

  const handleSwipeEnd = (event: PointerEvent<HTMLDivElement>) => {
    const origin = swipeOriginRef.current;
    swipeOriginRef.current = null;
    if (!origin) return;
    const deltaX = event.clientX - origin.x;
    const deltaY = event.clientY - origin.y;
    if (Math.abs(deltaX) < CAROUSEL_SWIPE_THRESHOLD_PX) return;
    if (Math.abs(deltaX) <= Math.abs(deltaY)) return;
    goToSlide(deltaX < 0 ? carouselIndex + 1 : carouselIndex - 1);
  };

  const handleSelectPlace = async (placeId: string) => {
    if (!onSelectPlace || changingPlace) return;
    setSelectingPlaceId(placeId);
    setPlaceSearchError(null);
    try {
      await onSelectPlace(placeId);
      setEditingPlace(false);
      setPlaceQuery("");
      setPlaceSuggestions([]);
    } catch {
      setPlaceSearchError("Could not update this place. Please try again.");
    } finally {
      setSelectingPlaceId(null);
    }
  };

  const submitSave = async (picked?: PickedLocation) => {
    if (!category || !canSave || unifiedSaveInFlightRef.current) return;
    const trimmedLabel = customLabel.trim();
    const label =
      category === "other" ? trimmedLabel || "Other" : trimmedLabel;
    const addressLine = effectiveAddressLine.trim();
    setUnifiedSaveError(null);
    if (unifiedOnboarding) {
      unifiedSaveInFlightRef.current = true;
      setUnifiedSaveInFlight(true);
    }
    try {
      const details = collectAddressDetails
        ? {
            ...normalizedAddressDetails,
            postalCode: derivedPostalCode(
              addressLine,
              normalizedAddressDetails.postalCode,
            ),
          }
        : undefined;
      const result = collectAddressDetails
        ? unifiedOnboarding
          ? await onSave(
              category,
              label,
              details,
              addressLine || null,
              picked,
            )
          : await onSave(category, label, details, addressLine || null)
        : await onSave(category, label);
      if (unifiedOnboarding && result === false) {
        setUnifiedSaveError(
          "We couldn't save this place. Your details are still here — try again.",
        );
      }
    } catch {
      if (unifiedOnboarding) {
        setUnifiedSaveError(
          "We couldn't save this place. Your details are still here — try again.",
        );
      }
    } finally {
      if (unifiedOnboarding) {
        unifiedSaveInFlightRef.current = false;
        setUnifiedSaveInFlight(false);
      }
    }
  };

  const startingLatitude = mapInitial?.latitude;
  const startingLongitude = mapInitial?.longitude;
  const updateUnifiedPickedLocation = useCallback(
    (picked: PickedLocation) => {
      const lastPick = pickedCaptureRevisionRef.current === captureRevision ? pickedLocationRef.current : null;
      if (
        lastPick &&
        lastPick.latitude === picked.latitude &&
        lastPick.longitude === picked.longitude &&
        lastPick.address === picked.address
      ) return;
      const latitude = lastPick?.latitude ?? startingLatitude;
      const longitude = lastPick?.longitude ?? startingLongitude;
      const moved = latitude !== undefined && longitude !== undefined &&
        haversineMeters(
          { lat: latitude, lng: longitude },
          { lat: picked.latitude, lng: picked.longitude },
        ) > 1;
      onPickExactLocation?.(picked);
      pickedCaptureRevisionRef.current = captureRevision;
      pickedLocationRef.current = picked;
      setPickedLocation(picked);
      setAddressDetails((current) => detectedAddressDetails(
        moved ? { ...current, postalCode: "" } : current,
        picked.address,
        houseOrFlatEditedRef.current,
      ));
    },
    [startingLatitude, startingLongitude, onPickExactLocation, captureRevision],
  );

  const handleConfirmMapPick = (picked: PickedLocation) => {
    updateUnifiedPickedLocation(picked);
    if (unifiedOnboarding) {
      void submitSave(picked);
      return;
    }
    setSlideFrom("right");
    setMapReady(false);
    setFlowStep(collectAddressDetails ? "details" : "summary");
  };

  const handleAcceptRendererDisclosure = async () => {
    await onAcceptRendererDisclosure?.();
    setRendererDisclosureReady(true);
  };

  const handleSave = () => {
    if (!category || !canSave) return;
    if (unifiedOnboarding && canPickOnMap) {
      if (!mapPickerRef.current?.confirm()) {
        setUnifiedSaveError("Wait for the pin to settle, then try again.");
      }
      return;
    }
    void submitSave();
  };

  const updateAddressDetail = (
    key: keyof SavedLocationAddressDetails,
    value: string,
  ) => {
    if (key === "houseOrFlat") houseOrFlatEditedRef.current = true;
    setAddressDetails((current) => ({ ...current, [key]: value }));
    clearSaveError();
  };

  const handleCategoryChange = (nextCategory: SavedLocationCategory) => {
    clearSaveError();
    if (nextCategory === category) return;
    setCategory(nextCategory);
    const trimmed = customLabel.trim();
    const shouldPrefill =
      trimmed.length === 0 ||
      (!customLabelEditedRef.current &&
        (trimmed === "Home" || trimmed === "Work"));
    if (shouldPrefill) {
      customLabelEditedRef.current = false;
      setCustomLabel(
        nextCategory === "home"
          ? "Home"
          : nextCategory === "work"
            ? "Work"
            : "",
      );
    }
  };

  const handleCustomLabelChange = (value: string) => {
    customLabelEditedRef.current = value.trim().length > 0;
    setCustomLabel(value);
    clearSaveError();
  };

  const handleAddressLineChange = (value: string) => {
    setAddressLineValue(value);
    clearSaveError();
  };

  const handleSkip = () => {
    if (interactionBusy || unifiedSaveInFlightRef.current) return;
    // Back can revisit an in-progress draft. Explicitly skipping ends it.
    unifiedSessionInitializedRef.current = false;
    clearSaveError();
    onSkip();
  };

  const handleSurfaceOpenChange = (nextOpen: boolean) => {
    if (!nextOpen && !interactionBusy) {
      if (unifiedOnboarding && onBack) {
        clearSaveError();
        onBack();
        return;
      }
      handleSkip();
    }
  };

  const nativeStage = open && native && flowStep !== "map" && (!startWithMapPicker || flowStep === "details");
  const closeNativeField = () => { if (nativeField === "address") setAddressTouched(true); setNativeField(null); };
  useBackLayer(ROUTES.ONE_LOCATION, nativeStage ? nativeField ? 5 : 4 : 0, () => {
    if (!interactionBusy) { if (nativeField) closeNativeField(); else handleSurfaceOpenChange(false); }
    return true;
  });
  const fields = {
    address: { label: "Address", placeholder: "Enter the address", maximum: 300, value: effectiveAddressLine, change: handleAddressLineChange },
    house: { label: "House or flat", placeholder: "Optional", maximum: 80, value: addressDetails.houseOrFlat, change: (value: string) => updateAddressDetail("houseOrFlat", value) },
    landmark: { label: "Landmark", placeholder: "Optional", maximum: 100, value: addressDetails.landmark, change: (value: string) => updateAddressDetail("landmark", value) },
    label: { label: "Place name", placeholder: "Name this place", maximum: 40, value: customLabel, change: handleCustomLabelChange },
  };
  const field = nativeField ? fields[nativeField] : null;
  const nativeSections = field ? [] : [
    { key: "place", rows: [{ key: "category", label: "Save as", enabled: !interactionBusy, choices: (["home", "work", "other"] as const).map(value => ({ key: value, label: value === "home" ? "Home" : value === "work" ? "Work" : "Other", selected: category === value, run: () => handleCategoryChange(value) })) },
      { key: "label", label: "Place name", detail: customLabel || (category === "home" ? "Home" : category === "work" ? "Work" : "Other"), enabled: !interactionBusy, run: () => setNativeField("label") },
      { key: "address", label: "Address · Required", detail: effectiveAddressLine || (loadingAddress ? "Finding address…" : "Enter the address"), enabled: !interactionBusy, run: () => setNativeField("address") },
      ...(collectAddressDetails ? [{ key: "house", label: "House or flat", detail: addressDetails.houseOrFlat || "Optional", enabled: !interactionBusy, run: () => setNativeField("house") }, { key: "landmark", label: "Landmark", detail: addressDetails.landmark || "Optional", enabled: !interactionBusy, run: () => setNativeField("landmark") }] : []),
      ...(canPickOnMap ? [{ key: "pin", label: "Edit pin on map", enabled: !interactionBusy, web: true, run: () => goToSlide(0) }] : []),
    ] },
    { key: "save", rows: [
      ...(saveError ? [{ key: "save-error", label: saveError }] : []),
      ...(saveBlockedReason ? [{ key: "save-blocked", label: saveBlockedReason }] : []),
      { key: "save", label: saveLabel, prominent: true, enabled: canSave, pending: interactionBusy, run: handleSave },
      { key: "cancel", label: "Cancel", enabled: !interactionBusy, run: () => handleSurfaceOpenChange(false) },
    ] },
  ];
  const renderNative = (children: ReactNode) => <NativeLocationLayer overlay nested when={nativeStage} title={field?.label ?? "Address details"} navigationDepth={field ? 6 : 5} viewKey={`saved-location:${nativeField ?? "details"}`} sections={nativeSections}
    textEditor={field ? { key: `place-${nativeField}`, ...field, busy: interactionBusy, submitLabel: "Done", cancelLabel: "Back", submit: closeNativeField, cancel: closeNativeField } : undefined}>{children}</NativeLocationLayer>;
  // Settings uses the shared sheet/dialog layer and backdrop. Onboarding's
  // portalled surface must additionally clear the full-screen takeover.
  const surfaceOverlayClassName = cn(
    (takeover || unifiedOnboarding) && TAKEOVER_OVERLAY_Z_CLASSNAME,
    // Clearing the overlay is required as well as the sheet background for
    // the map below the WebView to remain visible.
    nativeMapShowing &&
      "bg-transparent [backdrop-filter:none] [-webkit-backdrop-filter:none]",
  );

  // A real edge and a real lift, so the surface reads as a layer above the
  // screen rather than a rectangle pasted onto it.
  const surfaceEdgeClassName = cn(
    SAVE_LOCATION_SURFACE_BORDER_CLASSNAME,
    "bg-[color:var(--app-card-surface-default-solid)]",
  );
  const surfacePaddingClassName = unifiedOnboarding
    ? "!gap-0 !overflow-hidden !p-0"
    : detailsPaneActive
      ? SHEET_DETAILS_SHELL_CLASSNAME
      : cn(
          SHEET_PLAIN_SHELL_CLASSNAME,
          flowStep === "map" && canPickOnMap && "overflow-y-hidden",
        );

  /**
   * One string or the other, never one layered over the other. See
   * `SHEET_TAKEOVER_SURFACE_CLASSNAME` for why a merge cannot be trusted to
   * erase the 92% cap.
   */
  const surfaceGeometryClassName = compactOnboarding
    ? "!h-[calc(100dvh-var(--kb-height,0px))] !max-h-[calc(100dvh-var(--kb-height,0px))] w-full !rounded-none border-0"
    : unifiedOnboarding
    ? "w-full max-h-[calc((100dvh-var(--kb-height,0px))*0.96)] rounded-t-[28px] border-x-0 border-b-0"
    : takeover
      ? SHEET_TAKEOVER_SURFACE_CLASSNAME
      : SHEET_SURFACE_CLASSNAME;
  /**
   * The status bar and notch, applied AFTER the pane's own padding: a `p-5`
   * merged in later would take the `pt-` with it.
   */
  const surfaceTakeoverTopClassName =
    takeover && !unifiedOnboarding
      ? detailsPaneActive
        ? SHEET_TAKEOVER_DETAILS_TOP_CLASSNAME
        : SHEET_TAKEOVER_PLAIN_TOP_CLASSNAME
      : undefined;
  const surfaceZClassName =
    takeover || unifiedOnboarding ? TAKEOVER_SURFACE_Z_CLASSNAME : undefined;

  const unifiedDetailFields = (
    <SavedLocationDetailFields
      effectiveAddressLine={effectiveAddressLine}
      addressLineError={addressLineError}
      addressLineErrorId={addressLineErrorId}
      setAddressLineValue={handleAddressLineChange}
      setAddressTouched={setAddressTouched}
      interactionBusy={interactionBusy}
      deferredUntilVault={deferredUntilVault}
      addressDetails={addressDetails}
      updateAddressDetail={updateAddressDetail}
      category={category}
      customLabel={customLabel}
      setCustomLabel={handleCustomLabelChange}
      controlLabelClassName={controlLabelClassName}
      controlInputClassName={controlInputClassName}
      categoryPicker={!compactOnboarding ? <SavedLocationCategoryPicker value={category} disabled={interactionBusy} onChange={handleCategoryChange} /> : null}
    />
  );

  const surfaceChildren = (
    <>
      <style>{CAROUSEL_KEYFRAMES}</style>
      {unifiedOnboarding && compactOnboarding ? (
        <>
          <DialogTitle className="sr-only">{ONBOARDING_PLACE_TITLE}</DialogTitle>
          <OnboardingPlaceScreen
            routeId={onboardingRouteId}
            nativeMapShowing={nativeMapShowing}
            onEditingChange={setEditingAddressDetails}
            map={onboardingPlaceSaved ? (
              <OnboardingLiveMap point={mapInitial ? { lat: mapInitial.latitude, lng: mapInitial.longitude } : null} emptyLabel="Place saved." className="absolute inset-0" />
            ) : canPickOnMap ? (
              <LocationPickerMap
                ref={mapPickerRef}
                embedded
                compact
                captureRevision={captureRevision}
                hasLocationError={Boolean(locationError)}
                interactionPaused={editingAddressDetails}
                onRecapture={onRequestLocation}
                initialLatitude={mapInitial!.latitude}
                initialLongitude={mapInitial!.longitude}
                initialAddress={detectedAddress || null}
                initialAccuracyM={initialAccuracyM}
                reverseGeocode={reverseGeocode}
                onLocateMe={onLocateMe}
                onConfirm={handleConfirmMapPick}
                onSelectionChange={updateUnifiedPickedLocation}
                onReadyChange={setMapReady}
                onCancel={onBack ?? handleSkip}
                rendererDisclosureAccepted={rendererReady}
                onAcceptRendererDisclosure={handleAcceptRendererDisclosure}
              />
            ) : null}
            address={effectiveAddressLine}
            loadingAddress={loadingAddress}
            categoryPicker={<SavedLocationCategoryPicker compact value={category} disabled={interactionBusy || onboardingPlaceSaved} onChange={handleCategoryChange} />}
            details={unifiedDetailFields}
            hasPoint={canPickOnMap}
            canSave={unifiedCanSave}
            busy={interactionBusy}
            capturing={requestingLocation}
            saved={onboardingPlaceSaved}
            error={locationError || saveError || unifiedSaveError}
            saveFailed={Boolean(saveError || unifiedSaveError)}
            saveBlockedReason={saveBlockedReason}
            locationAccessBlocked={Boolean(locationAccessBlocked && (!canPickOnMap || locationError))}
            lastLocationCheckedMessage={lastLocationCheckedMessage}
            onOpenLocationSettings={onOpenLocationSettings}
            onBack={onBack ?? handleSkip}
            onRequestLocation={onRequestLocation}
            onSave={onboardingPlaceSaved ? (onContinue ?? handleSkip) : handleSave}
            onLater={handleSkip}
          />
        </>
      ) : unifiedOnboarding ? (
        <div
          className="flex h-full min-h-0 w-full flex-col overflow-hidden bg-[color:var(--app-grouped-background)]"
          data-testid="one-location-onboarding-save-place-surface"
        >
          <header className="grid min-h-[72px] shrink-0 grid-cols-[minmax(64px,1fr)_minmax(120px,220px)_minmax(64px,1fr)] items-center gap-2 border-b border-border/60 bg-[color:var(--app-primary-surface)] px-4 pb-2 pt-[max(var(--app-safe-area-top-effective,0px),8px)] sm:px-6">
            <button
              type="button"
              onClick={onBack ?? handleSkip}
              disabled={interactionBusy}
              aria-label="Back to what One Location does"
              className="press-scale flex h-11 w-11 items-center justify-center rounded-full bg-[color:var(--app-neutral-fill-strong)] text-[color:var(--app-label)] disabled:opacity-50"
            >
              <ArrowLeft className="h-5 w-5" strokeWidth={2.3} aria-hidden />
            </button>
            <span data-location-type-role="row-description" className="ui-text-navigation-title text-center">Save a place</span>
            <span className="h-11 w-11 justify-self-end" aria-hidden />
          </header>

          <div
            className="min-h-0 flex-1 overflow-x-hidden overflow-y-auto px-4 pt-5 pb-8 [scrollbar-width:none] [-ms-overflow-style:none] [&::-webkit-scrollbar]:hidden sm:px-6 lg:px-10"
            data-testid="one-location-onboarding-save-place-scroll"
          >
            <div className="mx-auto w-full max-w-[1120px]">
              <DialogTitle className="sr-only">{ONBOARDING_PLACE_TITLE}</DialogTitle>
              <div className="max-w-[660px]">
                <h1 data-location-type-role="flow-title"
                  ref={mapTitleRef}
                  tabIndex={-1}
                  className="ui-text-agent-title text-[color:var(--app-label)] outline-none"
                >
                  {ONBOARDING_PLACE_TITLE}
                </h1>
                <p data-location-type-role="row-description"
                  id={descriptionId}
                  className="mt-2 text-[15px] leading-5 text-muted-foreground"
                >
                  Pin the entrance, then check the address. It stays private to
                  you.
                </p>
              </div>

              <div className="mt-5 grid min-w-0 gap-5 lg:grid-cols-[minmax(0,1.08fr)_minmax(360px,0.92fr)] lg:items-start lg:gap-8">
                <section
                  className="min-w-0"
                  aria-labelledby="save-place-map-title"
                >
                  <p data-location-type-role="row-title"
                    id="save-place-map-title"
                    className="mb-2 text-[15px] font-semibold text-[color:var(--app-label)]"
                  >
                    Pin your entrance
                  </p>
                  {canPickOnMap ? (
                    <LocationPickerMap
                      ref={mapPickerRef}
                      embedded
                      initialLatitude={mapInitial!.latitude}
                      initialLongitude={mapInitial!.longitude}
                      initialAddress={detectedAddress || null}
                      initialAccuracyM={initialAccuracyM}
                      reverseGeocode={reverseGeocode}
                      onLocateMe={onLocateMe}
                      onConfirm={handleConfirmMapPick}
                      onSelectionChange={updateUnifiedPickedLocation}
                      onReadyChange={setMapReady}
                      onCancel={onBack ?? handleSkip}
                      rendererDisclosureAccepted={rendererReady}
                      onAcceptRendererDisclosure={
                        handleAcceptRendererDisclosure
                      }
                    />
                  ) : (
                    <div data-location-type-role="row-description" className="flex min-h-40 items-center justify-center rounded-2xl border border-border/70 bg-[color:var(--app-card-surface-compact)] px-6 text-center text-sm text-muted-foreground">
                      We couldn&apos;t load the map. Go back and try Location
                      again, or skip this place.
                    </div>
                  )}

                  <div
                    aria-live="polite"
                    className="mt-3 flex items-start gap-2.5 rounded-[16px] bg-[color:var(--app-card-surface-compact)] px-3.5 py-3"
                  >
                    <span className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-[10px] bg-[color:var(--app-accent)]/12 text-[color:var(--app-accent)]">
                      <MapPin
                        className="h-4 w-4"
                        strokeWidth={2.2}
                        aria-hidden
                      />
                    </span>
                    <div className="min-w-0 flex-1">
                      <p data-location-type-role="row-description" className="text-[12px] leading-4 text-muted-foreground">
                        Selected spot
                      </p>
                      <p data-location-type-role="row-title" className="mt-0.5 break-words text-[14px] font-semibold leading-5 text-[color:var(--app-label)]">
                        {loadingAddress && !detectedAddress
                          ? "Finding this address…"
                          : detectedAddress ||
                            "Address not found — enter it beside the map."}
                      </p>
                    </div>
                  </div>
                </section>

                {unifiedDetailFields}
              </div>
            </div>
          </div>

          <footer className="shrink-0 border-t border-border/60 bg-[color:var(--app-primary-surface)] px-4 pb-[calc(env(safe-area-inset-bottom,0px)+12px)] pt-3 sm:px-6">
            <div className="mx-auto w-full max-w-[430px]">
              {saveError || unifiedSaveError ? (
                <p data-location-type-role="row-description"
                  role="alert"
                  data-testid="save-location-error"
                  className="mb-2 rounded-[12px] border border-[color:var(--app-destructive)]/30 bg-[color:var(--app-destructive)]/10 px-3.5 py-2.5 text-left text-one-caption font-medium text-[color:var(--app-destructive)]"
                >
                  {saveError || unifiedSaveError}
                </p>
              ) : !mapReady && canPickOnMap ? (
                <p data-location-type-role="status"
                  role="status"
                  className="mb-2 text-center text-one-caption text-muted-foreground"
                >
                  Getting the pin ready…
                </p>
              ) : saveBlockedReason ? (
                <p data-location-type-role="status"
                  role="status"
                  className="mb-2 text-center text-one-caption text-muted-foreground"
                >
                  {saveBlockedReason}
                </p>
              ) : null}
              <button data-location-type-role="primary-action"
                type="button"
                onClick={handleSave}
                disabled={!unifiedCanSave}
                aria-busy={saving || unifiedSaveInFlight || undefined}
                className={cn(
                  primaryActionClassName(unifiedCanSave || saving || unifiedSaveInFlight),
                  "mx-auto max-w-[244px]",
                )}
              >
                {saving || unifiedSaveInFlight ? (
                  <Loader2 className="h-5 w-5 animate-spin" aria-hidden />
                ) : (
                  <Check className="h-5 w-5" strokeWidth={2.6} aria-hidden />
                )}
                {saving || unifiedSaveInFlight
                  ? "Saving…"
                  : unifiedSaveError
                    ? "Try saving again"
                    : "Save & continue"}
              </button>
              <button data-location-type-role="utility-action"
                type="button"
                onClick={handleSkip}
                disabled={interactionBusy}
                className={cn(
                  secondaryActionClassName,
                  "mt-2 pt-2",
                )}
              >
                Skip saving this place
              </button>
            </div>
          </footer>
        </div>
      ) : flowStep === "map" && canPickOnMap ? (
        <div {...paneProps} className={cn(paneProps.className, "flex-1 overflow-hidden")}>
          {/* Top of the pane, the same slot every other pane uses. This rail
                used to sit at the BOTTOM of this one pane, under the buttons,
                so advancing a step appeared to move the indicator. On a phone
                the row is also the sheet's grabber. */}
          <SheetDragRegion>
            <SheetIndicator
              carouselMode={carouselMode}
              index={0}
              count={2}
              labels={carouselLabels}
              canAdvance={mapReady}
              onSelect={goToSlide}
            />
          </SheetDragRegion>
          <DialogTitle ref={mapTitleRef} tabIndex={-1} className="sr-only">
            {rendererReady ? "Pin your entrance" : "Before Google Maps opens"}
          </DialogTitle>
          <p data-location-type-role="row-description" id={descriptionId} className="sr-only">
            {rendererReady
              ? "Move the pin to the entrance."
              : "Review before opening Maps."}
          </p>
          <div
            role="group"
            aria-label="Place type"
            data-testid="save-location-map-place-type"
            className="flex flex-wrap items-center gap-1.5"
          >
            <span className="mr-1 text-[12px] font-semibold text-muted-foreground">
              Place type
            </span>
            {([
              { key: "home", display: "Home", category: "home" as const, label: "Home" },
              { key: "office", display: "Office", category: "other" as const, label: "Office" },
              { key: "palace", display: "Palace", category: "other" as const, label: "Palace" },
              { key: "other", display: "Other", category: "other" as const, label: "" },
            ] as const).map((preset) => {
              const normalizedLabel = customLabel.trim().toLowerCase();
              const selected =
                preset.key === "home"
                  ? category === "home"
                  : preset.key === "office"
                    ? category === "work" || (category === "other" && normalizedLabel === "office")
                    : preset.key === "palace"
                      ? category === "other" && normalizedLabel === "palace"
                      : category === "other" && normalizedLabel !== "palace" && normalizedLabel !== "office";
              return (
                <button
                  key={preset.key}
                  type="button"
                  aria-pressed={selected}
                  disabled={interactionBusy}
                  onClick={() => {
                    clearSaveError();
                    setCategory(preset.category);
                    customLabelEditedRef.current = preset.key === "palace" || preset.key === "office";
                    setCustomLabel(preset.label);
                  }}
                  className={cn(
                    "min-h-9 rounded-full border px-3 text-[12px] font-semibold transition-colors disabled:opacity-45",
                    selected
                      ? "border-[color:var(--app-accent)] bg-[color:var(--app-accent)]/12 text-[color:var(--app-accent)]"
                      : "border-border/70 bg-[color:var(--app-card-surface-default-solid)] text-muted-foreground hover:text-foreground",
                  )}
                >
                  {preset.display}
                </button>
              );
            })}
          </div>
          <LocationPickerMap
            ref={mapPickerRef}
            initialLatitude={mapInitial!.latitude}
            initialLongitude={mapInitial!.longitude}
            initialAddress={detectedAddress || null}
            initialAccuracyM={initialAccuracyM}
            reverseGeocode={reverseGeocode}
            onLocateMe={onLocateMe}
            onConfirm={handleConfirmMapPick}
            onReadyChange={setMapReady}
            onCancel={() => {
              if (startWithMapPicker) {
                handleSkip();
                return;
              }
              setFlowStep("summary");
            }}
            rendererDisclosureAccepted={rendererReady}
            onAcceptRendererDisclosure={handleAcceptRendererDisclosure}
            confirmLabel={
              collectAddressDetails ? "Confirm pin" : "Confirm location"
            }
            cancelLabel={startWithMapPicker ? "Skip for now" : "Cancel"}
          />
        </div>
      ) : flowStep === "details" && collectAddressDetails ? (
        <div {...paneProps} className={cn(paneProps.className, "flex-1 gap-0")}>
          {/* Pinned. The controls are laid out beside the title rather than
                floated over it, which is what let a 36px button starting at
                16px cover a header padded to 36px. */}
          <header className={SHEET_HEADER_CLASSNAME}>
            {/* On a phone this row IS the sheet's grabber, so a pull down on
                  it dismisses the sheet -- the dots sit exactly where an iOS
                  grabber sits and were already doing that job visually. */}
            <SheetDragRegion>
              <SheetIndicator
                carouselMode={carouselMode}
                index={1}
                count={2}
                labels={carouselLabels}
                canAdvance
                onSelect={goToSlide}
              />
            </SheetDragRegion>
            <div className="mt-1 flex items-center gap-2">
              <button
                type="button"
                onClick={() =>
                  canPickOnMap ? goToSlide(0) : setFlowStep("summary")
                }
                disabled={interactionBusy}
                aria-label={canPickOnMap ? "Back to map" : "Back"}
                className={inlineIconButtonClassName}
              >
                <ArrowLeft className="h-4.5 w-4.5" strokeWidth={2.4} />
              </button>
              <DialogTitle
                ref={detailsTitleRef}
                tabIndex={-1}
                className="min-w-0 flex-1 truncate text-center text-[17px] font-semibold leading-[22px] tracking-normal text-foreground outline-none"
              >
                Address details
              </DialogTitle>
              <button
                type="button"
                onClick={handleSkip}
                disabled={interactionBusy}
                aria-label="Close"
                className={inlineIconButtonClassName}
              >
                <X className="h-5 w-5" strokeWidth={2.4} />
              </button>
            </div>
            {/* The sentence that used to sit under the title. The card below
                  shows the address and each field carries its own Required or
                  Optional badge, so on screen it only repeated them. Kept for
                  screen readers, which do not have the badges in view. */}
            <p data-location-type-role="row-description" id={descriptionId} className="sr-only">
              Check the address. The rest helps someone reach your door.
            </p>
          </header>

          <div ref={detailsBodyRef} className={SHEET_BODY_CLASSNAME}>
            {/* The detected address, shown as the thing the fields below were
                  filled from. */}
            <div className="flex items-start gap-2.5 rounded-[14px] bg-[color:var(--app-card-surface-compact)] px-3.5 py-3">
              <span className="mt-0.5 flex h-[34px] w-[34px] shrink-0 items-center justify-center rounded-[10px] bg-[color:var(--app-accent)]/12 text-[color:var(--app-accent)]">
                <MapPin
                  className="h-[17px] w-[17px]"
                  strokeWidth={1.9}
                  aria-hidden
                />
              </span>
              <div className="min-w-0 flex-1">
                <p data-location-type-role="row-description" className="text-[13px] font-normal leading-[18px] tracking-normal text-muted-foreground">
                  Pinned
                </p>
                <p data-location-type-role="row-title" className="mt-0.5 line-clamp-2 text-[15px] font-semibold leading-5 text-foreground">
                  {loadingAddress
                    ? "Finding address…"
                    : detectedAddress || "No address found"}
                </p>
              </div>
              {canPickOnMap ? (
                <button data-location-type-role="primary-action"
                  type="button"
                  onClick={() => goToSlide(0)}
                  disabled={interactionBusy}
                  // One visible word; the pin is what the icon and the line
                  // above it already say. The accessible name keeps the phrase.
                  aria-label="Edit pin"
                  className={cn(
                    "press-scale shrink-0 rounded-full bg-[color:var(--app-accent)]/12 px-2.5 py-1.5 text-[13px] font-semibold text-[color:var(--app-accent)] disabled:opacity-45",
                    "relative after:absolute after:inset-x-0 after:top-1/2 after:h-11 after:-translate-y-1/2 after:content-['']",
                  )}
                >
                  Edit
                </button>
              ) : null}
            </div>

            {/* The address itself is editable, because a pin that resolves
                  to the wrong line left no way to correct it. It is also the
                  one field a saved place cannot do without, so it is first and
                  it is marked required -- an unmarked box that quietly
                  accepted nothing read as optional right up until the save
                  would not go. */}
            <div>
              {/* The badge is a sibling of the label, not inside it. Inside,
                    it becomes part of the field's accessible name -- the box
                    would announce as "Address Required" and stop matching a
                    query for its own label. The requirement reaches assistive
                    technology through `aria-required` instead, which is what
                    that attribute is for. */}
              <div className={ADDRESS_LABEL_ROW_CLASSNAME}>
                <label data-location-type-role="form-label"
                  htmlFor="saved-location-address-line"
                  className={cn(controlLabelClassName, "mb-0")}
                >
                  Address
                </label>
                {/* The word, not only a red asterisk: an asterisk is a
                      convention people have to already know, and colour on its
                      own carries nothing to anyone who cannot see it. */}
                <span data-location-type-role="row-description" aria-hidden className={REQUIRED_BADGE_CLASSNAME}>
                  Required
                </span>
              </div>
              <input data-location-type-role="input"
                id="saved-location-address-line"
                type="text"
                required
                aria-required="true"
                aria-invalid={addressLineError}
                aria-describedby={
                  addressLineError ? addressLineErrorId : undefined
                }
                value={effectiveAddressLine}
                onChange={(event) => {
                  handleAddressLineChange(event.target.value);
                }}
                onBlur={() => setAddressTouched(true)}
                disabled={interactionBusy}
                maxLength={300}
                autoComplete={deferredUntilVault ? "off" : "street-address"}
                placeholder={
                  loadingAddress ? "Finding address…" : "12 MG Road, Bengaluru"
                }
                className={cn(
                  controlInputClassName,
                  "aria-[invalid=true]:border-[color:var(--app-destructive)]",
                )}
              />
              {addressLineError ? (
                <p data-location-type-role="row-description"
                  id={addressLineErrorId}
                  role="alert"
                  className="mt-1.5 text-[13px] leading-[18px] text-[color:var(--app-destructive)]"
                >
                  Enter the address.
                </p>
              ) : null}
            </div>

            {/* Two boxes, both optional, both things only the person standing
                  at the door knows.

                  This group used to be four: Building colour and PIN /
                  postcode were here too. The PIN sat directly under a line
                  that already contained it -- the sheet showed you "…, Pune,
                  Maharashtra 411045, India" and then asked you for 411045 --
                  so it is worked out at save time instead. Building colour is
                  a question almost nobody answers and nothing downstream needs;
                  it is still saved for places that already carry one, it is
                  just no longer asked for.

                  The badge sits on each field rather than as one caption above
                  the group. A box shaped exactly like the required Address box
                  reads as required no matter what a sentence higher up said --
                  people go by the shape of the box. */}
            <div className="space-y-3.5">
              <div>
                <div className={ADDRESS_LABEL_ROW_CLASSNAME}>
                  <label data-location-type-role="form-label"
                    htmlFor="saved-location-house-or-flat"
                    className={cn(controlLabelClassName, "mb-0")}
                  >
                    House or flat
                  </label>
                  <span data-location-type-role="row-description" aria-hidden className={OPTIONAL_BADGE_CLASSNAME}>
                    Optional
                  </span>
                </div>
                <input data-location-type-role="input"
                  id="saved-location-house-or-flat"
                  type="text"
                  value={addressDetails.houseOrFlat}
                  onChange={(event) =>
                    updateAddressDetail("houseOrFlat", event.target.value)
                  }
                  disabled={interactionBusy}
                  maxLength={80}
                  autoComplete={deferredUntilVault ? "off" : "address-line1"}
                  placeholder="Flat 4B, Tower 2"
                  className={controlInputClassName}
                />
              </div>

              <div>
                <div className={ADDRESS_LABEL_ROW_CLASSNAME}>
                  <label data-location-type-role="form-label"
                    htmlFor="saved-location-landmark"
                    className={cn(controlLabelClassName, "mb-0")}
                  >
                    Landmark
                  </label>
                  <span data-location-type-role="row-description" aria-hidden className={OPTIONAL_BADGE_CLASSNAME}>
                    Optional
                  </span>
                </div>
                <input data-location-type-role="input"
                  id="saved-location-landmark"
                  type="text"
                  value={addressDetails.landmark}
                  onChange={(event) =>
                    updateAddressDetail("landmark", event.target.value)
                  }
                  disabled={interactionBusy}
                  maxLength={100}
                  autoComplete={deferredUntilVault ? "off" : "address-line2"}
                  placeholder="e.g. Opposite City Hospital"
                  className={controlInputClassName}
                />
              </div>
            </div>

            <SavedLocationCategoryPicker
              value={category}
              disabled={interactionBusy}
              onChange={handleCategoryChange}
            />

            <div className="[animation:saveLocFadeIn_.2s_ease-out_both]">
              <label data-location-type-role="form-label"
                htmlFor="saved-location-details-custom-label"
                className={controlLabelClassName}
              >
                Name it
              </label>
              <input data-location-type-role="input"
                id="saved-location-details-custom-label"
                type="text"
                value={customLabel}
                onChange={(event) => handleCustomLabelChange(event.target.value)}
                disabled={interactionBusy}
                maxLength={40}
                placeholder={
                  category === "home"
                    ? "Home"
                    : category === "work"
                      ? "Work"
                      : "Gym, parents' house"
                }
                className={controlInputClassName}
              />
            </div>

          </div>

          <div className={SHEET_FOOTER_CLASSNAME}>
            {saveError ? (
              <div
                role="alert"
                data-testid="save-location-error"
                className="rounded-[12px] border border-[color:var(--app-destructive)]/30 bg-[color:var(--app-destructive)]/10 px-3.5 py-2.5 text-left text-one-caption font-medium text-[color:var(--app-destructive)]"
              >
                {saveError}
              </div>
            ) : null}
            {/* A disabled primary button with no explanation is the whole of
                  "saving is not working" from the outside. When it is off, say
                  which single thing turns it on. */}
            {saveBlockedReason ? (
              <p data-location-type-role="status"
                role="status"
                className="text-center text-one-caption text-muted-foreground"
              >
                {saveBlockedReason}
              </p>
            ) : null}
            <button data-location-type-role="primary-action"
              type="button"
              onClick={handleSave}
              disabled={!canSave}
              aria-busy={saving || unifiedSaveInFlight || undefined}
              className={primaryActionClassName(canSave || saving)}
            >
              {saving || unifiedSaveInFlight ? (
                <Loader2 className="h-5 w-5 animate-spin" aria-hidden />
              ) : (
                <Check className="h-5 w-5" strokeWidth={2.6} aria-hidden />
              )}
              {saveLabel}
            </button>
            <button data-location-type-role="utility-action"
              type="button"
              onClick={handleSkip}
              disabled={interactionBusy}
              className={secondaryActionClassName}
            >
              Skip for now
            </button>
          </div>
        </div>
      ) : (
        <div {...paneProps}>
          <button
            type="button"
            onClick={handleSkip}
            disabled={interactionBusy}
            aria-label="Close"
            className={cn(iconButtonClassName, "right-4 top-4")}
          >
            <X className="h-5 w-5" strokeWidth={2.4} />
          </button>

          {/* This pane rendered no indicator and no grabber at all, so the
                sheet's header geometry changed the moment you advanced. It is
                also the pane a cold start lands on most often: both call sites
                pass `startWithMapPicker`, but `mapInitial` is null until the
                GPS fix resolves, which collapses `carouselMode`. */}
          <SheetDragRegion>
            <SheetIndicator
              carouselMode={carouselMode}
              index={0}
              count={2}
              labels={carouselLabels}
              canAdvance={canPickOnMap}
              onSelect={goToSlide}
            />
          </SheetDragRegion>

          <header className="pr-8">
            <span className="flex h-[34px] w-[34px] items-center justify-center rounded-[10px] bg-[color:var(--app-accent)]/12 text-[color:var(--app-accent)]">
              <MapPin className="h-[17px] w-[17px]" strokeWidth={1.9} />
            </span>
            <DialogTitle className="mt-3 text-[28px] font-bold leading-[1.12] tracking-normal text-foreground">
              Save this place
            </DialogTitle>
            <p data-location-type-role="row-description"
              id={descriptionId}
              className="mt-2 text-[15px] leading-5 text-muted-foreground"
            >
              Tag where you are. It stays private to you.
            </p>
          </header>

          <div className="flex items-center gap-2.5 rounded-[14px] bg-[color:var(--app-card-surface-compact)] px-3.5 py-3">
            <span className="flex h-[34px] w-[34px] shrink-0 items-center justify-center rounded-[10px] bg-[color:var(--app-accent)]/12 text-[color:var(--app-accent)]">
              <MapPin className="h-[17px] w-[17px]" strokeWidth={1.9} />
            </span>
            <div className="min-w-0 flex-1">
              <p data-location-type-role="row-description" className="text-[13px] font-normal leading-[18px] tracking-normal text-muted-foreground">
                Current location
              </p>
              {loadingAddress ? (
                <span data-location-type-role="row-description" className="mt-0.5 flex items-center gap-1.5 text-[15px] leading-5 text-muted-foreground">
                  <Loader2 className="h-3.5 w-3.5 animate-spin" /> Finding your
                  address…
                </span>
              ) : (
                <p data-location-type-role="row-title" className="mt-0.5 truncate text-[15px] font-semibold leading-5 text-foreground">
                  {resolvedAddress || "Address unavailable"}
                </p>
              )}
            </div>
            {canEditPlace && !loadingAddress ? (
              <button data-location-type-role="primary-action"
                type="button"
                onClick={() => {
                  setEditingPlace(true);
                  setPlaceQuery("");
                  setPlaceSuggestions([]);
                  setPlaceSearchError(null);
                }}
                disabled={interactionBusy}
                className={cn(
                  "press-scale inline-flex h-8 shrink-0 items-center gap-1 rounded-full bg-[color:var(--app-accent)]/12 px-2.5 text-[13px] font-semibold text-[color:var(--app-accent)] disabled:opacity-45",
                  "relative after:absolute after:inset-x-0 after:top-1/2 after:h-11 after:-translate-y-1/2 after:content-['']",
                )}
                aria-label="Change captured location"
              >
                <Pencil className="h-3.5 w-3.5" aria-hidden />
                Change
              </button>
            ) : null}
          </div>

          {canPickOnMap && !loadingAddress ? (
            <button
              type="button"
              onClick={() => setFlowStep("map")}
              disabled={interactionBusy}
              data-testid="save-location-adjust-on-map"
              className="press-scale flex w-full items-center gap-3 rounded-[14px] border border-dashed border-[color:var(--app-accent)]/35 bg-[color:var(--app-accent)]/10 px-3.5 py-3 text-left transition-colors hover:bg-[color:var(--app-accent)]/15 disabled:opacity-45"
            >
              <span className="flex h-[34px] w-[34px] shrink-0 items-center justify-center rounded-[10px] bg-[color:var(--app-accent)]/12 text-[color:var(--app-accent)]">
                <MapIcon
                  className="h-[17px] w-[17px]"
                  strokeWidth={1.9}
                  aria-hidden
                />
              </span>
              <span className="min-w-0 flex-1">
                <span data-location-type-role="row-title" className="block text-[15px] font-semibold leading-5 text-[color:var(--app-accent)]">
                  Pin your entrance
                </span>
                <span data-location-type-role="row-description" className="block text-[13px] leading-[18px] text-muted-foreground">
                  GPS lands near, not at, your door.
                </span>
              </span>
            </button>
          ) : null}

          {editingPlace ? (
            <div className="space-y-2.5 [animation:saveLocFadeIn_.2s_ease-out_both]">
              <label data-location-type-role="form-label"
                htmlFor="saved-location-place-search"
                className={controlLabelClassName}
              >
                Search for another place
              </label>
              <div className="relative">
                <Search
                  className="pointer-events-none absolute left-3.5 top-1/2 h-4 w-4 -translate-y-1/2 text-[color:var(--app-tertiary-label)]"
                  aria-hidden
                />
                <input data-location-type-role="input"
                  id="saved-location-place-search"
                  type="search"
                  value={placeQuery}
                  onChange={(event) => setPlaceQuery(event.target.value)}
                  disabled={interactionBusy}
                  autoComplete="off"
                  placeholder="Search address or place"
                  className={cn(controlInputClassName, "pl-10 pr-12")}
                />
                <SearchClearButton
                  visible={
                    placeQuery.length > 0 && !placeSearching && !changingPlace
                  }
                  label="Clear place search"
                  onClear={() => setPlaceQuery("")}
                  className="right-1 text-[color:var(--app-tertiary-label)]"
                />
                {placeSearching || changingPlace ? (
                  <Loader2
                    className="absolute right-3.5 top-1/2 h-4 w-4 -translate-y-1/2 animate-spin text-[color:var(--app-tertiary-label)]"
                    aria-label="Searching places"
                  />
                ) : null}
              </div>

              {placeSuggestions.length > 0 ? (
                <div
                  className="max-h-40 overflow-y-auto rounded-[14px] border border-border/70 bg-[color:var(--app-card-surface-default-solid)] p-1 shadow-none"
                  aria-label="Location suggestions"
                >
                  {placeSuggestions.map((suggestion) => (
                    <button
                      key={suggestion.placeId}
                      type="button"
                      onClick={() => void handleSelectPlace(suggestion.placeId)}
                      disabled={interactionBusy}
                      className="flex min-h-11 w-full items-start gap-2 rounded-[10px] px-3 py-2.5 text-left text-[15px] leading-5 text-foreground hover:bg-foreground/[0.04] disabled:opacity-45"
                    >
                      <MapPin
                        className="mt-0.5 h-4 w-4 shrink-0 text-[color:var(--app-accent)]"
                        aria-hidden
                      />
                      <span data-location-type-role="primary-action">{suggestion.text}</span>
                    </button>
                  ))}
                </div>
              ) : null}

              {placeSearchError ? (
                <p data-location-type-role="row-description"
                  role="alert"
                  className="text-[13px] leading-[18px] text-[color:var(--app-destructive)]"
                >
                  {placeSearchError}
                </p>
              ) : null}

              <button data-location-type-role="primary-action"
                type="button"
                onClick={() => {
                  setEditingPlace(false);
                  setPlaceQuery("");
                  setPlaceSuggestions([]);
                  setPlaceSearchError(null);
                }}
                disabled={interactionBusy}
                className="text-[13px] font-semibold text-muted-foreground disabled:opacity-45"
              >
                Keep current location
              </button>
            </div>
          ) : null}

          <SavedLocationCategoryPicker
            value={category}
            disabled={interactionBusy}
            onChange={handleCategoryChange}
          />

          <div className="[animation:saveLocFadeIn_.2s_ease-out_both]">
            <label data-location-type-role="form-label"
              htmlFor="saved-location-custom-label"
              className={controlLabelClassName}
            >
              Name it
            </label>
            <input data-location-type-role="input"
              id="saved-location-custom-label"
              type="text"
              value={customLabel}
              onChange={(event) => handleCustomLabelChange(event.target.value)}
              disabled={interactionBusy}
              maxLength={40}
              placeholder={
                category === "home"
                  ? "Home"
                  : category === "work"
                    ? "Work"
                    : "Gym, Mom's house"
              }
              className={controlInputClassName}
            />
          </div>

          <div className="mt-1 flex flex-col gap-2.5">
            {saveError ? (
              <div
                role="alert"
                data-testid="save-location-error"
                className="rounded-[12px] border border-[color:var(--app-destructive)]/30 bg-[color:var(--app-destructive)]/10 px-3.5 py-2.5 text-left text-[13px] font-medium leading-[18px] text-[color:var(--app-destructive)]"
              >
                {saveError}
              </div>
            ) : null}
            <button data-location-type-role="primary-action"
              type="button"
              onClick={handleSave}
              disabled={!canSave}
              aria-busy={saving || unifiedSaveInFlight || undefined}
              className={primaryActionClassName(canSave || saving)}
            >
              {saving || unifiedSaveInFlight ? (
                <Loader2 className="h-5 w-5 animate-spin" aria-hidden />
              ) : (
                <Check className="h-5 w-5" strokeWidth={2.6} aria-hidden />
              )}
              {saveLabel}
            </button>
            <button data-location-type-role="utility-action"
              type="button"
              onClick={handleSkip}
              disabled={interactionBusy}
              className={secondaryActionClassName}
            >
              Skip for now
            </button>
          </div>
        </div>
      )}
    </>
  );

  /**
   * On a phone this is the app's own bottom sheet -- the same component, drag
   * handle and drag-to-dismiss the rest of the app uses -- rather than a dialog
   * wearing a sheet's corners. Above 640px it stays the centred dialog it
   * already was.
   *
   * `contentDragDismiss` is off because the details pane is a fixed frame with
   * its own inner scroller: the outer surface never scrolls, so its `scrollTop`
   * is permanently 0, a body drag would engage on every downward swipe and
   * `preventDefault()` the scroll it was meant to be. The header row is the
   * drag surface instead -- see `SheetDragRegion`.
   *
   * It is off for the map pane too, and there the reason is stronger: dragging
   * DOWN on a map is how you move the pin north. A body-origin dismissal would
   * take that gesture and close the sheet instead, on the one screen whose
   * whole job is moving the pin. One drag surface, and it is the rail.
   *
   * No `max-w` and no `mx-auto`: a bottom sheet spans the bottom of the screen.
   * See `SHEET_SURFACE_CLASSNAME`.
   */
  if (sheetPresentation) {
    return (
      renderNative(<Sheet open={open && !nativeStage} modal onOpenChange={handleSurfaceOpenChange}>
        <SheetContent
          data-location-type-scale={compactOnboarding ? "connect" : undefined}
          data-location-type-context={takeover || unifiedOnboarding ? "flow" : "overlay"}
          side="bottom"
          showCloseButton={false}
          showDragHandle={false}
          contentDragDismiss={false}
          data-testid="save-location-modal"
          aria-describedby={compactOnboarding ? undefined : descriptionId}
          onPointerDown={handleSwipeStart}
          onPointerUp={handleSwipeEnd}
          onPointerCancel={() => {
            swipeOriginRef.current = null;
          }}
          overlayClassName={surfaceOverlayClassName}
          onEscapeKeyDown={(event) => {
            if (interactionBusy) event.preventDefault();
          }}
          onPointerDownOutside={(event) => {
            if (interactionBusy || flowStep === "map") event.preventDefault();
          }}
          className={cn(
            surfaceZClassName,
            surfaceGeometryClassName,
            surfaceEdgeClassName,
            surfacePaddingClassName,
            SAVE_LOCATION_SURFACE_SHADOW_CLASSNAME,
            surfaceTakeoverTopClassName,
          )}
        >
          {surfaceChildren}
        </SheetContent>
      </Sheet>)
    );
  }

  return (
    renderNative(<Dialog open={open && !nativeStage} modal onOpenChange={handleSurfaceOpenChange}>
      <DialogContent
        data-location-type-scale={compactOnboarding ? "connect" : undefined}
        data-location-type-context={takeover || unifiedOnboarding ? "flow" : "overlay"}
        showCloseButton={false}
        data-testid="save-location-modal"
        aria-describedby={compactOnboarding ? undefined : descriptionId}
        onPointerDown={handleSwipeStart}
        onPointerUp={handleSwipeEnd}
        onPointerCancel={() => {
          swipeOriginRef.current = null;
        }}
        overlayClassName={surfaceOverlayClassName}
        onEscapeKeyDown={(event) => {
          if (interactionBusy) event.preventDefault();
        }}
        onPointerDownOutside={(event) => {
          if (interactionBusy || flowStep === "map") event.preventDefault();
        }}
        className={cn(
          surfaceZClassName,
          compactOnboarding ? `${COMPACT_ONBOARDING_DIALOG_RADIUS_CLASSNAME} border` : "rounded-[20px] border",
          DIALOG_SURFACE_CLASSNAME,
          unifiedOnboarding &&
            (compactOnboarding
              ? COMPACT_ONBOARDING_DIALOG_SIZE_CLASSNAME
              : "!h-[min(92dvh,860px)] !max-h-[min(92dvh,860px)] sm:!max-w-[min(1120px,calc(100vw-48px))]"),
          surfaceEdgeClassName,
          surfacePaddingClassName,
          SAVE_LOCATION_SURFACE_SHADOW_CLASSNAME,
        )}
      >
        {surfaceChildren}
      </DialogContent>
    </Dialog>)
  );
}
