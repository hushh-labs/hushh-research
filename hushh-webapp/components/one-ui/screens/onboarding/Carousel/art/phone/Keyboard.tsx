import s from '../../carousel.module.css';

// The curved keyboard One rides on. Picture only. `blank` adds a white key where the Back key would be.
export function Keyboard({ blank }: { blank: boolean }) {
  return (
    <>
      <svg aria-hidden="true" viewBox="0 -140 460 516" style={{ position: 'absolute', left: '50%', top: '-140px', width: '460px', height: '516px', translate: '-50% 0', display: 'block', pointerEvents: 'none' }}>
        <defs>
          <radialGradient id="cp0bF" gradientUnits="userSpaceOnUse" cx="230" cy="-232" r="478">
            <stop offset="0.95607" stopColor="#faf5ed" />
            <stop offset="0.97803" stopColor="#f3eee4" />
            <stop offset="1.00000" stopColor="#e3d6bc" />
          </radialGradient>
          <radialGradient id="cp0bW" gradientUnits="userSpaceOnUse" cx="230" cy="-228" r="486">
            <stop offset="0.97531" stopColor="#d8c29c" />
            <stop offset="1.00000" stopColor="#c6ae8b" />
          </radialGradient>
          <radialGradient id="cp0sF" gradientUnits="userSpaceOnUse" cx="230" cy="-232" r="478">
            <stop offset="0.95607" stopColor="#e9c88c" />
            <stop offset="0.97803" stopColor="#e3be79" />
            <stop offset="1.00000" stopColor="#d5ab67" />
          </radialGradient>
          <radialGradient id="cp0sW" gradientUnits="userSpaceOnUse" cx="230" cy="-228" r="486">
            <stop offset="0.97531" stopColor="#b8894d" />
            <stop offset="1.00000" stopColor="#9a6f33" />
          </radialGradient>
          <radialGradient id="cp0mF" gradientUnits="userSpaceOnUse" cx="230" cy="-232" r="478">
            <stop offset="0.95607" stopColor="#514e4b" />
            <stop offset="0.97803" stopColor="#353432" />
            <stop offset="1.00000" stopColor="#242324" />
          </radialGradient>
          <radialGradient id="cp0mW" gradientUnits="userSpaceOnUse" cx="230" cy="-228" r="486">
            <stop offset="0.97531" stopColor="#1d1d1f" />
            <stop offset="1.00000" stopColor="#1d1d1f" />
          </radialGradient>
          <radialGradient id="cp0Di" gradientUnits="userSpaceOnUse" cx="230" cy="-232" r="478">
            <stop offset="0.95607" stopColor="#3f2610" stopOpacity="0.13" />
            <stop offset="0.97584" stopColor="#3f2610" stopOpacity="0.03" />
            <stop offset="0.98682" stopColor="#ffffff" stopOpacity="0.05" />
            <stop offset="1.00000" stopColor="#ffffff" stopOpacity="0.42" />
          </radialGradient>
          <radialGradient id="cp0De" gradientUnits="userSpaceOnUse" cx="230" cy="-232" r="478">
            <stop offset="0.95607" stopColor="#3f2610" stopOpacity="0.3" />
            <stop offset="0.97584" stopColor="#3f2610" stopOpacity="0.05" />
            <stop offset="0.98682" stopColor="#ffffff" stopOpacity="0.03" />
            <stop offset="1.00000" stopColor="#ffffff" stopOpacity="0.17" />
          </radialGradient>
          <radialGradient id="cp0E" gradientUnits="userSpaceOnUse" cx="230" cy="-232" r="478">
            <stop offset="0.95607" stopColor="#ffffff" stopOpacity="0.95" />
            <stop offset="0.97144" stopColor="#ffffff" stopOpacity="0.35" />
            <stop offset="1.00000" stopColor="#ffffff" stopOpacity="0.1" />
          </radialGradient>
          <radialGradient id="cp1bF" gradientUnits="userSpaceOnUse" cx="230" cy="-232" r="547">
            <stop offset="0.89945" stopColor="#faf5ed" />
            <stop offset="0.94973" stopColor="#f3eee4" />
            <stop offset="1.00000" stopColor="#e3d6bc" />
          </radialGradient>
          <radialGradient id="cp1bW" gradientUnits="userSpaceOnUse" cx="230" cy="-226.5" r="558">
            <stop offset="0.97312" stopColor="#d8c29c" />
            <stop offset="1.00000" stopColor="#c6ae8b" />
          </radialGradient>
          <radialGradient id="cp1sF" gradientUnits="userSpaceOnUse" cx="230" cy="-232" r="547">
            <stop offset="0.89945" stopColor="#e9c88c" />
            <stop offset="0.94973" stopColor="#e3be79" />
            <stop offset="1.00000" stopColor="#d5ab67" />
          </radialGradient>
          <radialGradient id="cp1sW" gradientUnits="userSpaceOnUse" cx="230" cy="-226.5" r="558">
            <stop offset="0.97312" stopColor="#b8894d" />
            <stop offset="1.00000" stopColor="#9a6f33" />
          </radialGradient>
          <radialGradient id="cp1mF" gradientUnits="userSpaceOnUse" cx="230" cy="-232" r="547">
            <stop offset="0.89945" stopColor="#514e4b" />
            <stop offset="0.94973" stopColor="#353432" />
            <stop offset="1.00000" stopColor="#242324" />
          </radialGradient>
          <radialGradient id="cp1mW" gradientUnits="userSpaceOnUse" cx="230" cy="-226.5" r="558">
            <stop offset="0.97312" stopColor="#1d1d1f" />
            <stop offset="1.00000" stopColor="#1d1d1f" />
          </radialGradient>
          <radialGradient id="cp1Di" gradientUnits="userSpaceOnUse" cx="230" cy="-232" r="547">
            <stop offset="0.89945" stopColor="#3f2610" stopOpacity="0.13" />
            <stop offset="0.94470" stopColor="#3f2610" stopOpacity="0.03" />
            <stop offset="0.96984" stopColor="#ffffff" stopOpacity="0.05" />
            <stop offset="1.00000" stopColor="#ffffff" stopOpacity="0.42" />
          </radialGradient>
          <radialGradient id="cp1De" gradientUnits="userSpaceOnUse" cx="230" cy="-232" r="547">
            <stop offset="0.89945" stopColor="#3f2610" stopOpacity="0.3" />
            <stop offset="0.94470" stopColor="#3f2610" stopOpacity="0.05" />
            <stop offset="0.96984" stopColor="#ffffff" stopOpacity="0.03" />
            <stop offset="1.00000" stopColor="#ffffff" stopOpacity="0.17" />
          </radialGradient>
          <radialGradient id="cp1E" gradientUnits="userSpaceOnUse" cx="230" cy="-232" r="547">
            <stop offset="0.89945" stopColor="#ffffff" stopOpacity="0.95" />
            <stop offset="0.93464" stopColor="#ffffff" stopOpacity="0.35" />
            <stop offset="1.00000" stopColor="#ffffff" stopOpacity="0.1" />
          </radialGradient>
          <radialGradient id="cp2bF" gradientUnits="userSpaceOnUse" cx="230" cy="-232" r="608">
            <stop offset="0.93421" stopColor="#faf5ed" />
            <stop offset="0.96711" stopColor="#f3eee4" />
            <stop offset="1.00000" stopColor="#e3d6bc" />
          </radialGradient>
          <radialGradient id="cp2bW" gradientUnits="userSpaceOnUse" cx="230" cy="-226.5" r="619">
            <stop offset="0.97577" stopColor="#d8c29c" />
            <stop offset="1.00000" stopColor="#c6ae8b" />
          </radialGradient>
          <radialGradient id="cp2Di" gradientUnits="userSpaceOnUse" cx="230" cy="-232" r="608">
            <stop offset="0.93421" stopColor="#3f2610" stopOpacity="0.13" />
            <stop offset="0.96382" stopColor="#3f2610" stopOpacity="0.03" />
            <stop offset="0.98026" stopColor="#ffffff" stopOpacity="0.05" />
            <stop offset="1.00000" stopColor="#ffffff" stopOpacity="0.42" />
          </radialGradient>
          <radialGradient id="cp2De" gradientUnits="userSpaceOnUse" cx="230" cy="-232" r="608">
            <stop offset="0.93421" stopColor="#3f2610" stopOpacity="0.3" />
            <stop offset="0.96382" stopColor="#3f2610" stopOpacity="0.05" />
            <stop offset="0.98026" stopColor="#ffffff" stopOpacity="0.03" />
            <stop offset="1.00000" stopColor="#ffffff" stopOpacity="0.17" />
          </radialGradient>
          <radialGradient id="cp2E" gradientUnits="userSpaceOnUse" cx="230" cy="-232" r="608">
            <stop offset="0.93421" stopColor="#ffffff" stopOpacity="0.95" />
            <stop offset="0.95724" stopColor="#ffffff" stopOpacity="0.35" />
            <stop offset="1.00000" stopColor="#ffffff" stopOpacity="0.1" />
          </radialGradient>
          <radialGradient id="cp3bF" gradientUnits="userSpaceOnUse" cx="230" cy="-232" r="686">
            <stop offset="0.91108" stopColor="#faf5ed" />
            <stop offset="0.95554" stopColor="#f3eee4" />
            <stop offset="1.00000" stopColor="#e3d6bc" />
          </radialGradient>
          <radialGradient id="cp3bW" gradientUnits="userSpaceOnUse" cx="230" cy="-226.5" r="697">
            <stop offset="0.97848" stopColor="#d8c29c" />
            <stop offset="1.00000" stopColor="#c6ae8b" />
          </radialGradient>
          <radialGradient id="cp3Di" gradientUnits="userSpaceOnUse" cx="230" cy="-232" r="686">
            <stop offset="0.91108" stopColor="#3f2610" stopOpacity="0.13" />
            <stop offset="0.95109" stopColor="#3f2610" stopOpacity="0.03" />
            <stop offset="0.97332" stopColor="#ffffff" stopOpacity="0.05" />
            <stop offset="1.00000" stopColor="#ffffff" stopOpacity="0.42" />
          </radialGradient>
          <radialGradient id="cp3De" gradientUnits="userSpaceOnUse" cx="230" cy="-232" r="686">
            <stop offset="0.91108" stopColor="#3f2610" stopOpacity="0.3" />
            <stop offset="0.95109" stopColor="#3f2610" stopOpacity="0.05" />
            <stop offset="0.97332" stopColor="#ffffff" stopOpacity="0.03" />
            <stop offset="1.00000" stopColor="#ffffff" stopOpacity="0.17" />
          </radialGradient>
          <radialGradient id="cp3E" gradientUnits="userSpaceOnUse" cx="230" cy="-232" r="686">
            <stop offset="0.91108" stopColor="#ffffff" stopOpacity="0.95" />
            <stop offset="0.94220" stopColor="#ffffff" stopOpacity="0.35" />
            <stop offset="1.00000" stopColor="#ffffff" stopOpacity="0.1" />
          </radialGradient>
          <radialGradient id="cpBed" gradientUnits="userSpaceOnUse" cx="230" cy="-232" r="686">
            <stop offset="0.65598" stopColor="#eae2d2" />
            <stop offset="0.69726" stopColor="#e4d3b4" />
            <stop offset="1.00000" stopColor="#ddcbab" />
          </radialGradient>
          <radialGradient id="cpLip" gradientUnits="userSpaceOnUse" cx="230" cy="-232" r="466">
            <stop offset="0.96567" stopColor="#3f2610" stopOpacity="0.22" />
            <stop offset="1.00000" stopColor="#3f2610" stopOpacity="0" />
          </radialGradient>
        </defs>
        <path d="M-60 112.1A450 450 0 0 0 520 112.1L520 396L-60 396Z" fill="url(#cpBed)" />
        <path d="M-60 112.1A450 450 0 0 0 520 112.1" transform="translate(0 7)" fill="none" stroke="url(#cpLip)" strokeWidth="16" />
        <path d="M-60 112.1A450 450 0 0 0 520 112.1" fill="none" stroke="#9a7434" strokeWidth="1.5" strokeOpacity=".75" />
        <path d="M-60 112.1A450 450 0 0 0 520 112.1" transform="translate(0 1.6)" fill="none" stroke="#ffffff" strokeWidth="1.2" strokeOpacity=".6" />
        <path d="M328.7 218.1L344.6 216.4L359.4 210.3L363 217.5L366.9 236L347.4 240.4L327.8 244.2L325.1 225.3ZM100.6 210.3L115.4 216.4L131.3 218.1L134.9 225.3L132.2 244.2L112.6 240.4L93.1 236L97 217.5ZM376.2 205L391.8 201.6L405.9 194L409.5 201.1L414.7 219.2L395.8 225.2L376.7 230.7L372.6 212.2ZM54.1 194L68.2 201.6L83.8 205L87.4 212.2L83.3 230.7L64.2 225.2L45.3 219.2L50.5 201.1ZM422 186.9L437.2 181.9L450.3 172.8L453.9 179.9L460.5 197.4L442.3 205L423.8 212.1L418.4 194.1ZM9.7 172.8L22.8 181.9L38 186.9L41.6 194.1L36.2 212.1L17.7 205L-0.5 197.4L6.1 179.9ZM465.7 164L480.2 157.4L492.3 146.9L495.9 154.1L503.6 170.8L486.3 179.9L468.7 188.6L462.1 171.2ZM-32.3 146.9L-20.2 157.4L-5.7 164L-2.1 171.2L-8.7 188.6L-26.3 179.9L-43.6 170.8L-35.9 154.1Z" fill="#3f2610" stroke="#3f2610" strokeWidth="7.7" strokeLinejoin="round" opacity=".26" style={{ filter: 'blur(3.5px)' }} />
        <path d="M328.7 218.1L344.6 216.4L359.4 210.3L362 214.7L365.9 231L347.4 235.4L328.8 239.2L326.1 222.5ZM100.6 210.3L115.4 216.4L131.3 218.1L133.9 222.5L131.2 239.2L112.6 235.4L94.1 231L98 214.7ZM376.2 205L391.8 201.6L405.9 194L408.5 198.4L413.7 214.2L395.8 220.2L377.7 225.7L373.6 209.4ZM54.1 194L68.2 201.6L83.8 205L86.4 209.4L82.3 225.7L64.2 220.2L46.3 214.2L51.5 198.4ZM422 186.9L437.2 181.9L450.3 172.8L452.9 177.2L459.5 192.4L442.3 200L424.8 207.1L419.4 191.3ZM9.7 172.8L22.8 181.9L38 186.9L40.6 191.3L35.2 207.1L17.7 200L0.5 192.4L7.1 177.2ZM465.7 164L480.2 157.4L492.3 146.9L494.9 151.3L502.6 165.8L486.3 174.9L469.7 183.6L463.1 168.4ZM-32.3 146.9L-20.2 157.4L-5.7 164L-3.1 168.4L-9.7 183.6L-26.3 174.9L-42.6 165.8L-34.9 151.3Z" fill="url(#cp0bW)" stroke="url(#cp0bW)" strokeWidth="6.1" strokeLinejoin="round" />
        <path d="M329.5 214A457 457 0 0 0 356.7 207.1Q362 205.5 363.6 210.8L366.5 220.4Q368.1 225.6 362.8 227.2A478 478 0 0 1 333.8 234.6Q328.5 235.7 327.3 230.4L325.3 220.6Q324.1 215.2 329.5 214ZM103.3 207.1A457 457 0 0 0 130.5 214Q135.9 215.2 134.7 220.6L132.7 230.4Q131.5 235.7 126.2 234.6A478 478 0 0 1 97.2 227.2Q91.9 225.6 93.5 220.4L96.4 210.8Q98 205.5 103.3 207.1ZM376.6 200.9A457 457 0 0 0 402.9 191Q408 188.9 410.1 194L414 203.2Q416.1 208.3 411.1 210.4A478 478 0 0 1 383.1 220.8Q377.8 222.6 376.1 217.3L373 207.8Q371.3 202.6 376.6 200.9ZM57.1 191A457 457 0 0 0 83.4 200.9Q88.7 202.6 87 207.8L83.9 217.3Q82.2 222.6 76.9 220.8A478 478 0 0 1 48.9 210.4Q43.9 208.3 46 203.2L49.9 194Q52 188.9 57.1 191ZM421.9 182.7A457 457 0 0 0 447.1 170.2Q451.9 167.5 454.6 172.3L459.4 181.1Q462.1 185.9 457.3 188.5A478 478 0 0 1 430.5 201.9Q425.5 204.2 423.3 199.2L419.2 190Q416.9 185 421.9 182.7ZM12.9 170.2A457 457 0 0 0 38.1 182.7Q43.1 185 40.8 190L36.7 199.2Q34.5 204.2 29.5 201.9A478 478 0 0 1 2.7 188.5Q-2.1 185.9 0.6 181.1L5.4 172.3Q8.1 167.5 12.9 170.2ZM465.1 159.9A457 457 0 0 0 488.7 144.7Q493.3 141.6 496.4 146.1L502.2 154.2Q505.4 158.7 500.8 161.9A478 478 0 0 1 475.7 178Q471 180.8 468.2 176.1L463.1 167.4Q460.4 162.7 465.1 159.9ZM-28.7 144.7A457 457 0 0 0 -5.1 159.9Q-0.4 162.7 -3.1 167.4L-8.2 176.1Q-11 180.8 -15.7 178A478 478 0 0 1 -40.8 161.9Q-45.4 158.7 -42.2 154.2L-36.4 146.1Q-33.3 141.6 -28.7 144.7Z" fill="url(#cp0bF)" stroke="url(#cp0E)" strokeWidth="1.2" />
        <path d="M334.3 216.4A460.4 460.4 0 0 0 353.7 211.5Q359 210 360.5 215.2L361.1 217.2Q362.6 222.5 357.3 224A473.4 473.4 0 0 1 337.1 229.1Q331.7 230.4 330.5 225L330.1 223Q328.9 217.6 334.3 216.4ZM106.3 211.5A460.4 460.4 0 0 0 125.7 216.4Q131.1 217.6 129.9 223L129.5 225Q128.3 230.4 122.9 229.1A473.4 473.4 0 0 1 102.7 224Q97.4 222.5 98.9 217.2L99.5 215.2Q101 210 106.3 211.5ZM381.6 202.7A460.4 460.4 0 0 0 400.3 195.7Q405.4 193.7 407.5 198.8L408.3 200.6Q410.4 205.7 405.3 207.8A473.4 473.4 0 0 1 385.7 215.1Q380.5 216.8 378.8 211.6L378.1 209.7Q376.4 204.5 381.6 202.7ZM59.7 195.7A460.4 460.4 0 0 0 78.4 202.7Q83.6 204.5 81.9 209.7L81.2 211.6Q79.5 216.8 74.3 215.1A473.4 473.4 0 0 1 54.7 207.8Q49.6 205.7 51.7 200.6L52.5 198.8Q54.6 193.7 59.7 195.7ZM427.1 184.1A460.4 460.4 0 0 0 445 175.1Q449.9 172.5 452.5 177.3L453.4 179.1Q456.1 183.9 451.2 186.5A473.4 473.4 0 0 1 432.5 195.9Q427.6 198.2 425.3 193.2L424.4 191.4Q422.1 186.4 427.1 184.1ZM15 175.1A460.4 460.4 0 0 0 32.9 184.1Q37.9 186.4 35.6 191.4L34.7 193.2Q32.4 198.2 27.5 195.9A473.4 473.4 0 0 1 8.8 186.5Q3.9 183.9 6.6 179.1L7.5 177.3Q10.1 172.5 15 175.1ZM470.4 160.7A460.4 460.4 0 0 0 487.2 149.8Q491.8 146.7 494.9 151.3L496.1 152.9Q499.2 157.4 494.6 160.5A473.4 473.4 0 0 1 477.1 171.8Q472.4 174.7 469.5 169.9L468.5 168.2Q465.7 163.5 470.4 160.7ZM-27.2 149.8A460.4 460.4 0 0 0 -10.4 160.7Q-5.7 163.5 -8.5 168.2L-9.5 169.9Q-12.4 174.7 -17.1 171.8A473.4 473.4 0 0 1 -34.6 160.5Q-39.2 157.4 -36.1 152.9L-34.9 151.3Q-31.8 146.7 -27.2 149.8Z" fill="url(#cp0Di)" />
        <path d={(blank ? 'M60.5 235.1L71.9 241.2L84 245.1L96.2 248.6L108.6 251.9L121 254.8L133.8 255.5L138.4 264.3L130.2 316L111.9 313.1L98.2 309.8L84.7 306.3L71.2 302.3L57.8 298L40 293.4L55.9 243.9Z' : '') + 'M418.5 227.7L445.5 218L470 203.1L474.6 211.9L496.9 258.4L464.1 272.9L430.6 285.8L413.9 236.5ZM-10 203.1L14.5 218L41.5 227.7L46.1 236.5L29.4 285.8L-4.1 272.9L-36.9 258.4L-14.6 211.9Z'} fill="#3f2610" stroke="#3f2610" strokeWidth="9.8" strokeLinejoin="round" opacity=".26" style={{ filter: 'blur(3.5px)' }} />
        <path d={(blank ? 'M60.5 235.1L71.9 241.2L84 245.1L96.2 248.6L108.6 251.9L121 254.8L133.8 255.5L137.4 261.6L129.2 311L111.9 308.1L98.2 304.8L84.7 301.3L71.2 297.3L57.8 293L41 288.4L56.9 241.2Z' : '') + 'M418.5 227.7L445.5 218L470 203.1L473.6 209.2L495.9 253.4L464.1 267.9L431.6 280.8L414.9 233.8ZM-10 203.1L14.5 218L41.5 227.7L45.1 233.8L28.4 280.8L-4.1 267.9L-35.9 253.4L-13.6 209.2Z'} fill="url(#cp1bW)" stroke="url(#cp1bW)" strokeWidth="7.7" strokeLinejoin="round" />
        <path d={(blank ? 'M64.2 231.2A492 492 0 0 0 132.7 250.3Q139.6 251.6 138.3 258.5L130.8 298.8Q129.5 305.7 122.6 304.4A547 547 0 0 1 44.9 282.7Q38.3 280.3 40.8 273.8L55.1 235.4Q57.6 228.8 64.2 231.2Z' : '') + 'M418.6 222.4A492 492 0 0 0 465.8 199.8Q471.9 196.4 475.3 202.5L495.5 238.2Q498.9 244.3 492.8 247.7A547 547 0 0 1 439 273.5Q432.5 276.1 429.9 269.6L414.7 231.5Q412.1 225 418.6 222.4ZM-5.8 199.8A492 492 0 0 0 41.4 222.4Q47.9 225 45.3 231.5L30.1 269.6Q27.5 276.1 21 273.5A547 547 0 0 1 -32.8 247.7Q-38.9 244.3 -35.5 238.2L-15.3 202.5Q-11.9 196.4 -5.8 199.8Z'} fill="url(#cp1bF)" stroke="url(#cp1E)" strokeWidth="1.2" />
        <path d={(blank ? 'M66.8 235.7A495.4 495.4 0 0 0 128.1 252.8Q135 254.2 133.7 261.1L127.3 293.5Q126 300.3 119.1 299A542.4 542.4 0 0 1 50.7 279.9Q44.1 277.6 46.5 271L57.8 240Q60.2 233.4 66.8 235.7Z' : '') + 'M423.6 224A495.4 495.4 0 0 0 463.9 204.7Q470 201.4 473.4 207.5L489.4 236.4Q492.8 242.5 486.6 245.9A542.4 542.4 0 0 1 441.4 267.5Q434.9 270.2 432.3 263.7L419.8 233.2Q417.1 226.7 423.6 224ZM-3.9 204.7A495.4 495.4 0 0 0 36.4 224Q42.9 226.7 40.2 233.2L27.7 263.7Q25.1 270.2 18.6 267.5A542.4 542.4 0 0 1 -26.6 245.9Q-32.8 242.5 -29.4 236.4L-13.4 207.5Q-10 201.4 -3.9 204.7Z'} fill="url(#cp1Di)" />
        <path d="M166.9 337.4L187.7 341.3L208.8 342.5L230 342.9L251.2 342.5L272.3 341.3L293.1 337.4L297.7 346.2L301.4 383.4L274.6 385.4L252.3 386.7L230 387.1L207.7 386.7L185.4 385.4L158.6 383.4L162.3 346.2ZM314.5 334.6L351.3 330L386.7 319L391.3 327.8L399.9 364L357.2 373.5L314 380.5L309.9 343.4ZM73.3 319L108.7 330L145.5 334.6L150.1 343.4L146 380.5L102.8 373.5L60.1 364L68.7 327.8ZM407.4 312.8L440.1 303.1L470.7 287.9L475.3 296.7L488.3 331.2L450.4 345.4L411.8 357.6L402.8 321.6ZM-10.7 287.9L19.9 303.1L52.6 312.8L57.2 321.6L48.2 357.6L9.6 345.4L-28.3 331.2L-15.3 296.7Z" fill="#3f2610" stroke="#3f2610" strokeWidth="9.8" strokeLinejoin="round" opacity=".26" style={{ filter: 'blur(3.5px)' }} />
        <path d="M166.9 337.4L187.7 341.3L208.8 342.5L230 342.9L251.2 342.5L272.3 341.3L293.1 337.4L296.7 343.5L300.4 378.4L274.6 380.4L252.3 381.7L230 382.1L207.7 381.7L185.4 380.4L159.6 378.4L163.3 343.5ZM314.5 334.6L351.3 330L386.7 319L390.3 325.1L398.9 359L357.2 368.5L315 375.5L310.9 340.7ZM73.3 319L108.7 330L145.5 334.6L149.1 340.7L145 375.5L102.8 368.5L61.1 359L69.7 325.1ZM407.4 312.8L440.1 303.1L470.7 287.9L474.3 293.9L487.3 326.2L450.4 340.4L412.8 352.6L403.8 318.8ZM-10.7 287.9L19.9 303.1L52.6 312.8L56.2 318.8L47.2 352.6L9.6 340.4L-27.3 326.2L-14.3 293.9Z" fill="url(#cp2bW)" stroke="url(#cp2bW)" strokeWidth="7.7" strokeLinejoin="round" />
        <path d="M169.5 332.8A568 568 0 0 0 290.5 332.8Q297.5 332 298.3 338.9L301.4 364.7Q302.2 371.7 295.3 372.5A608 608 0 0 1 164.7 372.5Q157.8 371.7 158.6 364.7L161.7 338.9Q162.5 332 169.5 332.8ZM315.9 329.5A568 568 0 0 0 383.4 314.9Q390.1 313 392.1 319.7L399.4 344.6Q401.4 351.4 394.6 353.3A608 608 0 0 1 321.4 369.1Q314.5 370.1 313.5 363.2L309.9 337.4Q309 330.5 315.9 329.5ZM76.6 314.9A568 568 0 0 0 144.1 329.5Q151 330.5 150.1 337.4L146.5 363.2Q145.5 370.1 138.6 369.1A608 608 0 0 1 65.4 353.3Q58.6 351.4 60.6 344.6L67.9 319.7Q69.9 313 76.6 314.9ZM407.8 307.4A568 568 0 0 0 466.7 284.3Q473.1 281.4 476 287.7L487.2 311.2Q490.2 317.5 483.8 320.5A608 608 0 0 1 419.9 345.6Q413.2 347.7 411.1 341.1L403.3 316.3Q401.2 309.6 407.8 307.4ZM-6.7 284.3A568 568 0 0 0 52.2 307.4Q58.8 309.6 56.7 316.3L48.9 341.1Q46.8 347.7 40.1 345.6A608 608 0 0 1 -23.8 320.5Q-30.2 317.5 -27.2 311.2L-16 287.7Q-13.1 281.4 -6.7 284.3Z" fill="url(#cp2bF)" stroke="url(#cp2E)" strokeWidth="1.2" />
        <path d="M173.2 336.6A571.4 571.4 0 0 0 286.8 336.6Q293.8 335.8 294.5 342.8L296.6 360.7Q297.3 367.6 290.4 368.4A603.4 603.4 0 0 1 169.6 368.4Q162.7 367.6 163.4 360.7L165.5 342.8Q166.2 335.8 173.2 336.6ZM320.4 332.2A571.4 571.4 0 0 0 380.3 319.3Q387.1 317.4 389 324.1L394 341.4Q395.9 348.2 389.1 350A603.4 603.4 0 0 1 325.1 363.9Q318.2 364.9 317.2 358L314.5 340.2Q313.5 333.3 320.4 332.2ZM79.7 319.3A571.4 571.4 0 0 0 139.6 332.2Q146.5 333.3 145.5 340.2L142.8 358Q141.8 364.9 134.9 363.9A603.4 603.4 0 0 1 70.9 350Q64.1 348.2 66 341.4L71 324.1Q72.9 317.4 79.7 319.3ZM412.8 309.4A571.4 571.4 0 0 0 464.4 289.1Q470.8 286.2 473.7 292.5L481.3 308.9Q484.3 315.2 477.9 318.1A603.4 603.4 0 0 1 422.6 339.8Q416 342 413.8 335.4L408.3 318.2Q406.1 311.6 412.8 309.4ZM-4.4 289.1A571.4 571.4 0 0 0 47.2 309.4Q53.9 311.6 51.7 318.2L46.2 335.4Q44 342 37.4 339.8A603.4 603.4 0 0 1 -17.9 318.1Q-24.3 315.2 -21.3 308.9L-13.7 292.5Q-10.8 286.2 -4.4 289.1Z" fill="url(#cp2Di)" />
        <path d="M153.4 393.2L178.7 397.8L204.3 399.4L230 399.9L255.7 399.4L281.3 397.8L306.6 393.2L311.2 402L317.8 460L285.6 462.8L257.8 464.5L230 465.1L202.2 464.5L174.4 462.8L142.2 460L148.8 402ZM328.7 390.1L344.8 389.4L360.5 386.3L376.2 382.8L391.7 378.9L407.1 374.6L421.8 368L426.4 376.8L442.5 432.6L421.2 437.7L404.4 442.4L387.5 446.6L370.5 450.4L353.4 453.8L331.7 456.8L324.1 398.9ZM38.2 368L52.9 374.6L68.3 378.9L83.8 382.8L99.5 386.3L115.2 389.4L131.3 390.1L135.9 398.9L128.3 456.8L106.6 453.8L89.5 450.4L72.5 446.6L55.6 442.4L38.8 437.7L17.5 432.6L33.6 376.8ZM443 360.8L455.7 358.2L467.6 353.5L479.4 348.6L491.2 343.4L502.8 338L513.4 330.6L518 339.4L541.4 392.1L524.3 398.2L511.6 404.1L498.9 409.8L486 415.2L473 420.3L455.3 425.1L438.4 369.6ZM-53.4 330.6L-42.8 338L-31.2 343.4L-19.4 348.6L-7.6 353.5L4.3 358.2L17 360.8L21.6 369.6L4.7 425.1L-13 420.3L-26 415.2L-38.9 409.8L-51.6 404.1L-64.3 398.2L-81.4 392.1L-58 339.4Z" fill="#3f2610" stroke="#3f2610" strokeWidth="9.8" strokeLinejoin="round" opacity=".26" style={{ filter: 'blur(3.5px)' }} />
        <path d="M153.4 393.2L178.7 397.8L204.3 399.4L230 399.9L255.7 399.4L281.3 397.8L306.6 393.2L310.2 399.3L316.8 455L285.6 457.8L257.8 459.5L230 460.1L202.2 459.5L174.4 457.8L143.2 455L149.8 399.3ZM328.7 390.1L344.8 389.4L360.5 386.3L376.2 382.8L391.7 378.9L407.1 374.6L421.8 368L425.4 374L441.5 427.6L421.2 432.7L404.4 437.4L387.5 441.6L370.5 445.4L353.4 448.8L332.7 451.8L325.1 396.2ZM38.2 368L52.9 374.6L68.3 378.9L83.8 382.8L99.5 386.3L115.2 389.4L131.3 390.1L134.9 396.2L127.3 451.8L106.6 448.8L89.5 445.4L72.5 441.6L55.6 437.4L38.8 432.7L18.5 427.6L34.6 374ZM443 360.8L455.7 358.2L467.6 353.5L479.4 348.6L491.2 343.4L502.8 338L513.4 330.6L517 336.6L540.4 387.1L524.3 393.2L511.6 399.1L498.9 404.8L486 410.2L473 415.3L456.3 420.1L439.4 366.8ZM-53.4 330.6L-42.8 338L-31.2 343.4L-19.4 348.6L-7.6 353.5L4.3 358.2L17 360.8L20.6 366.8L3.7 420.1L-13 415.3L-26 410.2L-38.9 404.8L-51.6 399.1L-64.3 393.2L-80.4 387.1L-57 336.6Z" fill="url(#cp3bW)" stroke="url(#cp3bW)" strokeWidth="7.7" strokeLinejoin="round" />
        <path d="M156.1 388.6A625 625 0 0 0 303.9 388.6Q310.8 387.8 311.7 394.7L317.8 441.3Q318.7 448.2 311.8 449.1A686 686 0 0 1 148.2 449.1Q141.3 448.2 142.2 441.3L148.3 394.7Q149.2 387.8 156.1 388.6ZM330 384.9A625 625 0 0 0 418.3 363.9Q425 361.8 427.2 368.4L441.9 413.1Q444 419.8 437.4 421.9A686 686 0 0 1 339.1 445.3Q332.2 446.3 331.1 439.4L324.1 393Q323.1 386 330 384.9ZM41.7 363.9A625 625 0 0 0 130 384.9Q136.9 386 135.9 393L128.9 439.4Q127.8 446.3 120.9 445.3A686 686 0 0 1 22.6 421.9Q16 419.8 18.1 413.1L32.8 368.4Q35 361.8 41.7 363.9ZM443.3 355.5A625 625 0 0 0 509.3 327.1Q515.5 324 518.7 330.2L540.2 372Q543.4 378.2 537.2 381.4A686 686 0 0 1 463.5 413Q456.9 415.4 454.6 408.8L439.1 364.4Q436.7 357.8 443.3 355.5ZM-49.3 327.1A625 625 0 0 0 16.7 355.5Q23.3 357.8 20.9 364.4L5.4 408.8Q3.1 415.4 -3.5 413A686 686 0 0 1 -77.2 381.4Q-83.4 378.2 -80.2 372L-58.7 330.2Q-55.5 324 -49.3 327.1Z" fill="url(#cp3bF)" stroke="url(#cp3E)" strokeWidth="1.2" />
        <path d="M159.7 392.5A628.4 628.4 0 0 0 300.3 392.5Q307.2 391.6 308.1 398.6L312.9 437.3Q313.7 444.2 306.8 445.1A681.4 681.4 0 0 1 153.2 445.1Q146.3 444.2 147.1 437.3L151.9 398.6Q152.8 391.6 159.7 392.5ZM334.5 387.6A628.4 628.4 0 0 0 415.5 368.4Q422.2 366.3 424.3 373L436.3 410.1Q438.4 416.8 431.7 418.9A681.4 681.4 0 0 1 342.8 440Q335.9 441.1 334.8 434.2L328.7 395.7Q327.6 388.8 334.5 387.6ZM44.5 368.4A628.4 628.4 0 0 0 125.5 387.6Q132.4 388.8 131.3 395.7L125.2 434.2Q124.1 441.1 117.2 440A681.4 681.4 0 0 1 28.3 418.9Q21.6 416.8 23.7 410.1L35.7 373Q37.8 366.3 44.5 368.4ZM448.3 357.3A628.4 628.4 0 0 0 507.2 332Q513.5 328.8 516.6 335.1L534.2 369.9Q537.4 376.2 531.1 379.3A681.4 681.4 0 0 1 466.2 407.2Q459.6 409.6 457.2 403L444.1 366.3Q441.7 359.7 448.3 357.3ZM-47.2 332A628.4 628.4 0 0 0 11.7 357.3Q18.3 359.7 15.9 366.3L2.8 403Q0.4 409.6 -6.2 407.2A681.4 681.4 0 0 1 -71.1 379.3Q-77.4 376.2 -74.2 369.9L-56.6 335.1Q-53.5 328.8 -47.2 332Z" fill="url(#cp3Di)" />
      </svg>
      <div className={s.grain} aria-hidden="true" style={{ position: 'absolute', left: '50%', top: '-140px', width: '460px', height: '516px', translate: '-50% 0', clipPath: "path('M-60 252.1A450 450 0 0 0 520 252.1L520 536L-60 536Z')", opacity: '.26', mixBlendMode: 'multiply', pointerEvents: 'none' }} />
    </>
  );
}
