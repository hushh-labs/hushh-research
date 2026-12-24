// Synthetic data behind the real Vault & Secrets list in the Memory Files home
// layout rehearsal. No vault, network, or real secret: values cannot be opened.
import type { SecretItemSummary } from "../../lib/pkm/secrets-vault-service";
import type { WebsiteLoginSummary } from "../../lib/pkm/website-credential";
import type { WalletCardSummary } from "../../lib/services/wallet-service";

const CREATED = "2026-12-20T00:00:00.000Z";

const LOGINS: WebsiteLoginSummary[] = [
  { id: "login_1", label: "example.test", username: "owner", boundOrigins: ["https://example.test"], revision: 1, updatedAt: CREATED, staySignedInEnabled: false },
  { id: "login_2", label: "a-very-long-synthetic-site-name-that-should-truncate.example.test", username: "owner", boundOrigins: ["https://long.example.test"], revision: 1, updatedAt: CREATED, staySignedInEnabled: false },
];

const SECRETS: SecretItemSummary[] = [
  { id: "sec_1", label: "Synthetic API key", kind: "api_key", patternId: "synthetic", fileTo: "none", offerNoun: null, createdAt: CREATED, filedTo: null },
];

const CARDS: WalletCardSummary[] = [
  { cardId: "card_1", nickname: "Synthetic card", brand: "visa", last4: "0000", expiryMonth: 1, expiryYear: 2030, issuingRegion: "US", createdAt: CREATED },
];

export const SecretsVaultService = {
  listSecrets: async () => SECRETS,
  listWebsiteLogins: async () => LOGINS,
};

export const WalletService = {
  listCardSummaries: async () => CARDS,
  matchesQuery: (card: WalletCardSummary, query: string) => card.nickname.toLowerCase().includes(query.toLowerCase()),
};
