"use client";

import { useEffect, useRef } from "react";
import { usePathname } from "next/navigation";
import { MoreHorizontal, Plus } from "@/components/icons";
import { SettingsGroup, SettingsRow } from "@/components/app-ui/settings-ui";
import { SurfaceInset } from "@/components/app-ui/surfaces";
import { HelperText } from "@/components/app-ui/typography";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { useOwnerPresentationState } from "@/hooks/use-owner-presentation-state";
import { morphyToast } from "@hushh/morphy/ui/morphy";
import { useBackLayer } from "@/lib/navigation/back-layers";
import { ROUTES, normalizeStaticExportPathname } from "@/lib/navigation/routes";
import { useProfilePanePresentation } from "@/lib/navigation/use-profile-pane-presentation";
import type { WebsiteLoginInput, WebsiteLoginSummary } from "@/lib/pkm/website-credential";
import { SecretsVaultService } from "@/lib/pkm/secrets-vault-service";
import { normalizeVaultGovernance, type VaultItemGovernance } from "@/lib/pkm/vault-governance";
import { useAuth } from "@/hooks/use-auth";
import { useVault } from "@/lib/vault/vault-context";
import { useWebsiteLogins } from "./use-website-logins";
import { WebsiteLoginEditor } from "./website-login-editor";
import { WebsiteLoginSharing } from "./website-login-sharing";

type Editor = { item: WebsiteLoginSummary | null; input: WebsiteLoginInput | null } | null;

function summarizeOrigins(origins: string[]): string {
  if (!origins.length) return "No approved origin";
  const primary = origins[0]!.replace(/^https?:\/\//i, "").replace(/\/+$/, "");
  if (origins.length === 1) return primary;
  return `${primary} +${origins.length - 1} more`;
}

export function WebsiteLoginsWorkspace({
  searchQuery = "",
  secondaryAddAction = false,
}: {
  searchQuery?: string;
  secondaryAddAction?: boolean;
} = {}) {
  const model = useWebsiteLogins();
  const { userId } = useAuth();
  const { vaultKey, vaultOwnerToken } = useVault();
  const route = normalizeStaticExportPathname(usePathname() ?? ROUTES.PKM);
  const pane = useProfilePanePresentation();
  const [editor, setEditor] = useOwnerPresentationState<Editor>(model.owner, null);
  const [removing, setRemoving] = useOwnerPresentationState<WebsiteLoginSummary | null>(model.owner, null);
  const [sharing, setSharing] = useOwnerPresentationState<WebsiteLoginSummary | null>(model.owner, null);
  const [shareBusy, setShareBusy] = useOwnerPresentationState(model.owner, false);
  const csvInputRef = useRef<HTMLInputElement | null>(null);
  const lastToastRef = useRef<string | null>(null);

  useEffect(() => {
    if (model.message && model.message !== lastToastRef.current) {
      lastToastRef.current = model.message;
      morphyToast.info(model.message);
    } else if (!model.message) {
      lastToastRef.current = null;
    }
  }, [model.message]);

  const close = () => {
    if (!editor && !removing && !sharing) return false;
    if (!model.busy && !shareBusy) {
      setEditor(null);
      setRemoving(null);
      setSharing(null);
    }
    return true;
  };

  useBackLayer(
    route,
    !model.locked && (editor || removing || sharing) ? 2 : 0,
    close,
    pane?.open ? { profile_pane: "1" } : undefined,
  );

  if (model.locked) {
    return (
      <SurfaceInset className="px-4 py-4 text-sm text-muted-foreground" role="status">
        Unlock your vault to manage website logins.
      </SurfaceInset>
    );
  }

  if (sharing) {
    return (
      <WebsiteLoginSharing
        item={sharing}
        model={model}
        onClose={() => {
          setShareBusy(false);
          setSharing(null);
        }}
        onBusy={setShareBusy}
      />
    );
  }

  if (editor) {
    return (
      <WebsiteLoginEditor
        key={`${model.owner.epoch}:${editor.item?.id ?? "new"}`}
        initial={editor.input}
        busy={model.busy}
        disabled={model.uncertain}
        onCancel={() => setEditor(null)}
        onSave={async (input) => {
          if (await model.save(input, editor.item ?? undefined)) {
            setEditor(null);
          }
        }}
      />
    );
  }

  const actionsDisabled = model.busy || model.uncertain;

  return (
    <section className="space-y-3" aria-label="Saved website logins">
      {/* Screen-reader live region mirroring transient Sonner toast feedback. */}
      {model.message ? (
        <p role="status" className="sr-only">
          {model.message}
        </p>
      ) : null}
      {model.failed ? (
        <SurfaceInset className="flex items-center justify-between gap-3 px-4 py-3 text-xs text-muted-foreground" role="alert">
          <span>Saved logins could not be refreshed. Previously loaded entries remain visible.</span>
          <Button
            type="button"
            variant="ghost"
            size="compact"
            disabled={model.busy || model.loading}
            onClick={() => {
              void model.refresh();
            }}
          >
            Retry
          </Button>
        </SurfaceInset>
      ) : null}
      {model.uncertain ? (
        <SurfaceInset className="flex items-center justify-between gap-3 px-4 py-3 text-xs text-muted-foreground" role="alert">
          <span>Refresh to reconcile the last change before editing again.</span>
          <Button
            type="button"
            variant="ghost"
            size="compact"
            disabled={model.busy || model.loading}
            onClick={() => {
              void model.refresh();
            }}
          >
            Refresh
          </Button>
        </SurfaceInset>
      ) : null}

      <input
        ref={csvInputRef}
        type="file"
        accept=".csv,text/csv"
        className="sr-only"
        tabIndex={-1}
        aria-label="Import website logins from CSV"
        onChange={(event) => {
          const file = event.target.files?.[0];
          event.target.value = "";
          if (!file) return;
          void file.text().then((text) => model.importCsv(text));
        }}
      />

      <SettingsGroup
        title="Website logins"
        separatorInset
        titleAction={
          <div className="flex items-center gap-1.5">
            <Button
              type="button"
              variant={secondaryAddAction ? "secondary" : "default"}
              size={secondaryAddAction ? "action" : "flow"}
              disabled={actionsDisabled}
              onClick={() => setEditor({ item: null, input: null })}
              data-voice-control-id="website-login-add"
              aria-label="Add website login"
            >
              <Plus className="size-3.5" aria-hidden="true" />
              Add
            </Button>
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button
                  type="button"
                  variant="ghost"
                  size="compact"
                  className="px-2"
                  aria-label="More website login options"
                  disabled={model.busy}
                >
                  <MoreHorizontal className="size-4" aria-hidden="true" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                <DropdownMenuItem
                  disabled={actionsDisabled}
                  data-testid="website-login-import-csv"
                  onSelect={() => csvInputRef.current?.click()}
                >
                  Import CSV
                </DropdownMenuItem>
                <DropdownMenuItem
                  disabled={model.busy || model.loading}
                  data-voice-control-id="website-login-refresh"
                  onSelect={() => {
                    void model.refresh();
                  }}
                >
                  Refresh
                </DropdownMenuItem>
                <DropdownMenuSeparator />
                <DropdownMenuItem
                  disabled={actionsDisabled}
                  onSelect={() => {
                    void model.importLegacy();
                  }}
                >
                  Import earlier saved logins
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        }
      >
        {model.loading && !model.items.length ? (
          <div className="px-4 py-4 text-xs text-muted-foreground" role="status">
            Loading saved logins…
          </div>
        ) : !model.loading && !model.failed && !model.items.length ? (
          <div className="px-4 py-5 text-sm text-muted-foreground">
            <p className="font-semibold text-foreground">No website logins yet</p>
            <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
              Save logins here or when signing in inside the Sandbox Browser. Your Allow tap is required for every sign-in, and One never sees your passwords.
            </p>
          </div>
        ) : (
          model.items
            .filter((item) => {
              const q = searchQuery.trim().toLowerCase();
              if (!q) return true;
              return (
                item.label.toLowerCase().includes(q) ||
                (item.username ?? "").toLowerCase().includes(q) ||
                item.boundOrigins.some((origin) => origin.toLowerCase().includes(q))
              );
            })
            .map((item) => {
              const gov = normalizeVaultGovernance(item.governance, "login");
              const accessTag =
                gov.agentAccess === "never" ? "Vault-only" : "Protected sign-in";
              const sharingTag = gov.shareable ? "Sharing opt-in" : null;
              const updateLoginGovernance = async (patch: Partial<VaultItemGovernance>) => {
                if (!userId || !vaultKey || !vaultOwnerToken) return;
                const ok = await SecretsVaultService.updateSecretGovernance(
                  { userId, vaultKey, vaultOwnerToken },
                  item.id,
                  patch,
                );
                if (ok) {
                  morphyToast.info("Login access policy updated.");
                  void model.refresh();
                } else {
                  morphyToast.error("Could not update login access policy.");
                }
              };
              return (
                <SettingsRow
                  key={item.id}
                  title={item.label}
                  description={[
                    summarizeOrigins(item.boundOrigins),
                    accessTag,
                    ...(sharingTag ? [sharingTag] : []),
                  ].join(" · ")}
                  onClick={() => {
                    if (actionsDisabled) return;
                    void model.reveal(item).then((input) => {
                      if (input && model.current()) setEditor({ item, input });
                    });
                  }}
                  trailing={
                    <div
                      className="flex items-center gap-1"
                      onClick={(event) => event.stopPropagation()}
                    >
                      <Button
                        type="button"
                        variant="ghost"
                        size="compact"
                        disabled={actionsDisabled}
                        onClick={() => setSharing(item)}
                        data-voice-control-id="website-login-share"
                      >
                        Share
                      </Button>
                      <DropdownMenu>
                        <DropdownMenuTrigger asChild>
                          <Button
                            type="button"
                            variant="ghost"
                            size="compact"
                            className="px-2"
                            aria-label={`Actions for ${item.label}`}
                            disabled={actionsDisabled}
                          >
                            <MoreHorizontal className="size-4" aria-hidden="true" />
                          </Button>
                        </DropdownMenuTrigger>
                        <DropdownMenuContent align="end">
                          <DropdownMenuItem
                            disabled={actionsDisabled}
                            data-voice-control-id="website-login-edit"
                            onSelect={() => {
                              void model.reveal(item).then((input) => {
                                if (input && model.current()) setEditor({ item, input });
                              });
                            }}
                          >
                            Edit privately
                          </DropdownMenuItem>
                          <DropdownMenuItem
                            disabled={actionsDisabled}
                            onSelect={() => {
                              void updateLoginGovernance({
                                agentAccess:
                                  gov.agentAccess === "never" ? "blind_broker_only" : "never",
                              });
                            }}
                          >
                            {gov.agentAccess === "never"
                              ? "Allow protected sign-in"
                              : "Set to Vault-only (block agent sign-in)"}
                          </DropdownMenuItem>
                          <DropdownMenuItem
                            disabled={actionsDisabled}
                            onSelect={() => {
                              void updateLoginGovernance({ shareable: !gov.shareable });
                            }}
                          >
                            {gov.shareable
                              ? "Turn off Consent sharing"
                              : "Allow revocable Consent sharing"}
                          </DropdownMenuItem>
                          <DropdownMenuItem
                            disabled={actionsDisabled}
                            data-voice-control-id="website-login-forget-browser"
                            onSelect={() => {
                              void model.forgetBrowserSignIn(item);
                            }}
                          >
                            Forget browser sign-in
                          </DropdownMenuItem>
                          <DropdownMenuSeparator />
                          <DropdownMenuItem
                            disabled={actionsDisabled}
                            data-voice-control-id="website-login-remove"
                            className="text-destructive focus:text-destructive"
                            onSelect={() => setRemoving(item)}
                          >
                            Remove
                          </DropdownMenuItem>
                        </DropdownMenuContent>
                      </DropdownMenu>
                    </div>
                  }
                />
              );
            })
        )}
      </SettingsGroup>

      <HelperText className="px-1">
        Only you can use or share saved logins. Your Allow tap is required for every sign-in; One never sees passwords or verification codes. Forgetting a browser sign-in clears only saved cookies for those origins without deleting the login.
      </HelperText>

      <AlertDialog
        open={Boolean(removing)}
        onOpenChange={(open) => {
          if (!open && !model.busy) setRemoving(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Remove {removing?.label}?</AlertDialogTitle>
            <AlertDialogDescription>
              This deletes the saved login from your vault and stops future sign-in leases. Use Forget browser sign-in first if you also want to clear a remembered site session.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel
              disabled={model.busy}
              data-voice-control-id="website-login-cancel"
            >
              Keep login
            </AlertDialogCancel>
            <AlertDialogAction
              disabled={model.busy || model.uncertain}
              data-voice-control-id="website-login-remove-confirm"
              onClick={(event) => {
                event.preventDefault();
                if (!removing) return;
                void model.remove(removing).then((done) => {
                  if (done) setRemoving(null);
                });
              }}
            >
              Remove login
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </section>
  );
}
