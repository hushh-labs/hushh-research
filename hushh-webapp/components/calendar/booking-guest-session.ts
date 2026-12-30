// The URL fragment is scrubbed before hydration. Keep one short-lived guest
// capability in this tab only. History receives an opaque entry id, never a
// bearer credential. A bare /calendar/book navigation cannot claim the last link.
const STORAGE = "calendar.guest.v1";
const LIFETIME = 30 * 60_000;

function currentEntry(): string | null {
  const id = window.history.state?.bookingEntry;
  return typeof id === "string" ? id : null;
}

function read(entry: string) {
  const data = JSON.parse(window.sessionStorage.getItem(STORAGE) ?? "null");
  if (!data || data.entry !== entry) return null;
  if (!Number.isFinite(data.until) || data.until <= Date.now()) {
    window.sessionStorage.removeItem(STORAGE);
    return null;
  }
  return typeof data.token === "string" ? data.token : null;
}

function save(entry: string, token: string) {
  const until = Date.now() + LIFETIME;
  window.sessionStorage.setItem(STORAGE, JSON.stringify({ entry, token, until }));
}

export function openGuestLink(incoming: string) {
  const token = incoming.length <= 2048 ? incoming : "";
  if (incoming || window.location.hash) {
    const state = { ...window.history.state };
    delete state.bookingEntry;
    window.history.replaceState(state, "", window.location.pathname);
    if (token) {
      try {
        const entry = window.crypto.randomUUID();
        save(entry, token);
        window.history.replaceState({ ...state, bookingEntry: entry }, "");
        return { token, entry };
      } catch { /* Direct links still work with tab storage disabled. */ }
    }
  } else {
    const entry = currentEntry();
    if (entry) {
      try {
        const restored = read(entry);
        if (restored) return { token: restored, entry };
      } catch { /* Missing or corrupt state is never a reason to open One. */ }
    }
  }
  return { token, entry: null };
}

export function saveGuestReceipt(entry: string | null, token: string) {
  if (!entry || !token || entry !== currentEntry()) return;
  try {
    // Do not extend the deadline on every page refresh.
    const current = read(entry);
    if (current && current !== token) save(entry, token);
  } catch { /* The visible receipt still provides the private link. */ }
}

export function forgetGuestLink(entry: string | null) {
  if (!entry || entry !== currentEntry()) return;
  try {
    if (read(entry)) window.sessionStorage.removeItem(STORAGE);
  } catch { /* Storage may be blocked. */ }
}
