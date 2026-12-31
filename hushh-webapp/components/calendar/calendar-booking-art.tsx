import { memo, useId } from "react";

// Use the same civil time as the slot label, even when the device is in another zone.
export const BookingArt = memo(function BookingArt({ start, zone }: { start?: number; zone: string }) {
  const gold = useId();
  const clock = start == null ? "10:10" : new Intl.DateTimeFormat("en-GB", {
    timeZone: zone, hourCycle: "h23", hour: "2-digit", minute: "2-digit",
  }).format(start);
  const minutes = Number(clock.slice(0, 2)) * 60 + Number(clock.slice(-2));
  return <svg viewBox="0 0 240 144" data-calendar-art="quick-pick" aria-hidden="true" focusable="false">
    <defs><linearGradient id={gold} x1="0" y1=".45" x2="1" y2=".67"><stop stopColor="#ffdc09"/><stop offset=".42" stopColor="#ffe96b"/><stop offset="1" stopColor="#ffb8dc"/></linearGradient></defs>
    <g stroke="#182725" strokeWidth="1.82" strokeLinejoin="round" strokeLinecap="round" fill="none">
      <path d="M14 132H227" stroke="currentColor"/>
      <path d="M161 132h53c11-23 4-57-32-69Z" fill="#ffbddf"/>
      <g transform="translate(80 22) skewX(-10)">
       <rect x="7" y="3" width="115" height="107" rx="9" fill="#85aaff"/>
       <rect width="115" height="109" rx="9" fill="#fffef9"/>
       <path d="M0 22V9Q0 0 9 0h97q9 0 9 9v13Z" fill="#ffe880"/>
       <g fill="#fffef9"><rect x="17" y="-9" width="7" height="22" rx="3.5"/><rect x="54" y="-9" width="7" height="22" rx="3.5"/><rect x="91" y="-9" width="7" height="22" rx="3.5"/></g>
       <g stroke="none"><rect x="13" y="31" width="53" height="13" rx="5" fill="#ffbeda"/><rect x="13" y="85" width="73" height="13" rx="5" fill="#b9d4ff"/></g>
       <rect x="13" y="51" width="87" height="27" rx="5" strokeDasharray="4 4.5" fill="#e1f8ef"/>
       <path d="M26 64h12m-6-6v12" strokeWidth="2.8"/>
       <path d="M47 64h20" opacity=".65"/>
      </g>
      <g transform="translate(46 96) scale(.94)">
       <circle cx="3" cy="1" r="37" fill="#ed967c"/>
       <circle r="37" fill={`url(#${gold})`}/>
       <circle r="29.6" fill="#fffef9"/>
       <path d="M0-25v3m25 22h-3M0 25v-3M-25 0h3"/>
       <path d="M0 0V-14" transform={`rotate(${minutes / 2})`} strokeWidth="2.45"/>
       <path d="M0 0V-20" transform={`rotate(${minutes * 6})`} strokeWidth="2.45"/>
       <circle r="3.3" fill="#ffdb06"/>
      </g>
      <path d="M24 52l-5-10m17 6-1-7m-20 20-8-4" stroke="currentColor"/>
      <g transform="translate(146 86) rotate(-7) scale(.89)">
       <path d="M2 3l38 23-15 4 7 16-9 4-7-16L5 45Z" fill="#192726"/>
       <path d="M0 0l37 23-15 3.5L29 43l-9 4-7-16L2 42Z" fill="#fff"/>
      </g>
     </g>
  </svg>;
});
