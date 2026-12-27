/** Mirrors the primary deck's public DOM contracts. No imports, identity or network. */
export const primaryTabs = {
  chat: "nav-chat",
  dashboard: "nav-one-dashboard",
  connect: "nav-connect",
  feed: "nav-one-feed",
} as const;
export type PrimaryTab = keyof typeof primaryTabs;

export function offlineShell() {
  const tabs = Object.entries(primaryTabs);
  return `<!doctype html><html><head><meta name="viewport" content="width=device-width">
    <style>
      * { box-sizing:border-box }
      body { margin:0; background:#f6f7fa; color:#172033; font:16px system-ui }
      .dark body { background:#14151a; color:#fff }
      header, main, nav { max-width:780px; margin:auto; padding:16px }
      header, nav { display:flex; justify-content:space-between }
      button { padding:10px; min-height:44px; background:#e8e9ee; border:0; border-radius:10px }
      [aria-checked=true],button:active { background:#1356af; color:white }
      article { border-radius:22px; background:#8882; padding:12px }
    </style></head><body>
    <header data-app-top-bar data-testid="top-app-bar-row">
      <button>Menu</button><span>One</span><button>Account</button>
    </header>
    <main>${tabs.map(([id], i) => `<section data-retained-tab-pane="${id}" ${i ? "hidden" : ""}>
      <article data-ui-role="grouped-card"><h1>${id}</h1><button>Details</button></article>
    </section>`).join("")}</main>
    <nav data-app-bottom-nav role="radiogroup">${tabs.map(([id, key], i) =>
      `<button role="radio" aria-checked="${!i}" data-tour-id="${key}">${id}</button>`).join("")}</nav>
    <script>
      const media = matchMedia("(prefers-color-scheme: dark)");
      function paint() { document.documentElement.classList.toggle("dark", media.matches); }
      media.addEventListener("change", paint);
      paint();
      const radios = [...document.querySelectorAll('[role="radio"]')];
      const panes = document.querySelectorAll('[data-retained-tab-pane]');
      radios.forEach((button, index) => button.addEventListener("click", () => {
        radios.forEach(node => node.setAttribute("aria-checked", String(node === button)));
        panes.forEach((node,i) => node.hidden = i !== index);
      }));
    </script></body></html>`;
}
