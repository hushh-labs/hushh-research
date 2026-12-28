"use client";

import { useEffect, useState } from "react";
import { SettingsGroup, SettingsRow } from "@/components/app-ui/settings-ui";
import { ScopeTariffEditor, type SharingPriceReviewRequest } from "@/components/consent/scope-tariff-editor";
import { useCommerceSession } from "@/components/consent/use-commerce-session";
import { useAuth } from "@/hooks/use-auth";
import { Switch } from "@/components/ui/switch";
import { Button } from "@/components/ui/button";
import { useVault } from "@/lib/vault/vault-context";
import { PersonalKnowledgeModelService } from "@/lib/services/personal-knowledge-model-service";
import { buildPkmShareBundles } from "@/lib/profile/pkm-memory-tree";
import { sharingPriceTargets } from "@/lib/profile/pkm-sharing-price-review";
import type { DomainManifest } from "@/lib/personal-knowledge-model/manifest";

export type PkmSharingChange = { domain: string; manifest: DomainManifest; scopeHandles: string[]; enabled: boolean };

/** Domain and chat use the same listing controls and exact catalogued tariffs. */
export function PkmDomainSharing({ userId, title, manifest, pendingKey, onChange, proposal, heading = "Sharing and price", onPaymentsNavigate, sectionCounts, onOpenSection }: {
  userId: string; title: string; manifest: DomainManifest; pendingKey: string | null;
  onChange: (change: PkmSharingChange) => Promise<void>; proposal?: SharingPriceReviewRequest;
  heading?: string;
  onPaymentsNavigate?: () => boolean;
  sectionCounts?: ReadonlyMap<string, number>;
  onOpenSection?: (segment: string) => void;
}) {
  const { userId: ownerId, loading, sessionVerificationRequired } = useAuth();
  const { capture } = useCommerceSession(`domain-sharing:${userId}:${manifest.domain}:${manifest.manifest_version}`);
  const { vaultOwnerToken, isVaultUnlocked, tokenExpiresAt } = useVault();
  const valid = Boolean(!loading && !sessionVerificationRequired && ownerId === userId && isVaultUnlocked && vaultOwnerToken &&
    tokenExpiresAt !== null && tokenExpiresAt > Date.now() &&
    (!manifest.user_id || manifest.user_id === userId) && Number.isSafeInteger(manifest.manifest_version) && manifest.manifest_version > 0);
  const warmScopes = valid && typeof PersonalKnowledgeModelService.peekAvailableScopes === "function"
    ? PersonalKnowledgeModelService.peekAvailableScopes(userId)
    : null;
  const [catalog, setCatalog] = useState<ReadonlyArray<Record<string, unknown>>>(() =>
    warmScopes && warmScopes.userId === userId ? (warmScopes.scopeEntries ?? []) : [],
  );
  const [checking, setChecking] = useState(() => !(warmScopes && warmScopes.userId === userId));
  const [failed, setFailed] = useState(false);
  const [retry, setRetry] = useState(0);
  const bundles = buildPkmShareBundles(manifest);
  const targets = sharingPriceTargets(manifest, catalog);
  const sections = bundles.filter(bundle => targets.some(target => target.scopeHandle === bundle.scopeHandle &&
    target.machineScope === `attr.${manifest.domain}.${bundle.topLevelScopePath}.*`));
  const handles = sections.map(section => section.scopeHandle!);
  const canToggleBundle = sections.length > 1 && sections.length === bundles.length;
  const whole = targets.find(target => target.machineScope === `attr.${manifest.domain}.*`);
  const showWholeBundlePrice = Boolean(whole && !failed && (sections.length > 1 || Boolean(proposal)));
  const available = sections.length > 0 && sections.every(section => section.enabled);

  useEffect(() => {
    let active = true;
    const current = capture();
    const cached = valid && typeof PersonalKnowledgeModelService.peekAvailableScopes === "function"
      ? PersonalKnowledgeModelService.peekAvailableScopes(userId)
      : null;
    if (cached && cached.userId === userId) {
      setCatalog(cached.scopeEntries ?? []);
      setChecking(false);
    } else {
      setCatalog([]);
      setChecking(true);
    }
    setFailed(false);
    if (!valid || !vaultOwnerToken) { setChecking(false); return; }
    void PersonalKnowledgeModelService.getAvailableScopes(userId, vaultOwnerToken).then(result => {
      if (!active || !current()) return;
      if (result.userId !== userId) throw new Error("Owner changed.");
      setCatalog(result.scopeEntries ?? []);
    }).catch(() => { if (active && current() && !cached) setFailed(true); })
      .finally(() => { if (active && current()) setChecking(false); });
    return () => { active = false; };
  }, [userId, vaultOwnerToken, valid, manifest.domain, manifest.manifest_version, capture, retry]);

  if (!valid) return null;
  if (!sections.length) return <p role="status" className="text-sm text-muted-foreground">Sharing choices are unavailable for this area.</p>;
  return <section className="min-w-0 max-w-full space-y-3 [&_button]:scroll-mb-[var(--app-scroll-bottom-pad,96px)]" aria-label={`Sharing and price for ${title}`}>
    {!onOpenSection || sectionCounts ? (
      <p data-pkm-body="true" className="text-sm text-muted-foreground">Choose what people can request. Every recipient still needs your approval.</p>
    ) : null}
    <SettingsGroup title={heading} separatorInset>
      {canToggleBundle ? <SettingsRow title={`${title} bundle`} description={available ? "Available to request · Ask first" : sections.some(section => section.enabled) ? "Some sections are private" : "Private"}
        className="min-w-0 [--settings-row-stack-indent:0px]" trailingInteractive stackTrailingOnMobile trailing={<Switch checked={available} disabled={Boolean(pendingKey)}
          aria-label={`Make ${title} bundle available to request`} onCheckedChange={enabled => void onChange({ domain: manifest.domain, manifest, scopeHandles: handles, enabled })} />} /> : null}
      {checking ? <SettingsRow title="Checking bundle price…" /> : showWholeBundlePrice && whole ? <SettingsRow title="Whole bundle price" description="Applies only when someone requests the whole bundle. Section prices stay separate."
        className="min-w-0 [--settings-row-stack-indent:0px]" trailingInteractive stackTrailingOnMobile trailing={<ScopeTariffEditor key={`${userId}:${manifest.manifest_version}:${whole.scopeHandle}`} scopeHandle={whole.scopeHandle}
          machineScope={whole.machineScope} label={`${title} bundle`} showSavedPrice reviewRequest={proposal} onPaymentsNavigate={onPaymentsNavigate} />} /> : null}
      {sections.map(section => {
        const target = targets.find(item => item.scopeHandle === section.scopeHandle && item.machineScope === `attr.${manifest.domain}.${section.topLevelScopePath}.*`)!;
        const count = sectionCounts
          ? sectionCounts.get(section.topLevelScopePath) ?? 0
          : manifest.scope_registry?.find(entry => entry.scope_handle === target.scopeHandle)
              ?.summary_projection?.materialized_leaf_count ?? 0;
        const canDrill = Boolean(onOpenSection && count > 0);
        const posture = section.enabled ? "Available to request · Ask first" : "Private";
        const description = count > 0
          ? `${count} ${count === 1 ? "item" : "items"} · ${posture}`
          : posture;
        return <SettingsRow
          key={target.machineScope}
          title={section.label}
          description={description}
          testId={canDrill ? `memory-group-${section.topLevelScopePath}` : undefined}
          ariaLabel={canDrill ? `Open ${section.label}` : undefined}
          onClick={canDrill ? () => onOpenSection?.(section.topLevelScopePath) : undefined}
          chevron={canDrill}
          className="min-w-0 [--settings-row-stack-indent:0px]"
          trailingInteractive
          stackTrailingOnMobile
          trailing={<div className="flex min-w-0 max-w-full flex-wrap items-center justify-end gap-2">
            <ScopeTariffEditor key={`${userId}:${target.scopeHandle}:${target.machineScope}`} scopeHandle={target.scopeHandle} machineScope={target.machineScope} label={`${title} · ${section.label}`} showSavedPrice onPaymentsNavigate={onPaymentsNavigate} />
            <Switch checked={section.enabled} disabled={Boolean(pendingKey)} aria-label={`${section.enabled ? "Make private" : "Ask before sharing"} ${section.label}`}
              onCheckedChange={enabled => void onChange({ domain: manifest.domain, manifest, scopeHandles: [target.scopeHandle], enabled })} />
          </div>}
        />;
      })}
    </SettingsGroup>
    {failed ? <div role="status" className="text-sm text-muted-foreground">Whole-bundle availability could not be checked. <Button data-pkm-utility="true" variant="link" onClick={() => setRetry(value => value + 1)}>Retry bundle availability</Button></div> : !checking && !showWholeBundlePrice ?
      <p data-pkm-helper="true" className="text-xs text-muted-foreground">Set per-section pricing above. Controls apply only after you approve a request.</p> : null}
  </section>;
}
