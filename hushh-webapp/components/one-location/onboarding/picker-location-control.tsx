import { Crosshair, Loader2 } from "@/components/icons";

export function PickerLocationControl({ retry, locating, onLocate, onRecapture }: {
  retry: boolean;
  locating: boolean;
  onLocate?: () => void;
  onRecapture?: () => void;
}) {
  if (!onLocate && !onRecapture) return null;
  return (
    <button
      type="button"
      onClick={() => (retry ? onRecapture : onLocate ?? onRecapture)?.()}
      disabled={!retry && locating}
      aria-label={retry ? "Retry location capture" : "Use my current location"}
      data-location-type-role="utility-action"
      className="press-scale absolute bottom-[40px] right-3 flex min-h-[44px] min-w-[44px] items-center justify-center rounded-full bg-white px-3 text-[color:var(--app-accent-deep,#0b62c4)] shadow-md disabled:opacity-60 dark:bg-[#1c2430] dark:text-[#9bc7f5]"
    >
      {retry ? "Retry location capture" : locating ? (
        <Loader2 className="h-5 w-5 animate-spin" aria-hidden />
      ) : (
        <Crosshair className="h-5 w-5" strokeWidth={2.2} aria-hidden />
      )}
    </button>
  );
}
