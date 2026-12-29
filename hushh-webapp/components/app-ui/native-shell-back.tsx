"use client";

import { useInterfaceRevision } from "@/lib/capacitor/native-interface-revision";
import { subscribeNativeShellInset } from "@/lib/capacitor/native-presentation-regions";
import { Capacitor, type PluginListenerHandle } from "@capacitor/core";
import { customNativePresentationEnabled } from "@/lib/capacitor/native-presentation-policy";
import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { ArrowLeftIcon } from "@/components/icons";
import { ShellActionSurface } from "@/components/app-ui/shell-action-surface";
import { cn } from "@/lib/utils";
import { NativeChromeLease, chromeLifecycleEventApplies, chromeInvalidationApplies, getNativeChromeCapabilities, hasOutstandingNativeChrome, supportsNativeChrome, nativeChrome, retireNativeChrome, retireOwnedNativeChrome, measureNativeChromeGeometry } from "@/lib/capacitor/native-chrome";
import { nativeShellOverlayBlocked, useNativeShellOverlayBlocked } from "@/lib/capacitor/native-navigation";
import { nativeDocumentId, subscribeNativeSessionPrivacy } from "@/lib/capacitor/session-privacy";
import { useVoiceSurfaceMetadata, getVoiceSurfaceMetadata } from "@/lib/finance/actions/voice-surface-metadata";
import { isSessionChromeSuppressed, useSessionChromeSuppressed } from "@/lib/auth/use-session-chrome-suppression";
import { isCurrentNativeControlAppearance, NATIVE_CONTROL_CONTRACT_VERSION, useNativeControlAppearance } from "@/lib/capacitor/native-control-appearance";

/** Opt-in stationary shell Back. The existing callback retains all routing and
 * action authority; changing the route or owner expires the native lease. */
export function NativeShellBack(props: Parameters<typeof ShellBackPresentation>[0]) {
  return <ShellBackPresentation key={useInterfaceRevision()} {...props} />;
}

function ShellBackPresentation({ label, onBack, owner, context, eligible }: {
  label: string; onBack: () => void; owner: string | null; context: string; eligible: boolean;
}) {
  const slot = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const callback = useRef(onBack);
  const overlay = useNativeShellOverlayBlocked();
  const suppressed = useSessionChromeSuppressed();
  const surface = useVoiceSurfaceMetadata();
  const theme = useNativeControlAppearance();
  const layerBlocked = surface?.interactionLayer?.blocksUnderlyingActions === true;
  const [supported, setSupported] = useState(false);
  const [inPlaceUpdates, setInPlaceUpdates] = useState(false);
  const [backReplacement, setBackReplacement] = useState(false);
  const [retainedPresentation, setRetainedPresentation] = useState(false);
  const [hidden, setHidden] = useState(() => customNativePresentationEnabled() && (hasOutstandingNativeChrome() ||
    (supportsNativeChrome("back") || Capacitor.isNativePlatform() && Capacitor.getPlatform() === "ios") && eligible && !!owner && !suppressed));
  const [prepared, setPrepared] = useState<NativeChromeLease | null>(null);
  const [measurement, remeasure] = useState(0);
  const lease = useRef<NativeChromeLease | null>(null);
  const replacementCandidate = useRef<NativeChromeLease | null>(null);
  const ownerIdentity = useMemo(() => ({ owner, epoch: crypto.randomUUID() }), [owner]);
  const epoch = ownerIdentity.epoch;
  const allowed = eligible && !!owner && !!theme && !overlay && !layerBlocked && !suppressed;
  const presentationAllowed = retainedPresentation ? eligible && !!owner && !!theme && !suppressed : allowed;
  const current = useRef({ allowed, context, epoch, theme });
  useLayoutEffect(() => {
    if (!retainedPresentation && current.current.allowed !== allowed || current.current.context !== context || current.current.epoch !== epoch || (!inPlaceUpdates && current.current.theme !== theme)) {
      lease.current?.invalidate();
    }
    callback.current = onBack;
    current.current = { allowed, context, epoch, theme };
  }, [allowed, context, epoch, onBack, theme, inPlaceUpdates, retainedPresentation]);

  useLayoutEffect(() => {
    if (!customNativePresentationEnabled() || !Capacitor.isNativePlatform() || Capacitor.getPlatform() !== "ios") return;
    let cancelled = false;
    let subscriptionsFailed = false;
    const handles: PluginListenerHandle[] = [];
    const recoveryDocument = nativeDocumentId(), recoveryEpoch = current.current.epoch;
    const recovering = lease.current;
    const retain = async (promise: Promise<PluginListenerHandle>) => {
      const handle = await promise;
      if (cancelled || subscriptionsFailed) await handle.remove(); else handles.push(handle);
    };
    const invalidate = () => { lease.current?.invalidate(); remeasure((value) => value + 1); };
    const readmit = () => {
      const active = lease.current, snapshot = current.current;
      if (cancelled || subscriptionsFailed || !active?.ownsInstallation || active.context !== snapshot.context || active.projection.ownerEpoch !== snapshot.epoch || !snapshot.theme) return;
      // Refresh permission from the current owner without replacing its host.
      void active.update({ ...snapshot.theme, enabled: snapshot.allowed }, true).catch(() => {
        const latest = current.current;
        if (!cancelled && !subscriptionsFailed && lease.current === active && active.projection.documentId === nativeDocumentId() &&
            active.projection.ownerEpoch === latest.epoch && active.context === latest.context) invalidate();
      });
    };
    const reconcileGeometry = () => {
      const geometry = slot.current && measureNativeChromeGeometry(slot.current, "back");
      if (geometry && current.current.allowed && document.visibilityState !== "hidden" &&
          !nativeShellOverlayBlocked() && !isSessionChromeSuppressed() &&
          !getVoiceSurfaceMetadata()?.interactionLayer?.blocksUnderlyingActions && lease.current?.matchesGeometry(geometry)) return;
      invalidate();
    };
    void (async () => {
      try {
        const capability = await getNativeChromeCapabilities();
        if (nativeDocumentId() !== recoveryDocument) { cancelled = true; return; }
        if (cancelled || !capability || capability.contractVersion !== NATIVE_CONTROL_CONTRACT_VERSION ||
            capability.independentControls !== true || !capability.families.includes("back")) {
          if (!cancelled) setHidden(hasOutstandingNativeChrome());
          return;
        }
        await Promise.all([retain(nativeChrome.addListener("choiceRequested", (event) => {
          const active = lease.current;
          void active?.choose(event, () => lease.current === active && current.current.context === active.context &&
            current.current.allowed && current.current.epoch === active.projection.ownerEpoch &&
            isCurrentNativeControlAppearance(active.projection) &&
            !nativeShellOverlayBlocked() && !isSessionChromeSuppressed() && !getVoiceSurfaceMetadata()?.interactionLayer?.blocksUnderlyingActions &&
            document.visibilityState !== "hidden", () => callback.current()).catch(() => undefined);
        })), retain(nativeChrome.addListener("invalidated", event => {
          if (chromeInvalidationApplies(event, recoveryDocument, capability.documentScopedLifecycleEvents === true,
              capability.leaseScopedInvalidationEvents === true, lease.current?.projection)) invalidate();
        })),
        retain(nativeChrome.addListener("readmissionRequested", event => {
          if (chromeLifecycleEventApplies(event, recoveryDocument, capability.documentScopedLifecycleEvents === true)) readmit();
        })), retain(subscribeNativeSessionPrivacy(invalidate))]);
        if (!cancelled && nativeDocumentId() !== recoveryDocument) {
          cancelled = true;
          handles.splice(0).forEach(handle => { void handle.remove(); });
        }
        if (!cancelled) {
          setInPlaceUpdates(capability.inPlaceUpdates === true);
          setBackReplacement(capability.backReplacement === true);
          setRetainedPresentation(capability.reservedPresentationRegions === true || capability.coherentPresentation === true);
          setSupported(true);
        }
      } catch {
        if (cancelled) return;
        subscriptionsFailed = true;
        handles.splice(0).forEach((handle) => { void handle.remove(); });
        if (nativeDocumentId() !== recoveryDocument || current.current.epoch !== recoveryEpoch) return;
        // Capability support does not prove listener installation. A concealed
        // slot cannot recover by deleting another installation. Vacant-slot
        // uncertainty still requires confirmed removal before showing the DOM.
        try {
          if (recovering) await retireOwnedNativeChrome(recovering.projection);
          else if (!hasOutstandingNativeChrome()) await retireNativeChrome(recoveryEpoch);
          if (!cancelled) setHidden(hasOutstandingNativeChrome());
        }
        catch { /* Retain quarantine; no provider error body is logged. */ }
      }
    })();
    document.addEventListener("visibilitychange", invalidate);
    window.addEventListener("resize", reconcileGeometry);
    const stopShellInset = subscribeNativeShellInset(reconcileGeometry);
    const observer = new ResizeObserver(reconcileGeometry);
    if (slot.current) observer.observe(slot.current);
    return () => {
      cancelled = true;
      handles.forEach((handle) => { void handle.remove(); });
      stopShellInset();
      observer.disconnect();
      window.removeEventListener("resize", reconcileGeometry);
      document.removeEventListener("visibilitychange", invalidate);
    };
  }, []);

  const installationAppearance = inPlaceUpdates ? "in-place" : JSON.stringify(theme);
  useLayoutEffect(() => {
    if (!supported) return;
    let cancelled = false;
    let owned: NativeChromeLease | null = null;
    let inactive = false;
    const activeEpoch = epoch;
    const wasFocused = document.activeElement === button.current;
    const previous = replacementCandidate.current;
    replacementCandidate.current = null;
    const retiring = lease.current;
    lease.current?.invalidate();
    void (async () => {
      try {
        const { theme } = current.current;
        const geometry = presentationAllowed && theme && document.visibilityState !== "hidden" && slot.current
          ? measureNativeChromeGeometry(slot.current, "back") : null;
        const projection = geometry && theme ? { kind: "back" as const, label, enabled: true, ...theme, ...geometry } : null;
        inactive = !projection;
        const replacing = backReplacement && previous && projection && previous.canReplaceBackWith(projection, activeEpoch, context);
        if (!replacing) {
          if (projection && !wasFocused && retiring?.ownsInstallation) setHidden(true);
          // Uncertainty, owner, overlay or actual geometry changes require
          // removal. Cached capability never authorizes keeping a stale view.
          // Inactive cleanup cannot take authority from a newer mounted slot.
          if (retiring) await retireOwnedNativeChrome(retiring.projection);
          else if (projection) await retireNativeChrome(activeEpoch);
          if (cancelled) return;
          // A successful but delayed acknowledgement cannot overtake a newer
          // mounted owner that prepared after this removal reserved its fence.
          if (projection && hasOutstandingNativeChrome()) {
            setPrepared(null); setHidden(true); return;
          }
        }
        setPrepared(null);
        if (!projection) {
          const occupied = hasOutstandingNativeChrome();
          setHidden(occupied);
          if (!occupied && wasFocused) button.current?.focus({ preventScroll: true });
          return;
        }
        const next = new NativeChromeLease(projection, activeEpoch, context, inPlaceUpdates);
        owned = next; lease.current = next; setHidden(true);
        const ready = replacing ? await next.prepareBackReplacement(previous) : await next.prepare();
        if (ready && !cancelled) { setHidden(true); setPrepared(next); }
      } catch {
        if (cancelled || (owned && lease.current !== owned)) return;
        owned?.invalidate();
        // Failure never acquires authority over a newer mount. An attempted
        // lease may still own either revision of its uncertain handoff.
        try {
          const recovery = owned ?? retiring;
          if (recovery) await retireOwnedNativeChrome(recovery.projection);
          else if (!inactive && !hasOutstandingNativeChrome()) await retireNativeChrome(activeEpoch);
          if (!cancelled) setHidden(hasOutstandingNativeChrome());
        }
        catch { if (!cancelled) setHidden(true); console.warn("NATIVE_CHROME_RETIRE_UNCONFIRMED"); }
      }
    })();
    return () => {
      cancelled = true;
      replacementCandidate.current = owned?.replacementReady ? owned : null;
      owned?.invalidate();
      // The next committed layout either explicitly replaces this presentation
      // or hard-retires it. Actual unmount has its own strict removal below.
    };
  }, [supported, presentationAllowed, epoch, context, label, measurement, installationAppearance, inPlaceUpdates, backReplacement]);

  useLayoutEffect(() => () => {
    replacementCandidate.current = null;
    const active = lease.current;
    active?.invalidate();
    // Pending replacement may still own its predecessor natively. The removal
    // revision is reserved synchronously; a later mount has a newer fence.
    if (active) void retireOwnedNativeChrome(active.projection)
      .catch(() => console.warn("NATIVE_CHROME_RETIRE_UNCONFIRMED"));
  }, []);

  // Layout effect runs after the DOM button is hidden/inert, not before React commits it.
  useLayoutEffect(() => {
    if (!prepared || !hidden) return;
    void prepared.activate().catch(async () => {
      const isCurrent = () => lease.current === prepared && prepared.projection.documentId === nativeDocumentId() &&
        prepared.projection.ownerEpoch === current.current.epoch && prepared.context === current.current.context;
      if (!isCurrent()) return;
      prepared.invalidate();
      try {
        await retireNativeChrome(prepared.projection.ownerEpoch, prepared.projection);
        if (isCurrent()) { setPrepared(null); setHidden(hasOutstandingNativeChrome()); }
      }
      catch { console.warn("NATIVE_CHROME_RETIRE_UNCONFIRMED"); }
    });
  }, [prepared, hidden]);

  useLayoutEffect(() => {
    if (!prepared || !hidden || !inPlaceUpdates || !theme) return;
    void prepared.update({ ...theme, enabled: allowed }).catch(async () => {
      const isCurrent = () => lease.current === prepared && prepared.projection.documentId === nativeDocumentId() &&
        prepared.projection.ownerEpoch === current.current.epoch && prepared.context === current.current.context;
      if (!isCurrent()) return;
      prepared.invalidate();
      try {
        await retireNativeChrome(prepared.projection.ownerEpoch, prepared.projection);
        if (isCurrent()) { setPrepared(null); setHidden(hasOutstandingNativeChrome()); }
      }
      catch { console.warn("NATIVE_CHROME_RETIRE_UNCONFIRMED"); }
    });
  }, [prepared, hidden, inPlaceUpdates, theme, allowed]);

  return <div ref={slot} className="pointer-events-auto flex h-11 w-11 items-center justify-center">
    <ShellActionSurface data-workspace-back ref={button} variant="icon" aria-label={label} onClick={onBack}
      disabled={hidden} aria-hidden={hidden || undefined} tabIndex={hidden ? -1 : undefined}
      style={{ visibility: hidden ? "hidden" : undefined }}
      className={cn(
        "h-11 w-11 !text-[color:var(--app-accent-deep)]",
        customNativePresentationEnabled() &&
          "!border-transparent !bg-transparent !shadow-none hover:!bg-transparent active:!scale-100",
      )}>
      <ArrowLeftIcon data-workspace-back-icon="" className="h-5 w-5" />
    </ShellActionSurface>
  </div>;
}
