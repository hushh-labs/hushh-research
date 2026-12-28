// Infrastructure ports for the Feed For you layout rehearsal. Synthetic
// data only: no auth, vault, network or real Calendar.
export const usePathname = () => "/one/feed";
export const useSearchParams = () => new URLSearchParams();
export const useRouter = () => ({
  push(href: string) { document.body.dataset.lastPush = href; },
  replace() {}, prefetch() {}, back() {},
});
