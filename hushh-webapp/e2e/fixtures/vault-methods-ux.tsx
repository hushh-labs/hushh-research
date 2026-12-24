import { useState } from "react";
import { createRoot } from "react-dom/client";
import { SettingsGroup } from "../../components/app-ui/settings-ui";
import { VaultMethodsPanel } from "../../components/profile/vault-methods-panel";
import type { VaultMethodPlatform } from "../../components/profile/vault-method-presentation";
import type { VaultWrapper } from "../../lib/services/vault-service";

const PASSWORD_WRAPPER: VaultWrapper = {
  method: "passphrase",
  wrapperId: "default",
  encryptedVaultKey: "synthetic",
  salt: "synthetic",
  iv: "synthetic",
};

const IOS_FACEID: VaultWrapper = {
  ...PASSWORD_WRAPPER,
  method: "generated_default_native_biometric",
  wrapperId: "ios-local-biometric",
};

const IOS_PASSKEY: VaultWrapper = {
  ...PASSWORD_WRAPPER,
  method: "generated_default_native_passkey_prf",
  wrapperId: "ios-icloud-passkey",
  passkeyDeviceLabel: "iOS passkey",
  passkeyRpId: "one.hussh.si",
};

const ANDROID_BIOMETRIC: VaultWrapper = {
  ...PASSWORD_WRAPPER,
  method: "generated_default_native_biometric",
  wrapperId: "android-local-biometric",
};

const ANDROID_PASSKEY: VaultWrapper = {
  ...PASSWORD_WRAPPER,
  method: "generated_default_native_passkey_prf",
  wrapperId: "android-pixel-passkey",
  passkeyDeviceLabel: "Android passkey",
  passkeyRpId: "one.hussh.si",
};

const WEB_ANDROID_PASSKEY: VaultWrapper = {
  ...PASSWORD_WRAPPER,
  method: "generated_default_web_prf",
  wrapperId: "chrome-android-passkey",
  passkeyDeviceLabel: "Chrome passkey on Android",
  passkeyRpId: "one.hussh.si",
};

function VaultMethodsFixture() {
  const params = new URLSearchParams(window.location.search);
  const platformParam = params.get("platform");
  const currentPlatform: VaultMethodPlatform =
    platformParam === "android" || platformParam === "web" ? platformParam : "ios";

  const initialWrappers =
    currentPlatform === "android"
      ? [PASSWORD_WRAPPER, ANDROID_BIOMETRIC, ANDROID_PASSKEY, IOS_PASSKEY, WEB_ANDROID_PASSKEY]
      : [PASSWORD_WRAPPER, IOS_FACEID, IOS_PASSKEY, ANDROID_PASSKEY, WEB_ANDROID_PASSKEY];

  const [wrappers, setWrappers] = useState<VaultWrapper[]>(initialWrappers);
  const [primaryMethod, setPrimaryMethod] = useState<VaultWrapper["method"]>(
    currentPlatform === "web" ? "generated_default_web_prf" : "generated_default_native_biometric",
  );
  const [primaryWrapperId, setPrimaryWrapperId] = useState<string>(
    currentPlatform === "ios"
      ? "ios-local-biometric"
      : currentPlatform === "android"
        ? "android-local-biometric"
        : "chrome-android-passkey",
  );

  const biometricLabel = currentPlatform === "ios" ? "Face ID" : "Biometrics";
  const localBiometricId =
    currentPlatform === "ios"
      ? "ios-local-biometric"
      : currentPlatform === "android"
        ? "android-local-biometric"
        : null;

  return (
    <main className="app-page-shell mx-auto w-full max-w-xl p-4">
      <SettingsGroup title="Vault">
        <VaultMethodsPanel
          wrappers={wrappers}
          primaryMethod={primaryMethod}
          primaryWrapperId={primaryWrapperId}
          biometricLabel={biometricLabel}
          localBiometricId={localBiometricId}
          currentPlatform={currentPlatform}
          mutable
          busy={false}
          needsRefresh={false}
          onSelect={(wrapper) => {
            setPrimaryMethod(wrapper.method);
            setPrimaryWrapperId(wrapper.wrapperId ?? "default");
          }}
          onRemove={(wrapper) => {
            setWrappers((prev) =>
              prev.filter(
                (item) =>
                  !(
                    item.method === wrapper.method &&
                    (item.wrapperId ?? "default") === (wrapper.wrapperId ?? "default")
                  ),
              ),
            );
          }}
          onAdd={currentPlatform === "web" ? () => {} : undefined}
          addLabel="Add passkey"
          onChangePassphrase={() => {}}
          onRefresh={() => {}}
        />
      </SettingsGroup>
    </main>
  );
}

createRoot(document.getElementById("root")!).render(<VaultMethodsFixture />);
