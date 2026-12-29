"use client";

import { createContext, useContext, type ComponentPropsWithRef, type ComponentPropsWithoutRef } from "react";

const RetainedTabActiveContext = createContext<boolean>(true);

export function RetainedTabActiveProvider({
  active,
  children,
}: {
  active: boolean;
  children: React.ReactNode;
}) {
  return (
    <RetainedTabActiveContext.Provider value={active}>
      {children}
    </RetainedTabActiveContext.Provider>
  );
}

export function useRetainedTabActive(): boolean {
  return useContext(RetainedTabActiveContext);
}

const DeckOwnsMain = createContext(false);

// One stable landmark for the deck. Switching main ↔ div at each page shell
// would unmount every row below it, even inside a retained React Activity.
export function RetainedDeckMain(props: ComponentPropsWithRef<"main">) {
  return (
    <DeckOwnsMain.Provider value={true}>
      <main {...props} />
    </DeckOwnsMain.Provider>
  );
}

export function RetainedMainElement(props: ComponentPropsWithoutRef<"main">) {
  const deckOwnsMain = useContext(DeckOwnsMain);
  const active = useRetainedTabActive();
  return deckOwnsMain || !active ? <div {...props} /> : <main {...props} />;
}
