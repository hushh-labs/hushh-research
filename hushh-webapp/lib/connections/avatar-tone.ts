import { cn } from "@/lib/utils";

export const CONNECTION_AVATAR_TONES = [
  "bg-[color:var(--app-accent)]",
  "bg-[color:var(--app-purple)]",
  "bg-[color:var(--app-destructive)]",
] as const;

export function connectionAvatarTone(key: string | null | undefined): string {
  const safeKey = key ?? "";
  const hash = [...safeKey].reduce(
    (value, char) => (value * 31 + char.charCodeAt(0)) >>> 0,
    0,
  );
  return (
    CONNECTION_AVATAR_TONES[hash % CONNECTION_AVATAR_TONES.length] ??
    CONNECTION_AVATAR_TONES[0]
  );
}

export function connectAvatarFallbackClassName(
  key: string | null | undefined,
  extraClassName?: string,
): string {
  return cn(
    "text-[12px] font-semibold text-white",
    connectionAvatarTone(key),
    extraClassName,
  );
}
