import Image from "next/image";

import styles from "./phone-verification-scene.module.css";

const PhoneIcon = () => (
  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <rect x="6.8" y="2.8" width="10.4" height="18.5" rx="2.4" />
    <path d="M10.5 18.1h3" />
  </svg>
);

const MessageIcon = () => (
  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M4 5.5h16v11.2H9l-4.3 3.1V16.7H4z" />
    <path d="M8 9.6h8M8 13h5" />
  </svg>
);

const ShieldIcon = () => (
  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M12 2.7l7.2 3v5.9c0 4.7-3.2 8.6-7.2 10-4-1.4-7.2-5.3-7.2-10V5.7z" />
    <path d="m8.7 11.9 2.1 2.1 4.5-4.5" />
  </svg>
);

export function PhoneVerificationScene({ step }: { step: "phone" | "code" | "conflict" | "delete" }) {
  const code = step === "code";
  const conflict = step === "conflict" || step === "delete";

  return (
    <div className={styles.visual} aria-hidden="true" data-phone-scene={step}>
      <div className={styles.artboard}>
        <svg className={styles.shapes} viewBox="0 0 440 370" fill="none" xmlns="http://www.w3.org/2000/svg">
          <path d="M48 119C47 94 63 74 88 72L205 67C225 66 241 81 241 102L237 228C236 247 218 263 198 263H89C65 263 50 247 49 224L48 119Z" fill="#F7B5D5" />
          <path d="M257 58C272 43 293 46 303 61C320 53 337 60 340 78C360 79 369 95 361 111C375 127 369 145 349 149C346 169 326 176 311 166C293 180 276 171 272 156C253 155 244 139 254 124C242 107 246 91 259 84C254 77 255 68 257 58Z" fill="#FFDE72" />
          <path d="M78 229C89 212 107 211 121 223C137 214 155 220 161 235C183 234 193 250 185 264C200 279 187 294 170 294C162 310 143 312 132 300C109 311 96 303 92 284C71 281 66 260 78 249Z" fill="#B8CFFF" />
          <path d="M310 241c25-14 47-8 55 12l21 51-67 25-25-62c-5-12 3-21 16-26Z" fill="#FF715D" />
          <path d="M71 75 65 61M89 73V57M106 76l7-13M360 185c12-6 21-6 30 0m-27 9c15-1 24 3 29 9" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" />
          <circle cx="374" cy="105" r="3.4" fill="var(--app-accent)" />
          <circle cx="76" cy="308" r="3.5" fill="#FF715D" />
        </svg>
        <Image
          src={code || conflict ? "/onboarding/mentor-v72/answering-poster.png" : "/onboarding/mentor-v72/connected-poster.png"}
          alt=""
          width={512}
          height={512}
          priority
          className={`${styles.mascot} ${code || conflict ? styles.codeMascot : ""}`}
          draggable={false}
        />
        {conflict ? <svg data-phone-conflict-art={step} className={styles.conflictMessage} viewBox="0 0 120 106" fill="none" aria-hidden="true">
          <path d="M14 7h91a9 9 0 0 1 9 9v32a9 9 0 0 1-9 9H42L25 70V57H14a9 9 0 0 1-9-9V16a9 9 0 0 1 9-9Z" fill="var(--phone-bg)" stroke="currentColor" strokeOpacity=".4" strokeWidth="1.5" />
          {step === "delete" ? <>
            <path d="M60 14 77 45H43L60 14Z" stroke="var(--app-destructive)" strokeWidth="3" strokeLinejoin="round" />
            <path d="M60 25v9M60 39.5v.2" stroke="var(--app-destructive)" strokeWidth="3" strokeLinecap="round" />
          </> : <path d="M54 24h-9a8 8 0 0 0 0 16h9M66 24h9a8 8 0 0 1 0 16h-9M52 32h16" stroke="currentColor" strokeWidth="3.4" strokeLinecap="round" />}
          <path d="M58 85c12-7 23-7 33 0M62 96c14-3 25 0 32 8" stroke="var(--phone-text)" strokeWidth="2.5" strokeLinecap="round" />
        </svg> : null}
        {conflict ? null : code ? (
          <>
            <div className={`${styles.sticker} ${styles.topSticker}`}><span className={`${styles.icon} ${styles.blue}`}><MessageIcon /></span>One-time code</div>
            <div className={styles.codeDots}><i /><i /><i /><i /><i /><i /></div>
            <div className={`${styles.sticker} ${styles.bottomSticker}`}><span className={`${styles.icon} ${styles.mint}`}><ShieldIcon /></span>Only for you</div>
          </>
        ) : (
          <>
            <div className={`${styles.sticker} ${styles.topSticker}`}><span className={`${styles.icon} ${styles.blue}`}><PhoneIcon /></span>Your number</div>
            <div className={`${styles.sticker} ${styles.bottomSticker}`}><span className={`${styles.icon} ${styles.pink}`}><MessageIcon /></span>One-time code</div>
          </>
        )}
      </div>
    </div>
  );
}
