import { useId } from "react";
import styles from "./calendar-meeting-dialog.module.css";

export function MeetingHeaderIllustration() {
  const id = "meeting" + useId().replace(/[^a-z0-9_-]/gi, "");
  const paint = (name: string) => `url(#${id}-${name})`;
  const ink = "#18314c";
  return (
    <svg
      width="100%"
      viewBox="0 0 540 136"
      xmlns="http://www.w3.org/2000/svg"
      aria-hidden="true"
      focusable="false"
      fill="none"
      strokeLinejoin="round"
      strokeLinecap="round"
      style={{ display: "block", width: "100%", height: "auto" }}
    >
      <defs>
        <linearGradient id={id + "-sky"} x2="0" y2="1">
          <stop stopColor={"var(--md-sky, #daeff2)"} />
          <stop offset=".6" stopColor={"var(--md-glow, #f3faf1)"} />
          <stop offset="1" stopColor={"var(--md-edge, #edf8f4)"} />
        </linearGradient>
        <radialGradient id={id + "-light"}>
          <stop stopColor="#fff0a4" />
          <stop offset="1" stopColor="#ffefba" stopOpacity="0" />
        </radialGradient>
        <linearGradient id={id + "-sun"} x2=".27" y2="1">
          <stop stopColor={"var(--md-gold, #ffe782)"} />
          <stop offset="1" stopColor={"var(--md-gold2, #ffb844)"} />
        </linearGradient>
        <linearGradient id={id + "-bay"} x2="0" y2="1">
          <stop stopColor={"var(--md-sea, #afdfe6)"} />
          <stop offset="1" stopColor={"var(--md-quay, #e4f5f1)"} />
        </linearGradient>
        <linearGradient id={id + "-shore"} x2="0" y2="1">
          <stop stopColor={"var(--md-edge, #edf8f4)"} stopOpacity="0" />
          <stop offset="1" stopColor={"var(--md-edge, #edf8f4)"} />
        </linearGradient>
        <linearGradient id={id+"-nightfall"} x2="0" y2="1">
          <stop offset="0.3" stopColor="#13284b" stopOpacity="0" />
          <stop offset="0.76" stopColor="#122448" stopOpacity=".38" />
        </linearGradient>
      </defs>
      <path fill={paint("sky")} d="M0 0h540v136H0z" />
      <g className={styles.bayLights} fill="#fff6cb">
        {[[22,41],[42,27],[82,16],[109,49],[165,8],[192,27],[257,7],[277,41],[349,24],[384,9],[417,15],[446,47],[521,52]].map(([x,y],i)=><circle key={i} cx={x} cy={y} r={i%3===0?1.5:1} />)}
      </g>
      <ellipse className={styles.bayGlow} cx="363" cy="70" rx="120" ry="85" fill={paint("light")} />
      <circle cx="363" cy="68" r="31" fill={paint("sun")} />
      <g fill="#fff" opacity=".88" className={styles.bayClouds}>
        <path d="M-5 30Q8 23 26 25c13-17 41-21 57 0q17-3 27 5Zm97 5q13-9 28-3 9-2 14 3Z" />
        <path d="M386 49q6-6 17-5c7-11 20-11 25 0q6 0 11 5Z" />
      </g>
      <g stroke={ink} strokeWidth="1.5">
        <path d="M303 37q5 .4 7 4 1-5 7-6m5-10q4-1 7 3 1-5 6-6m-9 24q3 .2 5 3 1-4 5-4" />
      </g>

      {/* Distant headlands and the blue city across the water. */}
      <path fill="#fad4d0" d="M0 61Q44 43 87 66c50 25 51 1 91 2 32 1 52 18 99 21 74 4 108-13 140-21s89 13 123-5v36H0Z" />
      <path fill="#b1d3ed" d="M0 47C85 48 123 89 181 77s78 12 142 14c114 2 116-29 158-24q28 5 59-9v40H0Z" />
      <path fill="#90bfdc" d="M540 68c-56 27-45-2-98 11q-69 16-121 14h219Z" />
      <path fill="#88b9da" d="M0 60Q44 38 96 77q38 14 93 11l81 4H0Z" />
      <path fill="#72a3cc" d="M107 93V78h8v-5h8v9h8v-5h9V66h9v12h5v-6h4v-8h8v19h8V73h9v-7h9v13h9v-6h7v9h8v-4h9v8h9v-3h12v9Z" />
      <path fill="#5687b3" d="M126 92V82h13v-3h9v5h13V71h6V60h6v11h3v15h7v-6h8v-4h6v11h8V76h5v-6h4v16h8v-3h14v9Z" />
      <path stroke="#5687b3" d="M170 62v-9m42 22v-9" />
      <path fill={paint("bay")} d="M0 92h540v44H0Z" />
      <g strokeWidth="1.5">
        <path stroke="#fff3bd" d="M325 94h74m-66 4h38m6 0h7m-39 4h31m-22 5h38m-60 3h14m9 2h16" />
        <path stroke="#fff" d="M199 95h61m-41 4h15m67-2h15m72 11h42m-28 6h-9m-253 3h53m9 0h17m29 6h64" />
        <path stroke="#70adc5" d="M179 102h23m10 6h25m9 0h7m43 8h28m62-16h12m-59 20h15" />
      </g>

      {/* The western quayside. */}
      <path fill="#87c8b7" d="M-5 77q26-16 51 3 9-6 28-2 30 3 61 19l52 8-107 9H-5Z" />
      <g stroke={ink} strokeWidth="1.35">
        <path fill="#428c85" d="M19 94c-14 0-6-45-1-45s12 45 1 45Zm9-2c-6-4-2-31 1-31s9 31-1 31Zm72 0c-8-5-2-32 1-32 3 0 10 32-1 32Z" />
        <path fill="#6eaaea" d="M32 91V65l12-10 13 10v27Z" />
        <path fill="#d6edfc" d="M57 92V65h14v27Z" />
        <path fill="#f8a997" d="m29 66 15-13h14l16 13H57L44 55 33 66Z" />
        <path fill="#fffcef" d="M43 71h5v8h-5Zm17 1h4v8h-4Z" />
        <path fill="#fffdf6" d="M61 96V77l12-10 12 10v19Z" />
        <path fill="#b5cff8" d="M85 77h16v19H85Z" />
        <path fill="#5089e3" d="m58 77 15-12h16l15 12H85L73 68 62 77Z" />
        <path fill={ink} d="M71 95v-8a3 3 0 0 1 6 0v8Zm19-13h3v5h-3Z" />
        <path fill="#639de8" d="M105 98V85l11-8 11 8v13Z" />
        <path fill="#fff6da" d="M127 98V85h12v13Z" />
        <path fill="#315993" d="m103 85 13-10h11l14 10h-14l-11-8-10 8Z" />
        <path fill="#fff" d="M113 88h5v7h-5Z" />
        <path fill="#459687" d="M-6 82q13-7 20 6 10-9 20 2 5-13 19-4 8-1 13 10 15-7 26 0 10-10 24 2 4-5 13 1 9-8 17-5l10 8-162 12Z" />
        <path fill="#cce6dc" d="M-6 107q50-12 88-6l68-2 23 6-37 4-43 1-19 7H-6Z" />
      </g>
      <path fill="#317b75" d="M0 102q14-8 32-4l14 5q13-1 18 6 34 0 49 5L0 120Z" />
      <path stroke={ink} strokeWidth="1.3" d="M114 115h32m-12 4h15" />

      {/* Lighthouse and cypresses on the far side of the bay. */}
      <path fill="#83c4ac" d="M396 100c40-10 57-28 91-16 22-3 29-17 53-12v30Z" />
      <g stroke={ink} strokeWidth="1.35">
        <path fill="#fffdf1" d="m453 95 4-25h11l4 25Z" />
        <path fill="#fd9587" d="m455 83 1-6h13l1 6Z" />
        <path fill="#ffe09a" d="M458 64h9v6h-9Z" />
        <path fill="#466fc5" d="m455 65 7.5-5 7.5 5Z" />
        <path d="M455 70h15m-7.5-6v5" />
        <path fill="#40887b" d="M497 92c-8-6-3-28 0-28s10 28 0 28Zm14-1c-8-7-2-33 2-33 4 1 9 34-2 33Z" />
        <path fill="#519c87" d="M402 100q43-2 48-9 15-6 21 0 12-10 22-1 11-9 19-4 5-7 13-3 8-8 19-6v32Z" />
      </g>
      <path fill="#b4dacc" d="M397 101c48-4 60 0 92-4l51-1v24l-78-12-55-4Z" />
      <path stroke={ink} strokeWidth="1.3" d="M421 105h29m-10 6h37m11 4h32" />

      {/* Small lateen sail below the flight path. */}
      <g stroke={ink} strokeWidth="1.4">
        <path fill="#fffefa" d="M281 103h-20l20-31Z" />
        <path fill="#ffcb65" d="m286 83 10 20h-10Z" />
        <path d="M281 70v37" />
        <path fill="#477cbd" d="m259 107 42-1-8 6h-27Z" />
        <path d="M245 113h16m27 2h13" />
      </g>
      <path className={styles.bayVeil} d="M0 0H540V136H0Z" fill={paint("nightfall")} />
      <path fill={paint("shore")} d="M0 102h540v34H0Z" />

      {/* A continuous loop points toward the fold of the plane. */}
      <path stroke="var(--md-trail, #18314c)" strokeWidth="1.75" strokeDasharray="4 5"
        d="M-5 42C53 7 108 81 154 43c28-24-9-35-13-18-5 23 39 37 86 17" />
      <g stroke={ink} strokeWidth="2">
        <path fill="#fffef9" d="m198 28 89-16-54 27Z" />
        <path fill="#fec45e" d="M233 39v23l54-50Z" />
        <path fill="#345287" d="m233 62 10-22 12 6Z" />
        <path fill="#79b8ff" d="m240 40 47-28-20 49Z" />
        <path stroke="none" fill="#4789e1" d="m242 40 42-25-33 32Z" />
      </g>
    </svg>
  );
}
