"use client";

import { useMemo, useState, type ComponentProps } from "react";

import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { avatarInitials, avatarSeed, cartoonTraits, type CartoonTraits } from "@/lib/avatar/cartoon-avatar";
import { cn } from "@/lib/utils";

/** Hair that sits behind the head (long and bob styles). */
function HairBack({ style, colour }: { style: CartoonTraits["hairStyle"]; colour: string }) {
  if (style === "long") return <path d="M17 31C15.5 15 24.5 10 32 10s16.5 5 15 21l1.5 21c-4 3-28 3-33 0z" fill={colour} />;
  if (style === "bob") return <path d="M17.5 32C16 15 24.5 10 32 10s16 5 14.5 22l-.5 7H18z" fill={colour} />;
  return null;
}

/** Hair that sits on the head. */
function HairFront({ style, colour }: { style: CartoonTraits["hairStyle"]; colour: string }) {
  switch (style) {
    case "buzz":
      return <path d="M19.6 27C19.4 17 25.6 13 32 13s12.6 4 12.4 14c-3.4-4.6-21.4-4.6-24.8 0z" fill={colour} />;
    case "short":
      return <path d="M18.8 28C17.4 14 25.6 10.4 32 10.4S46.6 14 45.2 28c-2.4-7-7-9-13.2-9s-10.8 2-13.2 9z" fill={colour} />;
    case "swept":
      return <path d="M18.8 28C17 15 27 9.6 35 10.6c8 1 12.6 7.6 10.2 17.4-2-6.4-8-9.4-15.6-8-4.6 1-8.6 3.6-10.8 8z" fill={colour} />;
    case "long":
    case "bob":
      return <path d="M19.4 28c.4-9 6.4-13.2 12.6-13.2S44.2 19 44.6 28c-3.8-5.6-21.4-5.6-25.2 0z" fill={colour} />;
    case "curly":
      return (
        <g fill={colour}>
          <circle cx="21" cy="22" r="5.6" /><circle cx="26.4" cy="16" r="5.6" /><circle cx="33" cy="14" r="5.8" />
          <circle cx="39.4" cy="16" r="5.6" /><circle cx="44" cy="22" r="5.6" /><circle cx="19.6" cy="28" r="4" />
          <circle cx="44.4" cy="28" r="4" /><circle cx="32" cy="19" r="7" />
        </g>
      );
    case "bun":
      return (
        <g fill={colour}>
          <circle cx="32" cy="9" r="5.2" />
          <path d="M18.8 28C17.4 14 25.6 10.4 32 10.4S46.6 14 45.2 28c-2.4-7-7-9-13.2-9s-10.8 2-13.2 9z" />
        </g>
      );
    default:
      return null;
  }
}

/** The face only: a circle's worth of art that fills whatever box it is given. Pure, with no network and no randomness. */
export function CartoonAvatarArt({ traits }: { traits: CartoonTraits }) {
  const ink = "#2B2118";
  return (
    <svg viewBox="0 0 64 64" width="100%" height="100%" focusable="false" aria-hidden="true" style={{ display: "block" }}>
      <rect width="64" height="64" fill={traits.background} />
      <HairBack style={traits.hairStyle} colour={traits.hair} />
      <rect x="27" y="38" width="10" height="12" rx="4" fill={traits.skin} />
      <rect x="27" y="38" width="10" height="5" rx="2.5" fill="#000" opacity=".1" />
      <path d="M8 66c0-13 10-19 24-19s24 6 24 19z" fill={traits.shirt} />
      <circle cx="19.6" cy="31" r="2.8" fill={traits.skin} />
      <circle cx="44.4" cy="31" r="2.8" fill={traits.skin} />
      <ellipse cx="32" cy="29" rx="12.6" ry="14" fill={traits.skin} />
      <HairFront style={traits.hairStyle} colour={traits.hair} />
      <circle cx="27.2" cy="30.4" r="1.7" fill={ink} />
      <circle cx="36.8" cy="30.4" r="1.7" fill={ink} />
      {traits.glasses ? (
        <g fill="none" stroke={ink} strokeWidth="1.3">
          <circle cx="27.2" cy="30.4" r="4.4" /><circle cx="36.8" cy="30.4" r="4.4" /><path d="M31.6 30.2h.8" />
        </g>
      ) : null}
      <path d="M27.6 36.4q4.4 3.6 8.8 0" fill="none" stroke={ink} strokeWidth="1.6" strokeLinecap="round" />
    </svg>
  );
}

type PersonAvatarProps = {
  name: string;
  email?: string | null;
  /** The stable illustration seed when the caller already has one. */
  seed?: string | null;
  /** The initials to show if no face can be drawn; defaults to the name's. */
  initials?: string;
  photoUrl?: string | null;
  /** What stands in when there is no photo. */
  fallback?: "cartoon" | "initials";
  fallbackClassName?: string;
  /** True where a labelled control already names the person. */
  decorative?: boolean;
} & Omit<ComponentProps<typeof Avatar>, "children">;

/** Keep the chosen placeholder while loading, then use initials if this photo fails. */
export function PersonAvatar(props: PersonAvatarProps) {
  return <PersonAvatarContent key={props.photoUrl} {...props} />;
}

function PersonAvatarContent({ name, email, seed: given, initials, photoUrl, fallback = "cartoon", fallbackClassName, decorative = false, className, ...rest }: PersonAvatarProps) {
  const [photoFailed, setPhotoFailed] = useState(false);
  const seed = photoFailed || fallback === "initials" ? "" : given ?? avatarSeed(email, name);
  const traits = useMemo(() => {
    if (!seed) return null;
    try {
      return cartoonTraits(seed);
    } catch {
      return null;
    }
  }, [seed]);
  const label = name.trim() || (email ?? "").trim();
  const hidden = decorative || !label;
  return (
    <Avatar key={photoFailed ? "failed" : "normal"} className={className} role={hidden ? undefined : "img"} aria-label={hidden ? undefined : label} aria-hidden={hidden ? true : undefined} {...rest}>
      {photoUrl && !photoFailed ? (
        <AvatarImage
          src={photoUrl}
          alt=""
          referrerPolicy="no-referrer"
          draggable={false}
          onLoadingStatusChange={(status) => { if (status === "error") setPhotoFailed(true); }}
          onError={() => setPhotoFailed(true)}
        />
      ) : null}
      <AvatarFallback
        data-person-avatar={traits ? "cartoon" : "initials"}
        className={cn(!traits ? "font-semibold" : "bg-transparent text-inherit", fallbackClassName)}
      >
        {traits ? <CartoonAvatarArt traits={traits} /> : <span aria-hidden="true">{initials ?? avatarInitials(name, email)}</span>}
      </AvatarFallback>
    </Avatar>
  );
}
