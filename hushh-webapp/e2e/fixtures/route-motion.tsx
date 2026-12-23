import { useState } from "react";
import { createRoot } from "react-dom/client";
import { SegmentedPill } from "@hushh/morphy/ui/segmented-pill";

import { ProfileStackNavigator } from "../../components/profile/profile-stack-navigator";
import { Drawer, DrawerContent, DrawerDescription, DrawerTitle } from "../../components/ui/drawer";
import { Sheet, SheetContent, SheetDescription, SheetTitle } from "../../components/ui/sheet";

const TABS = ["Chat", "Connect", "Feed"].map((label) => ({ label, value: label }));
const DETAIL = {
  key: "security",
  title: "Security",
  content: <p className="py-6">Security controls</p>,
};

/** The production surfaces that share the route springs, side by side. */
function Fixture() {
  const [tab, setTab] = useState("Chat");
  const [detail, setDetail] = useState(false);
  const [sheet, setSheet] = useState(false);
  const [drawer, setDrawer] = useState(false);
  return (
    <main className="mx-auto flex max-w-[720px] flex-col gap-6 bg-background p-6 text-foreground">
      <SegmentedPill
        liquidGlide
        ripple={false}
        hapticFeedback={false}
        selectOnPress={() => true}
        options={TABS}
        value={tab}
        onValueChange={setTab}
        ariaLabel="Main"
      />
      <div className="flex gap-3">
        <button className="min-h-11" onClick={() => setDetail((open) => !open)}>Toggle detail</button>
        <button className="min-h-11" onClick={() => setSheet(true)}>Open sheet</button>
        <button className="min-h-11" onClick={() => setDrawer(true)}>Open drawer</button>
      </div>
      <ProfileStackNavigator
        rootContent={<p className="py-6">Profile root</p>}
        entries={detail ? [DETAIL] : []}
        resetScroll={false}
      />
      <Sheet open={sheet} onOpenChange={setSheet} modal>
        <SheetContent side="bottom" className="min-h-[320px] p-6">
          <SheetTitle>Sheet</SheetTitle>
          <SheetDescription>Rises like a modal route</SheetDescription>
        </SheetContent>
      </Sheet>
      <Drawer open={drawer} onOpenChange={setDrawer}>
        <DrawerContent className="min-h-[320px] p-6">
          <DrawerTitle>Drawer</DrawerTitle>
          <DrawerDescription>Rises on the same spring</DrawerDescription>
        </DrawerContent>
      </Drawer>
    </main>
  );
}

createRoot(document.getElementById("root")!).render(<Fixture />);
