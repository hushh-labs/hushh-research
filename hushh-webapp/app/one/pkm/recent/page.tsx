import { NativeRecentMemory } from "./native-recent-memory";
import { PkmSettingsShell } from "@/components/profile/pkm-settings-shell";

export default function PkmRecentPage() {
  return (
    <div className="contents" data-one-type-scale="16-14-12">
      <PkmSettingsShell
        title="Recently learned"
        titleVisuallyHidden
        description="The latest things One remembers"
      >
        <NativeRecentMemory />
      </PkmSettingsShell>
    </div>
  );
}
