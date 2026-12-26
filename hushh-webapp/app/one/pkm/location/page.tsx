import { NativeLocationMemory } from "./native-location-memory";
import { PkmSettingsShell } from "@/components/profile/pkm-settings-shell";

export default function LocationMemoryPage() {
  return (
    <div className="contents" data-one-type-scale="16-14-12">
      <PkmSettingsShell title="Location memory" titleVisuallyHidden>
        <NativeLocationMemory />
      </PkmSettingsShell>
    </div>
  );
}
