"use client";

import {
  SpinnerGapIcon as Loader2,
  TrashIcon as Trash2,
} from "@/components/icons";
import { DevicesProfileIcon } from "@/components/icons/agents";
import { PROFILE_ICONS } from "@/components/icons/profile-icons";
import typographyStyles from "@/components/profile/profile-secondary-typography.module.css";

import {
  AppPageContentRegion,
  AppPageHeaderRegion,
} from "@/components/app-ui/app-page-shell";
import { PageHeader } from "@/components/app-ui/page-sections";
import {
  SettingsGroup,
  SettingsPresentationProvider,
  SettingsRow,
} from "@/components/app-ui/settings-ui";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { TaskAlertDialogContent } from "@hushh/morphy/ui/task-surfaces";
import {
  desktopPlatformLabel,
  isDesktopDevicePlatform,
} from "@/lib/trusted-device/desktop-platform";
import {
  deriveBrowserSessionDisplay,
  deriveSyncDisplay,
} from "@/lib/trusted-device/sync-display";
import { isPuppyLiveOnBuild } from "@/lib/one/owner-cloud";
import { cn } from "@/lib/utils";
import { TrustedDeviceProofFields } from "./trusted-device-proof-fields";
import { ProfileDisclosureGroup, ProfileInlineDisclosure } from "./profile-disclosure-group";
import {
  HermesSwitchCard,
  PuppyPairingCard,
  isHermesPairedDevice,
} from "@/components/agent/puppy-pairing-card";
import { PUPPY_SETUP, UNLINK_WARNING, type TrustedDevicesModel } from "./use-trusted-devices-model";

/** Trusted devices is a recursive Profile-pane detail, not a standalone page. */
export default function TrustedDevicesPage({
  panePresentation = false, model, renderConfirmation = true, showPuppySetup = true,
}: {
  panePresentation?: boolean;
  model: TrustedDevicesModel;
  renderConfirmation?: boolean;
  showPuppySetup?: boolean;
}) {
  const {
    devices,
    busy: revoking,
    loading,
    error: visibleError,
    currentBrowserDeviceId,
    pruningWeb,
    pruneNotice,
  } = model;

  const { puppyAccess, puppyReady, changingPuppy, puppyNotice, pendingPuppyWithdrawal, pendingPodRevocations } = model;
  const nowMs = Date.now();

  const linkedDevices = devices.filter((device) => device.platform !== "web");
  const activeLinkedDevices = linkedDevices.filter(
    (device) => device.status === "active" || pendingPodRevocations.includes(device.device_id),
  );
  const revokedLinkedDevices = linkedDevices.filter(
    (device) => device.status !== "active" && !pendingPodRevocations.includes(device.device_id),
  );
  const activeWebBrowsers = devices
    .filter((device) => device.platform === "web" && device.status === "active")
    .sort((a, b) => {
      if (a.device_id === currentBrowserDeviceId) return -1;
      if (b.device_id === currentBrowserDeviceId) return 1;
      const aTs = Math.max(a.last_used_at ?? 0, a.created_at ?? 0);
      const bTs = Math.max(b.last_used_at ?? 0, b.created_at ?? 0);
      return bTs - aTs;
    });
  const hasCurrentBrowser = Boolean(
    currentBrowserDeviceId &&
      activeWebBrowsers.some((device) => device.device_id === currentBrowserDeviceId),
  );
  const otherActiveWebBrowsers = hasCurrentBrowser
    ? activeWebBrowsers.filter((device) => device.device_id !== currentBrowserDeviceId)
    : activeWebBrowsers;
  const primaryWebBrowsers = activeWebBrowsers.slice(0, 2);
  const overflowWebBrowsers = activeWebBrowsers.slice(2);
  const hasVisibleDevices = linkedDevices.length > 0 || activeWebBrowsers.length > 0;
  const hasActiveDesktop = linkedDevices.some(
    (device) => isDesktopDevicePlatform(device.platform) && device.status === "active",
  );
  const hasRevokedDesktop = linkedDevices.some(
    (device) => isDesktopDevicePlatform(device.platform) && device.status === "revoked",
  );
  const hermesMacs = activeLinkedDevices.filter(
    (device) =>
      device.platform === "macos" &&
      isHermesPairedDevice(device) &&
      model.puppyAccess[device.device_id] !== false,
  );

  const pageContent = (
    <>
      <AppPageHeaderRegion>
        <PageHeader
          title="Trusted devices"
          // The pane's top bar already names this screen; one title per screen.
          titleVisuallyHidden
          description={panePresentation ? undefined : "Computers and browser sessions connected to Agent One."}
          className={panePresentation ? "sr-only" : undefined}
          accent="neutral"
        />
      </AppPageHeaderRegion>
      <AppPageContentRegion>
        <SettingsPresentationProvider density="compact">
          {loading ? (
            <div
              className={cn(
                "flex min-h-[168px] items-start gap-2 pt-2 text-sm text-muted-foreground",
                panePresentation && typographyStyles.status,
              )}
            >
              <Loader2 className="size-4 animate-spin" /> Loading devices
            </div>
          ) : null}
          {model.verificationUnfinished ? <p role="status" className="text-sm text-muted-foreground">Phone verification is unfinished. Choose a device to start a new check.</p> : null}
          {visibleError ? (
            <p
              className={cn(
                "text-sm text-destructive",
                panePresentation && typographyStyles.status,
              )}
            >
              {visibleError} {model.cancellableVerification ? <button type="button" disabled={revoking} onClick={() => void model.cancel()}>Cancel unfinished verification</button> : null} <button type="button" disabled={revoking} onClick={() => void model.refresh()}>Refresh</button>
            </p>
          ) : null}
          {!visibleError && pendingPodRevocations.length > 0 ? <Button type="button" variant="outline" disabled={revoking || model.refreshing} onClick={() => void model.refresh()}>Refresh</Button> : null}
          {pendingPodRevocations.length > 0 ? <p role="status" className="text-sm text-muted-foreground">Device access is removed from your account. Pod access revocation is still pending; reconnect to your pod and try again.</p> : null}
          {puppyReady && hasActiveDesktop ? (
            <div className="flex flex-wrap items-center gap-2">
              <p className="text-sm text-muted-foreground">{PUPPY_SETUP}</p>
              <Button type="button" size="sm" variant="outline" disabled={model.refreshing || revoking} onClick={() => void model.refresh()}>Refresh devices</Button>
            </div>
          ) : null}
          {showPuppySetup && isPuppyLiveOnBuild() && !loading && !model.error && hermesMacs.map((mac) => (
            <HermesSwitchCard
              key={mac.device_id}
              deviceId={mac.device_id}
              deviceName={mac.device_name}
              platform={mac.platform}
              onSwitched={() => void model.refresh()}
              className="mb-4"
            />
          ))}
          {puppyNotice ? (
            <p role="status" className="text-sm text-muted-foreground">{puppyNotice}</p>
          ) : null}
          {pruneNotice ? (
            <p role="status" className="text-sm text-muted-foreground">{pruneNotice}</p>
          ) : null}
          <div className="space-y-5">
            {activeLinkedDevices.length > 0 ? (
              <SettingsGroup
                title="Linked computers & apps"
                separatorInset
                testId="trusted-linked-devices-group"
              >
                {activeLinkedDevices.map((device) => {
                  const sync = deriveSyncDisplay(device, nowMs);
                  const isActive = device.status === "active";
                  return (
                    <SettingsRow
                      key={device.device_id}
                      icon={panePresentation ? PROFILE_ICONS.devices : DevicesProfileIcon}
                      iconTone="capability"
                      title={device.device_name}
                      description={
                        isDesktopDevicePlatform(device.platform)
                          ? `${desktopPlatformLabel(device.platform)} · ${sync.label}`
                          : sync.label
                      }
                      stackTrailingOnMobile
                      trailing={
                        isActive ||
                        pendingPodRevocations.includes(device.device_id) ? (
                          <div className="flex flex-wrap items-center gap-2">
                            {isActive && puppyReady && isDesktopDevicePlatform(device.platform) && puppyAccess[device.device_id] ? (
                              <Button size="sm" variant="outline" disabled={changingPuppy !== null || revoking || model.uncertain}
                                onClick={() => void model.testPuppyRelay(device.device_id)}>Test model</Button>
                            ) : null}
                            {isActive &&
                            model.showPuppyAccess(device.device_id) &&
                            isDesktopDevicePlatform(device.platform) &&
                            puppyAccess[device.device_id] !== undefined ? (
                              <Button
                                size="sm"
                                variant="outline"
                                disabled={changingPuppy !== null || revoking || model.uncertain}
                                onClick={() => void model.changePuppyAccess(device.device_id)}
                              >
                                {changingPuppy === device.device_id ? "Updating" : pendingPuppyWithdrawal.includes(device.device_id) ? "Retry withdrawal" : puppyAccess[device.device_id] ? "Disable Puppy" : "Enable Puppy"}
                              </Button>
                            ) : null}
                            <Button
                              aria-label={`${pendingPodRevocations.includes(device.device_id) ? "Retry unlinking" : "Unlink"} ${device.device_name}`}
                              onClick={() => model.choose(device.device_id)}
                              disabled={revoking || changingPuppy !== null || model.uncertain}
                              size="icon-touch"
                              variant="danger"
                            >
                              <Trash2 className="size-4" />
                            </Button>
                          </div>
                        ) : undefined
                      }
                      trailingInteractive={
                        isActive ||
                        pendingPodRevocations.includes(device.device_id)
                      }
                    />
                  );
                })}
              </SettingsGroup>
            ) : null}

            {activeWebBrowsers.length > 0 ? (
              <SettingsGroup
                title="Web browsers"
                titleAction={
                  otherActiveWebBrowsers.length > 0 ? (
                    <Button
                      type="button"
                      size="action"
                      variant="danger"
                      data-testid="prune-web-browsers-button"
                      disabled={revoking || pruningWeb || model.uncertain}
                      onClick={() => model.openPruneWebConfirm()}
                    >
                      {pruningWeb
                        ? "Signing out"
                        : hasCurrentBrowser
                          ? "Sign out other browsers"
                          : "Sign out all browsers"}
                    </Button>
                  ) : undefined
                }
                separatorInset
                testId="trusted-web-browsers-group"
              >
                {primaryWebBrowsers.map((device) => {
                  const isCurrent =
                    Boolean(currentBrowserDeviceId) &&
                    device.device_id === currentBrowserDeviceId;
                  const sessionDisplay = deriveBrowserSessionDisplay(device, {
                    isCurrent,
                    nowMs,
                  });
                  return (
                    <SettingsRow
                      key={device.device_id}
                      icon={PROFILE_ICONS.globe}
                      iconTone="capability"
                      title={
                        <span className="inline-flex max-w-full flex-wrap items-center gap-2">
                          <span className="min-w-0 break-words">{device.device_name}</span>
                          {isCurrent ? (
                            <span
                              data-testid="current-browser-badge"
                              className="inline-flex shrink-0 items-center rounded-full bg-emerald-500/12 px-2 py-0.5 text-[11px] font-medium leading-4 text-emerald-700 dark:text-emerald-300"
                            >
                              Current
                            </span>
                          ) : null}
                        </span>
                      }
                      description={sessionDisplay.label}
                      trailing={
                        <Button
                          aria-label={`Unlink ${device.device_name}`}
                          onClick={() => model.choose(device.device_id)}
                          disabled={revoking || pruningWeb || changingPuppy !== null || model.uncertain}
                          size="icon-touch"
                          variant="danger"
                        >
                          <Trash2 className="size-4" />
                        </Button>
                      }
                      trailingInteractive
                    />
                  );
                })}
                {overflowWebBrowsers.length > 0 ? (
                  <ProfileInlineDisclosure
                    icon={PROFILE_ICONS.globe}
                    title={`Other browser sessions (${overflowWebBrowsers.length})`}
                    description="Show older active browser sessions"
                    testId="trusted-other-browsers-toggle"
                  >
                    {overflowWebBrowsers.map((device) => {
                      const sessionDisplay = deriveBrowserSessionDisplay(device, {
                        isCurrent: false,
                        nowMs,
                      });
                      return (
                        <SettingsRow
                          key={device.device_id}
                          icon={PROFILE_ICONS.globe}
                          iconTone="capability"
                          title={device.device_name}
                          description={sessionDisplay.label}
                          trailing={
                            <Button
                              aria-label={`Unlink ${device.device_name}`}
                              onClick={() => model.choose(device.device_id)}
                              disabled={revoking || pruningWeb || changingPuppy !== null || model.uncertain}
                              size="icon-touch"
                              variant="danger"
                            >
                              <Trash2 className="size-4" />
                            </Button>
                          }
                          trailingInteractive
                        />
                      );
                    })}
                  </ProfileInlineDisclosure>
                ) : null}
              </SettingsGroup>
            ) : null}

            {revokedLinkedDevices.length > 0 ? (
              <ProfileDisclosureGroup
                icon={panePresentation ? PROFILE_ICONS.devices : DevicesProfileIcon}
                title={`Revoked devices (${revokedLinkedDevices.length})`}
                description="Previously unlinked computers and apps"
                testId="trusted-revoked-devices-toggle"
              >
                {revokedLinkedDevices.map((device) => {
                  const sync = deriveSyncDisplay(device, nowMs);
                  return (
                    <SettingsRow
                      key={device.device_id}
                      icon={panePresentation ? PROFILE_ICONS.devices : DevicesProfileIcon}
                      iconTone="capability"
                      title={device.device_name}
                      description={
                        isDesktopDevicePlatform(device.platform)
                          ? `${desktopPlatformLabel(device.platform)} · ${sync.label}`
                          : sync.label
                      }
                    />
                  );
                })}
              </ProfileDisclosureGroup>
            ) : null}
          </div>
          {!loading && !hasVisibleDevices ? (
            <p
              className={cn(
                "rounded-2xl border border-dashed p-8 text-center text-sm text-muted-foreground",
                panePresentation && typographyStyles.status,
              )}
            >
              No trusted devices are connected.
            </p>
          ) : null}
          {showPuppySetup && isPuppyLiveOnBuild() && !loading && !model.error && !hasActiveDesktop ? (
            <PuppyPairingCard
              mode={hasRevokedDesktop ? "revoked" : "unlinked"}
              checking={model.refreshing}
              onCheckConnection={() => void model.refresh()}
              className="mt-5 rounded-2xl border border-dashed p-6 text-center text-sm"
            />
          ) : null}
        </SettingsPresentationProvider>
      </AppPageContentRegion>
      {renderConfirmation ? <TrustedDeviceConfirmation model={model} /> : null}
    </>
  );

  return (
    <div
      className={cn(
        "profile-inner-devices w-full",
        panePresentation && typographyStyles.paneDevices,
      )}
    >
      {pageContent}
    </div>
  );
}

/** Mounted by the existing admitted Profile overlay port in native mode. */
export function TrustedDeviceConfirmation({ model }: { model: TrustedDevicesModel }) {
  const { confirmation: pendingRevocation, busy: revoking, pruneWebConfirmOpen, pruningWeb } = model;
  const hasCurrentBrowser = Boolean(
    model.currentBrowserDeviceId &&
      model.devices.some(
        (device) =>
          device.platform === "web" &&
          device.status === "active" &&
          device.device_id === model.currentBrowserDeviceId,
      ),
  );
  return (
    <>
      <AlertDialog
        open={pendingRevocation !== null}
        onOpenChange={(open) => {
          if (!open && !revoking) model.cancel();
        }}
      >
        <TaskAlertDialogContent taskSize="confirm">
          <AlertDialogHeader>
            <AlertDialogTitle>
              Unlink {pendingRevocation?.device_name || "this device"}?
            </AlertDialogTitle>
            <AlertDialogDescription>
              {UNLINK_WARNING}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <TrustedDeviceProofFields model={model} />
          <AlertDialogFooter>
            <AlertDialogCancel size="action" disabled={revoking}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              size="flow"
              disabled={revoking || model.uncertain || pendingRevocation === null || !model.proof.view?.codeSent}
              onClick={(event) => {
                event.preventDefault();
                void model.confirm();
              }}
            >
              {revoking ? <span role="status">Checking</span> : "Unlink device"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </TaskAlertDialogContent>
      </AlertDialog>

      <AlertDialog
        open={pruneWebConfirmOpen}
        onOpenChange={(open) => {
          if (!open && !pruningWeb) model.closePruneWebConfirm();
        }}
      >
        <TaskAlertDialogContent taskSize="confirm">
          <AlertDialogHeader>
            <AlertDialogTitle>
              {hasCurrentBrowser ? "Sign out other browsers?" : "Sign out all browsers?"}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {hasCurrentBrowser
                ? "Revokes access for every other web browser session while keeping this browser and your linked computers connected."
                : "Revokes access for all active web browser sessions while keeping your linked computers and native apps connected."}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel size="action" disabled={pruningWeb}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              size="flow"
              disabled={pruningWeb || model.uncertain}
              onClick={(event) => {
                event.preventDefault();
                void model.confirmPruneWebBrowsers();
              }}
            >
              {pruningWeb
                ? "Signing out"
                : hasCurrentBrowser
                  ? "Sign out other browsers"
                  : "Sign out all browsers"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </TaskAlertDialogContent>
      </AlertDialog>
    </>
  );
}
