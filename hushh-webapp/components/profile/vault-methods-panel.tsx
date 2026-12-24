"use client";

import { useEffect, useId, useMemo, useState } from "react";
import { CheckIcon, ChevronDownIcon } from "@/components/icons";
import {
  BrowserPasskeyRowIcon,
  FaceIdRowIcon,
  FingerprintProfileIcon,
  OtherDevicesRowIcon,
  PassphraseRowIcon,
  VaultRowIcon,
  type AgentIconProps,
} from "@/components/icons/agents";
import { SettingsGroup, SettingsRow, SettingsDetailPanel } from "@/components/app-ui/settings-ui";
import { AndroidIcon, AppleIcon } from "@hushh/morphy/ui/social-icons";
import { MorphyCombobox } from "@hushh/morphy/ui/searchable-combobox";
import { cn } from "@/lib/utils";
import type { VaultMethod, VaultWrapper } from "@/lib/services/vault-service";
import {
  partitionVaultMethodsForDevice,
  resolveCurrentVaultPlatform,
  type VaultMethodBrand,
  type VaultMethodPlatform,
} from "./vault-method-presentation";
export { vaultMethodLabel } from "./vault-method-presentation";

function AppleVaultRowIcon({ size = "1em", className, style }: AgentIconProps) {
  const numericSize = typeof size === "number" ? size : 18;
  return (
    <AppleIcon
      size={numericSize}
      className={className ? `text-foreground ${className}` : "text-foreground"}
      {...(style ? { style } : {})}
    />
  );
}

function AndroidVaultRowIcon({
  size = "1em",
  className,
  color = "#3DDC84",
}: AgentIconProps) {
  const numericSize = typeof size === "number" ? size : 18;
  return <AndroidIcon size={numericSize} color={color} className={className} />;
}

function resolveBrandRowIcon(brand: VaultMethodBrand) {
  switch (brand) {
    case "faceid":
      return FaceIdRowIcon;
    case "apple":
      return AppleVaultRowIcon;
    case "android":
      return AndroidVaultRowIcon;
    case "browser":
      return BrowserPasskeyRowIcon;
    case "password":
      return PassphraseRowIcon;
    default:
      return FingerprintProfileIcon;
  }
}

function resolveAddRowIcon(addLabel: string | undefined, platform: VaultMethodPlatform) {
  if (/\bface\b/i.test(addLabel || "")) return FaceIdRowIcon;
  if (platform === "ios") return AppleVaultRowIcon;
  if (platform === "android") return AndroidVaultRowIcon;
  return FingerprintProfileIcon;
}

/** Presentation only: exact wrapper authority remains in the owning Profile
 * handlers. Opaque option handles keep credential-derived IDs out of the DOM. */
export function VaultMethodsPanel({
  wrappers,
  primaryMethod,
  primaryWrapperId,
  biometricLabel,
  localBiometricId,
  currentPlatform,
  mutable,
  busy,
  needsRefresh,
  onSelect,
  onRemove,
  onAdd,
  addLabel,
  onChangePassphrase,
  onRefresh,
}: {
  wrappers: VaultWrapper[];
  primaryMethod: VaultMethod | null;
  primaryWrapperId: string | null;
  biometricLabel?: string;
  localBiometricId?: string | null;
  currentPlatform?: VaultMethodPlatform;
  mutable: boolean;
  busy: boolean;
  needsRefresh: boolean;
  onSelect: (wrapper: VaultWrapper) => void;
  onRemove: (wrapper: VaultWrapper) => void;
  onAdd?: () => void;
  addLabel?: string;
  onChangePassphrase: () => void;
  onRefresh: () => void;
}) {
  const [selected, setSelected] = useState<string | null>(null);
  const [otherDevicesOpen, setOtherDevicesOpen] = useState(false);
  const otherDevicesPanelId = useId();
  const activePlatform = currentPlatform ?? resolveCurrentVaultPlatform();

  const { all, thisDevice, otherDevices } = useMemo(
    () =>
      partitionVaultMethodsForDevice(
        wrappers,
        biometricLabel,
        localBiometricId,
        activePlatform,
      ),
    [wrappers, biometricLabel, localBiometricId, activePlatform],
  );

  useEffect(() => {
    setSelected(null);
  }, [mutable]);

  const isPrimary = (wrapper: VaultWrapper) =>
    primaryWrapperId !== null &&
    wrapper.method === primaryMethod &&
    (wrapper.wrapperId ?? "default") === (primaryWrapperId ?? "default");

  const primary = all.find(({ wrapper }) => isPrimary(wrapper));
  const primaryOnThisDevice = primary && primary.usableOnCurrentDevice ? primary : null;
  const detail = all.find(({ id }) => id === selected);
  const disabled = !mutable || busy || needsRefresh;
  const AddIcon = resolveAddRowIcon(addLabel, activePlatform);

  const comboboxOptions = useMemo(
    () =>
      thisDevice.map((option) => {
        const OptionIcon = resolveBrandRowIcon(option.brand);
        return {
          value: option.id,
          label: option.label,
          icon: <OptionIcon size={16} />,
        };
      }),
    [thisDevice],
  );

  const defaultPlaceholder = needsRefresh
    ? "Refresh to confirm"
    : primary && !primary.usableOnCurrentDevice
      ? "Choose for this device"
      : "Choose a method";

  return (
    <>
      <SettingsRow
        icon={VaultRowIcon}
        iconTone="capability"
        title="Default unlock"
        trailingInteractive
        trailing={
          <MorphyCombobox
            aria-label="Default unlock"
            variant="ghost"
            align="end"
            value={primaryOnThisDevice?.id ?? ""}
            disabled={disabled || comboboxOptions.length === 0}
            placeholder={defaultPlaceholder}
            options={comboboxOptions}
            className="max-w-full justify-end max-sm:min-h-11"
            contentClassName="max-sm:[&_[role=option]]:min-h-11 max-sm:[&_[data-slot=morphy-combobox-search]]:h-12 max-sm:[&_[data-slot=morphy-combobox-search]_button]:size-11"
            onValueChange={(id) => {
              const option = thisDevice.find((candidate) => candidate.id === id);
              if (option && !disabled && !isPrimary(option.wrapper)) {
                onSelect(option.wrapper);
              }
            }}
          />
        }
      />

      {needsRefresh ? (
        <SettingsRow title="Refresh methods" chevron onClick={onRefresh} disabled={busy} />
      ) : null}

      {onAdd ? (
        <SettingsRow
          icon={AddIcon}
          iconTone="capability"
          title={addLabel || "Add passkey"}
          chevron
          disabled={disabled}
          onClick={onAdd}
        />
      ) : null}

      {thisDevice
        .filter(({ wrapper }) => wrapper.method !== "passphrase")
        .map(({ wrapper, id, label, brand }) => (
          <SettingsRow
            key={id}
            icon={resolveBrandRowIcon(brand)}
            iconTone="capability"
            title={label}
            chevron
            disabled={busy}
            onClick={() => setSelected(id)}
            trailing={
              isPrimary(wrapper) ? (
                <CheckIcon
                  className="size-4 text-[color:var(--app-accent)]"
                  aria-label="Default unlock"
                />
              ) : undefined
            }
          />
        ))}

      <SettingsRow
        icon={PassphraseRowIcon}
        iconTone="capability"
        title="Change password"
        chevron
        disabled={disabled}
        onClick={onChangePassphrase}
      />

      {otherDevices.length > 0 ? (
        <>
          <SettingsRow
            icon={OtherDevicesRowIcon}
            iconTone="capability"
            title={`Other devices (${otherDevices.length})`}
            description="View or remove unlock keys from your other devices"
            disabled={busy}
            ariaPressed={otherDevicesOpen}
            onClick={() => setOtherDevicesOpen((open) => !open)}
            trailing={
              <ChevronDownIcon
                className={cn(
                  "size-4 text-muted-foreground transition-transform motion-reduce:transition-none",
                  otherDevicesOpen && "rotate-180",
                )}
                aria-hidden="true"
              />
            }
          />
          {otherDevicesOpen ? (
            <div
              id={otherDevicesPanelId}
              data-testid="vault-other-devices-list"
              className="divide-y divide-border/60 bg-black/[0.02] dark:bg-white/[0.02]"
            >
              {otherDevices.map(({ id, label, brand, deviceHint }) => (
                <SettingsRow
                  key={id}
                  icon={resolveBrandRowIcon(brand)}
                  iconTone="capability"
                  title={label}
                  description={deviceHint}
                  chevron
                  disabled={busy}
                  onClick={() => setSelected(id)}
                />
              ))}
            </div>
          ) : null}
        </>
      ) : null}

      <SettingsDetailPanel
        open={!!detail}
        onOpenChange={(open) => {
          if (!open) setSelected(null);
        }}
        title={detail?.label ?? "Unlock method"}
        mobilePresentation="sheet"
        headerTextOverflow="wrap"
      >
        {detail ? (
          <SettingsGroup>
            {detail.wrapper.passkeyRpId ? (
              <SettingsRow title="Website" description={detail.wrapper.passkeyRpId} />
            ) : null}
            {!detail.usableOnCurrentDevice ? (
              <SettingsRow
                title="Enrolled on another device"
                description={
                  detail.deviceHint ||
                  "This key cannot unlock this device. You can remove it if you no longer use that device."
                }
              />
            ) : isPrimary(detail.wrapper) ? (
              <SettingsRow
                title="Default unlock"
                trailing={<CheckIcon className="size-4" aria-label="Selected" />}
              />
            ) : (
              <SettingsRow
                title="Use as default"
                disabled={disabled}
                chevron
                onClick={() => {
                  if (!disabled) onSelect(detail.wrapper);
                }}
              />
            )}
            {detail.wrapper.method !== "generated_default_native_biometric" ? (
              <SettingsRow
                title="Remove passkey"
                tone="destructive"
                disabled={disabled}
                chevron
                onClick={() => {
                  if (disabled) return;
                  setSelected(null);
                  onRemove(detail.wrapper);
                }}
              />
            ) : null}
          </SettingsGroup>
        ) : null}
      </SettingsDetailPanel>
    </>
  );
}
