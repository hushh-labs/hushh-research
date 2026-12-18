"use client";
import { useState } from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { AppPageShell, AppPageHeaderRegion, AppPageContentRegion } from "@/components/app-ui/app-page-shell";
import { PageHeader } from "@/components/app-ui/page-sections";
import { Button } from "@hushh/morphy/ui/button";
import { HelperText } from "@/components/app-ui/typography";
import { useAuth } from "@/hooks/use-auth";
import { useVault } from "@/lib/vault/vault-context";
import { VaultUnlockDialog } from "@/components/vault/vault-unlock-dialog";
import { BackgroundDocumentFiles } from "./background-document-files";
import { ExchangeEnvelopeOpenPanel } from "./exchange-envelope-open-panel";
import { HostedDocumentPanel } from "./hosted-document-panel";
import { SecretShareOpenPanel } from "@/components/secrets/secret-share-open-panel";

const SECRET_SHARE_ID_RE = /^(?:secsh_[a-f0-9]{16,48}|cs_[A-Za-z0-9_-]{16,48}|shs_[a-f0-9]{16,48})$/;
const EXCHANGE_ENVELOPE_ID_RE = /^(?:ie_[a-f0-9]{16,48}|env_[a-f0-9]{16,48})$/;

export function HostedDocumentsPage() {
  const query = useSearchParams();
  const background = query.get("delivery") === "background";
  const requestId = query.get("ref") ?? "";
  const secretShareId = query.get("secret") ?? "";
  const exchangeId = query.get("exchange") ?? "";
  const { user } = useAuth();
  const { isVaultUnlocked } = useVault();
  const [unlock, setUnlock] = useState(false);

  const validLegacy = /^[0-9a-f-]{36}$/.test(requestId);
  const validSecret = SECRET_SHARE_ID_RE.test(secretShareId);
  const validExchange = EXCHANGE_ENVELOPE_ID_RE.test(exchangeId);
  const valid = validLegacy || validSecret || validExchange;

  const title = validSecret
    ? "Shared secret"
    : validExchange
      ? "Shared information"
      : "Documents";
  const redirectTarget = validSecret
    ? `/one/documents/open?secret=${encodeURIComponent(secretShareId)}`
    : validExchange
      ? `/one/documents/open?exchange=${encodeURIComponent(exchangeId)}`
      : `/one/documents/open?ref=${requestId}${background ? "&delivery=background" : ""}`;

  return <AppPageShell width="agent" data-one-type-scale="16-14-12">
    <AppPageHeaderRegion><PageHeader title={title} /></AppPageHeaderRegion>
    <AppPageContentRegion>
      {!valid ? (
        <div className="space-y-4">
          <HelperText>
            This protected link is unavailable or has expired.
          </HelperText>
          <div className="flex flex-wrap gap-2">
            <Button asChild>
              <Link href="/one/files">Open Files</Link>
            </Button>
            <Button asChild variant="plain">
              <Link href="/one">Go home</Link>
            </Button>
          </div>
        </div>
      ) : validSecret ? (
        <SecretShareOpenPanel shareId={secretShareId} />
      ) : !user ? <>
        <HelperText>Sign in to the One account this item was shared with.</HelperText>
        <Button asChild><Link href={`/login?redirect=${encodeURIComponent(redirectTarget)}`}>Sign in</Link></Button>
      </> : validExchange ? (
        <ExchangeEnvelopeOpenPanel envelopeId={exchangeId} />
      ) : !isVaultUnlocked ? <>
        <HelperText>Unlock your vault to open this document.</HelperText>
        <Button onClick={() => setUnlock(true)}>Unlock vault</Button>
        <VaultUnlockDialog user={user} open={unlock} onOpenChange={setUnlock} onSuccess={() => setUnlock(false)} title="Unlock protected documents" description="Open approved documents with your current One session." />
      </> : background ? <BackgroundDocumentFiles requestId={requestId} /> : <HostedDocumentPanel requestId={requestId} />}
    </AppPageContentRegion>
  </AppPageShell>;
}
