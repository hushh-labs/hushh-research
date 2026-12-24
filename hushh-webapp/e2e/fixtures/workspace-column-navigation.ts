/** `next/navigation` for the column fixture: the route under test comes from <html data-path>. */
const params = new URLSearchParams();
const router = { push() {}, replace() {}, prefetch() {}, back() {} };
export const usePathname = () => document.documentElement.dataset.path ?? "/one";
export const useSearchParams = () => params;
export const useRouter = () => router;
