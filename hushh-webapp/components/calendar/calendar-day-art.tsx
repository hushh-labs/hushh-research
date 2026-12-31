import { useId } from "react";

export function DayArt({ phase }: { phase: string }) {
  const gold = useId();
  const dusk = useId();
  return <svg viewBox="0 0 54 40" aria-hidden="true" focusable="false">
    {phase === "Morning" && <>
      <defs><linearGradient id={gold} x1="0" y1=".45" x2="1" y2=".67"><stop stopColor="#ffdc09"/><stop offset=".42" stopColor="#ffe96b"/><stop offset="1" stopColor="#ffb8dc"/></linearGradient></defs>
      <g fill="none" stroke="#233331" strokeLinejoin="round" strokeLinecap="round" strokeWidth="1.75">
        <path d="M4 35a16 16 0 0 1 32 0Z" fill={`url(#${gold})`} stroke="none"/>
        <path d="M9 16l-3-3m11 0V9m-13 15-3-1" stroke="#dca119" strokeWidth="2.1"/>
        <path d="M41 19c14-3 12 12-2 11" fill="#ffcae2"/>
        <path d="M15 18h29q-1 17-11 18h-7Q16 35 15 18Z" fill="#fffdf6"/>
        <path d="M16 23h27" stroke="#fc907c" strokeWidth="3"/>
        <path d="M7 36h42m-23-23c4-6-5-5 0-11m8 11c3-4-4-4-1-9" stroke="currentColor"/>
       </g>
    </>}
    {phase === "Afternoon" && <>
      <g stroke="#25302f" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" fill="none">
        <circle cx="25" cy="20" r="12.7" fill="#ffdd38"/>
        <path d="M17 19q1-6 7-7" stroke="white" strokeWidth="2.4"/>
        <path d="M25 2V0M12 7 9 4m-2 16H3m9 13-3 3m29-29 3-3m2 16h4m-22 18v2" stroke="#de8911" strokeWidth="2.4"/>
        <path d="M22 36c-5-5 1-11 7-9 2-10 17-9 17 1 8-1 9 8 2 8Z" fill="#fffef7"/>
       </g>
    </>}
    {phase === "Evening" && <>
      <defs><linearGradient id={dusk} x1=".4" y1="0" x2=".7" y2="1"><stop stopColor="#a49dff"/><stop offset="1" stopColor="#ffd4db"/></linearGradient></defs>
      <g stroke="#233331" fill="none" strokeLinejoin="round" strokeLinecap="round" strokeWidth="1.7">
        <path d="M34 2A17 17 0 1 0 50 24Q30 25 34 2Z" fill={`url(#${dusk})`}/>
        <path d="M5 36c-5-4-1-10 5-9 2-9 17-12 20 1 7-2 11 7 3 8Z" fill="#ffcee2"/>
        <path d="m44 4 1.5 5 5 1.5-5 1.5-1.5 5-1.5-5-5-1.5 5-1.5Z" fill="#ffdd2f" stroke="none"/>
        <path d="M9 12h6m-3-3v6" stroke="currentColor"/>
       </g>
    </>}
    {phase === "Night" && <>
      <g><circle cx="26" cy="21" r="17" fill="#344372"/><path fill="#ffe581" d="M26 7a13 13 0 1 0 11 20Q20 27 26 7"/><path stroke="#ffe581" strokeWidth="2.2" d="M41 3v11m-5-5h10m-12 7v7m-3-3h6"/></g>
    </>}
  </svg>;
}
