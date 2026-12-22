"use client";

import { PlaidOauthReturnPage } from "@/components/finance/plaid-oauth-return-page";

/**
 * Compatibility Plaid OAuth callback. Renders the return flow directly so
 * window.location.href remains identical to the registered Plaid redirect_uri.
 */
export default function LegacyKaiPlaidOauthReturnPage() {
  return <PlaidOauthReturnPage routeId="/one/kai/plaid/oauth/return" />;
}
