// Anonymous fixture. No identity, provider or API writes.
export const useAuth = () => ({ user: null, userId: null, loading: false });
export const usePathname = () => location.pathname;
export const useSearchParams = () => new URLSearchParams(location.search);
export const useRouter = () => ({ replace: (url: string) => location.replace(url) });
export const getLiveDeveloperDocs = async () => ({ apiRoot: { version: "v1" }, scopes: [], tools: [], notes: [] });
function unavailable(): never { throw new Error("Unexpected signed-in operation"); }
export const ApiService = {};
export const AuthService = {};
export class DeveloperPortalRequestError extends Error {}
export {
  unavailable as getDeveloperAccess,
  unavailable as getDeveloperOAuthClient,
  unavailable as createOrRotateDeveloperOAuthClient,
  unavailable as enableDeveloperAccess,
  unavailable as rotateDeveloperAccessToken,
  unavailable as updateDeveloperOAuthRedirectUris,
  unavailable as updateDeveloperAccessProfile,
};
