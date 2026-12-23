"use client";

import { TopBarRouteExtension } from "@/components/app-ui/top-bar-route-extension";
import { TopShellTabs } from "@/components/app-ui/top-shell-tabs";
import { mailTab, mailTabs, type MailPlace } from "@/lib/mail/mail-inbox-sections";
import { ROUTES } from "@/lib/navigation/routes";
import { NativeMailReactOnly } from "./native-mail-workspace";
import workspace from "./mail-workspace.module.css";

const TABS = mailTabs.map((tab) => ({ ...tab, href: ROUTES.GMAIL }));

/** Overview and Follow-ups, in the top bar. */
export function MailTabs({ value, onChange }: { value: MailPlace; onChange?: (place: MailPlace) => void }) {
  return (
    <NativeMailReactOnly>
      <TopBarRouteExtension width="agent">
        <div className={workspace.navigation} data-top-chrome-collapse-consumer="">
          <TopShellTabs ariaLabel="Mail"
            tabSet={{ id: "gmail-workspace", label: "Mail", queryParam: null, activeValue: mailTab(value), tabs: TABS }}
            onValueChange={(next) => onChange?.(next as MailPlace)} />
        </div>
      </TopBarRouteExtension>
    </NativeMailReactOnly>
  );
}
