import { useState } from "react";
import { createRoot } from "react-dom/client";
import { AppPageShell } from "@/components/app-ui/app-page-shell";
import { ShellActionSurface } from "@/components/app-ui/shell-action-surface";
import { ConsentHistoryTrails } from "@/components/consent/consent-history-trails";
import { ConsentScopeNestedList } from "@/components/consent/consent-scope-nested-list";
import { PersonProfileHero, PersonProfileTaskContent, PersonProfileEmptyState } from "@/components/connections/person-profile-hero";
import { PersonInformationRequestDialog } from "@/components/connections/person-information-request-dialog";
import { FileText, MessageCircle, ShieldCheck, CreditCard, Share2, Settings, ChevronRight, ChevronDown, LockKeyhole, Mail, Phone } from "@/components/icons";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Button } from "@hushh/morphy/ui/button";
import type { ConsentScopeItem } from "@/lib/consent/consent-scope-items";
import type { RequestablePersonScope } from "@/lib/services/person-profile-service";
import styles from "@/components/connections/person-profile-page.module.css";

// Production presentation primitives and catalog, with synthetic public details.
// Authority and service lifetimes belong to the component tests. The review uses
// its production presentation with a synthetic acknowledgement only.
const items: ConsentScopeItem[] = ["Professional", "Financial", "Location", "Interests", "Personal", "Education", "Contact"].flatMap((label) => [{
  id: `synthetic-${label}`, label: `${label} details`, domainKey: label.toLowerCase(),
  domainLabel: label, pathSegments: ["details"], searchText: `${label} details`.toLowerCase(),
}, {
  id: `synthetic-${label}-summary`, label: `${label} summary`, domainKey: label.toLowerCase(),
  domainLabel: label, pathSegments: ["summary"], searchText: `${label} summary`.toLowerCase(),
}]);
const reviewScope: RequestablePersonScope = {
  scopeRef: "synthetic-wallet-summary",
  label: "Wallet summary with a long unbroken reference 123456789012345678901234567890",
  description: null, domain: "wallet", sensitivity: "VerySensitiveClassificationLabel", wildcard: true,
};

function Fixture() {
  const [selectedIds, setSelectedIds] = useState<ReadonlySet<string>>(new Set());
  const [reviewOpen, setReviewOpen] = useState(false);
  const [purpose, setPurpose] = useState("");
  const [durationHours, setDurationHours] = useState(168);
  const [sent, setSent] = useState(false);
  return <AppPageShell width="agent" fitContent>
    <div className={styles.page} data-profile-fixture>
      <PersonProfileHero
        profile={{ displayName: "Aarav Sharma", verifiedRole: "Verified professional" }}
        status={<DropdownMenu>
          <DropdownMenuTrigger asChild>
            <ShellActionSurface variant="pill" className={styles.connectionMenu} data-profile-role="action" aria-label="Connected, connection options" data-id="connected">
              Connected
              <ChevronDown className="h-3 w-3" aria-hidden="true" />
            </ShellActionSurface>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuItem variant="destructive">Remove connection</DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>}
        contacts={<><a href="mailto:aarav@example.test"><Mail aria-hidden="true" /><span dir="auto">aarav@example.test</span></a><a href="tel:+14155550100"><Phone aria-hidden="true" /><span dir="auto">+14155550100</span></a></>}
        primaryActions={<>
          <Button size="standard" variant="blue-gradient" effect="fill" className="min-h-11" aria-label="Browse available information" data-id="request">
            <FileText className="h-5 w-5" aria-hidden="true" />Browse
          </Button>
          <Button size="compact" variant="none" effect="fade" className={styles.share} aria-label="Share profile" data-id="share">
            <span className="inline-flex items-center gap-2"><Share2 className="h-5 w-5" aria-hidden="true" /><span>Share</span></span>
          </Button>
        </>}
        tasks={<>{[
          { id: "request-files", label: "Request files", Icon: FileText, tone: "blue" as const },
          { id: "ask-about-files", label: "Ask about files", Icon: MessageCircle, tone: "pink" as const },
          { id: "request-scope", label: "Request scope", Icon: ShieldCheck, tone: "lilac" as const },
          { id: "request-cards", label: "Request cards", Icon: CreditCard, tone: "amber" as const },
        ].map(({ id, ...content }) => <Button key={id} variant="none" effect="fade" data-id={id}><PersonProfileTaskContent {...content} /></Button>)}</>}
        footer={<Button size="compact" variant="none" effect="fade" className={styles.manage} data-id="manage"><Settings aria-hidden="true" /><span>Manage access</span><ChevronRight aria-hidden="true" /></Button>}
      />
      <section className={styles.section}><h2 className={styles.heading}>Shared with you</h2><PersonProfileEmptyState icon={<LockKeyhole />} label="Nothing shared yet" /></section>
      <section className={`${styles.section} ${styles.available}`}><h2 className={styles.heading}>Available to request</h2>
        <ConsentScopeNestedList items={items} searchPlaceholder="Search categories" showDomainFilter categorySelectionInDetail rootLabel="All" selection={{ selectedIds, onToggleMany: (ids, select) => setSelectedIds((current) => {
          const next = new Set(current); ids.forEach((id) => select ? next.add(id) : next.delete(id)); return next;
        }) }} />
      </section>
      <section className={`${styles.section} ${styles.history}`}><h2 className={styles.heading}>Request history</h2>
        <PersonProfileEmptyState icon={<FileText />} label="No requests yet" />
        <ConsentHistoryTrails
          embedded
          items={[
            {
              key: "fixture-request-1",
              eyebrow: "Request 1",
              title: "Professional details",
              subtitle: "For an introduction",
              statusLabel: "Waiting",
              statusTone: "pending",
              actions: (
                <>
                  <Button data-consent-role="compact-action" size="compact" variant="none" effect="fade">Details</Button>
                  <Button data-consent-role="compact-action" size="compact" variant="none" effect="fade">Withdraw request</Button>
                </>
              ),
              events: [
                {
                  key: "fixture-request-1:requested",
                  label: "Requested",
                  detail: "For 7 days",
                  tone: "pending",
                },
              ],
            },
          ]}
          footer={
            <div className={styles.pagination}>
              <Button size="compact" variant="none" effect="fade">Previous</Button>
              <span className="text-muted-foreground">1 of 2</span>
              <Button size="compact" variant="none" effect="fade">Next</Button>
            </div>
          }
        />
      </section>
      <div className={styles.review}><Button size="compact" data-id="review" onClick={() => setReviewOpen(true)}>Review request</Button></div>
      {sent ? <p role="status">Sample request sent</p> : null}
    </div>
    <PersonInformationRequestDialog open={reviewOpen} onOpenChange={setReviewOpen} displayName="Aarav Sharma"
      scopes={selectedIds.size ? items.filter(item => selectedIds.has(item.id)).map(item => ({ scopeRef: item.id, label: item.label, domain: item.domainKey, description: null, sensitivity: "sensitive", wildcard: false })) : [reviewScope]}
      purpose={purpose} durationHours={durationHours} onPurposeChange={setPurpose} onDurationChange={setDurationHours}
      requesting={false} canSubmit={selectedIds.size > 0 && purpose.trim().length >= 8}
      onSubmit={() => { setSent(true); setReviewOpen(false); }} />
  </AppPageShell>;
}

createRoot(document.getElementById("root")!).render(<Fixture />);
