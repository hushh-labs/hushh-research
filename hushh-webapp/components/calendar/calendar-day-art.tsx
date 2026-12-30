import { useId } from "react";

export function DayArt({ phase }: { phase: string }) {
  const id = useId().replace(/[^a-zA-Z0-9_-]/g, "");
  const ink = "var(--art-ink,#1d2531)";
  const paper = "var(--art-paper,#fff)";
  const sun = "url(#sun" + id + ")";
  const pink = "url(#pink" + id + ")";
  const beam = "url(#beam" + id + ")";
  const moon = (
    <path d="M149 10a17 17 0 1 0 17 23c-15 3-24-11-17-23Z" fill={sun} />
  );
  return (
    <svg viewBox="0 0 200 100" width="100%" fill="none" stroke={ink}
      strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"
      style={{ display: "block", overflow: "visible" }} aria-hidden="true" focusable="false">
      <defs>
        <linearGradient id={"sun" + id} x1="0.2" y1="0" x2="0.85" y2="1">
          <stop stopColor="#ffed99" /><stop offset=".6" stopColor="#ffcf4b" /><stop offset="1" stopColor="#ffa82e" />
        </linearGradient>
        <linearGradient id={"pink" + id} x1=".85" y1="0" x2=".2" y2="1">
          <stop stopColor="#ffe6e8" /><stop offset=".6" stopColor="#ffb5c8" /><stop offset="1" stopColor="#fa91ac" />
        </linearGradient>
        <linearGradient id={"beam" + id} x1=".2" y1="0" x2=".6" y2="1">
          <stop stopColor="#ffd858" stopOpacity=".65" /><stop offset="1" stopColor="#ffe7a2" stopOpacity=".08" />
        </linearGradient>
      </defs>

      {phase === "Morning" ? (
        <g>
          <path d="M18 52c14-2 17-27 44-28 25-2 26 21 49 18 32-3 47 20 29 34-19 15-87 14-116-4-8-6-12-15-6-20Z" fill={pink} stroke="none" opacity=".57" />
          <path d="M27 52a21 21 0 0 1 42 0" fill={sun} />
          <path d="M15 52h60M48 23v-8M34 27l-4-7m-5 16-7-4m44-5 4-7m5 16 6-4M30 59h15m6 0h6M39 65h11" />
          <path d="M18 83h154m6 0h7M25 88h27" />
          <path d="M58 76q4 8 15 8h45q8 0 16-8Z" fill={paper} />
          <path d="M113 48c25-12 25 19-1 19l1-6c14 0 18-15 1-7Z" fill={paper} />
          <path d="M67 42q2 30 15 34h23q12-7 13-34Z" fill={paper} />
          <path d="M72 58q.6 8 10 16h12q-9-8-9-13Z" fill={pink} stroke="none" />
          <ellipse cx="92.5" cy="42" rx="25.5" ry="5.5" fill={paper} />
          <path d="M72 45q18-8 41 0-21 5-41 0Z" fill={ink} stroke="none" />
          <path d="M88 31c4-8-11-9-3-18m13 16c10-8-11-12 0-23m9 26c5-5-1-9 1-12" />
          <path d="M154 65c2-18-3-26-8-32m9 24q4-12 15-15m-16 19q-7-10-18-10" />
          <path d="M153 46c2-13-4-20-15-20q2 15 15 20Z" fill={sun} />
          <path d="M157 52q2-18 22-15-4 13-22 15Z" fill={paper} />
          <path d="M152 59q-5-14-24-11 7 14 24 11Z" fill={pink} />
          <path d="M141 63h27l-4 20h-19Z" fill={paper} />
          <path d="M142 68h25" />
        </g>
      ) : phase === "Evening" ? (
        <g>
          <path d="M40 78C24 49 55 14 81 22c23 8 14 31 43 28 45-6 61 21 41 30Z" stroke="none" fill={pink} opacity=".6" />
          {moon}
          <path d="M119 18v6m-3-3h6m51 0v4m-2-2h4" />
          <path d="m69 42-7 41h111l-72-46Z" fill={beam} stroke="none" />
          <path d="M15 83h170m-69 6h35" />
          <path d="m45 77-18-30 34-26 3 4-30 23 17 28Z" fill={paper} />
          <circle cx="31" cy="48" r="5" fill={sun} />
          <path d="M25 83q1-8 11-8h20q9 0 10 8Z" fill={paper} />
          <path d="m63 27-5-7q0-6 8-6l7 6" fill={paper} />
          <circle cx="89" cy="41" r="8" fill={paper} />
          <path d="M62 52q-6-20 4-29 12-11 28 0l10 12Z" fill={sun} />
          <path d="M69 42q-3-12 6-18m23 26 4 6m2-11 7 2" />
          <path d="m73 79 10-17 43 6 39-7 12 18-44 5h-15Z" fill={pink} />
          <path d="M80 75q22-4 45 6 17-9 45-6l-10-20q-20-2-35 7-16-10-36-7Z" fill={paper} />
          <path d="M125 62v19m-30-19q12 0 22 4m-25 2q12-1 24 4m18-6q8-4 19-4m-20 10q10-5 24-4" strokeWidth="1.4" />
          <path d="m145 57 4 10 3-4 5 1-4-9Z" fill={sun} />
        </g>
      ) : phase === "Night" ? (
        <g>
          <path d="M35 69Q9 44 38 35c18-5 19-22 45-18 24 5 16 30 49 24 26-5 46 12 31 33Z" fill={pink} stroke="none" opacity=".5" />
          {moon}
          <path d="M18 35h51q0-8-11-8C55 10 34 14 33 26q-11-3-15 9Zm111 9h54q-3-10-14-8-9-13-19 1-14-4-21 7Z" fill={paper} />
          <path d="M109 10v6m-3-3h6M91 25v4m-2-2h4m82-11v6m-3-3h6" />
          <path d="M18 82h163m-45 6h20M28 88h9" />
          <path d="M71 79c5-32 26-48 55-44 28 4 41 23 34 38q-7 10-32 9Z" fill={paper} />
          <path d="M113 36q0 12 9 13 9 0 11-11l-8-2Zm25 4q-4 11 5 13c4 1 7-1 9-4Z" fill={sun} stroke="none" />
          <path d="M52 82q-4-8 10-10l34-4q14-12 30-4l11 18Z" fill={paper} />
          <path d="M49 60 52 40l16 10q7-2 14 1l16-11 1 21c4 24-50 27-50-1Z" fill={paper} />
          <path d="m54 54 1-8 7 6Zm33-2 8-6v9Z" fill={pink} stroke="none" />
          <path d="M67 51q6 13 12 0Z" fill={sun} stroke="none" />
          <path d="M59 63q4 5 8 0m14 0q4 5 8 0m-16 4h3l-1.5 2Z" />
          <path d="M55 67 41 64m14 6-13 2m51-5 13-3m-13 6 12 2" strokeWidth="1.4" />
          <path d="M148 61c17 18-36 14-54 12-13-2-14 11-1 12 30 4 75 3 72-18q-1-10-9-11" fill={sun} />
          <path d="M110 75q-2 6 0 11m15-10v10m14-10 2 8" />
        </g>
      ) : (
        <g>
          <path d="M21 71C8 45 36 42 50 42 74 42 76 8 105 13c34 6 13 33 48 37 25 3 28 30 4 33H54c-16 0-27-2-33-12Z" fill={pink} stroke="none" opacity=".82" />
          <path d="M16 83h171m-68 6h32" />
          <path d="m153 60 9-42q1-5 6-4t4 6l-10 42-7 10Z" fill={sun} />
          <path d="m161 23 10 2m-18 35 9 2m-6-3 7-32m-9 39 5 1" />
          <path d="M142 82h26l4-25h-34Z" fill={paper} />
          <path d="m145 62 2 14" />
          <path d="M59 77 46 33q-1-5 4-5h61q5 0 6 5l12 44Z" fill={paper} />
          <path d="M59 77h83q-2 6-10 6H67q-7 0-8-6Z" fill={paper} />
          <path d="M67 78h34m-46-45h55" strokeWidth="1.3" />
          <path d="M79 51q7-7 14 0t-3 11q-9 3-11-11Z" fill={sun} stroke="none" />
          <path d="M40 67c17 0 28-20 14-22-14-2-13 16 6 17 33 3 46-7 62-23 17-16-5-25-10-14-5 13 15 13 24-1" strokeDasharray="3 4" strokeWidth="1.55" />
          <path d="m119 18 40-12-21 30-4-12Z" fill={paper} />
          <path d="m134 24 25-18-29 16-1 10 6-6" fill={sun} />
          <circle cx="39" cy="72" r="11" fill={sun} />
          <path d="M20 72c-4 10 33 5 36-4 1-3-3-4-7-4M36 59c3-10 7-13 14-13" strokeWidth="1.45" />
        </g>
      )}
    </svg>
  );
}
