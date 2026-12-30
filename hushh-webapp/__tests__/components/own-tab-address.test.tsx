import { render } from "@testing-library/react";
import { usePathname, useSearchParams } from "next/navigation";
import { PathnameContext, SearchParamsContext } from "next/dist/shared/lib/hooks-client-context.shared-runtime";
import { memo } from "react";
import { beforeEach, expect, it, vi } from "vitest";

vi.unmock("next/navigation");

import { OwnTabAddress } from "@/components/app-ui/own-tab-address";

const seen: string[] = [];
const Page = memo(function Page() {
  seen.push(`${usePathname()}?${useSearchParams()}`);
  return null;
});
const page = <Page />;
const at = (address: string) => {
  const [pathname, query = ""] = address.split("?");
  return (
    <PathnameContext.Provider value={pathname!}>
      <SearchParamsContext.Provider value={new URLSearchParams(query)}>
        <OwnTabAddress pathname="/one/feed">{page}</OwnTabAddress>
      </SearchParamsContext.Provider>
    </PathnameContext.Provider>
  );
};

beforeEach(() => { seen.length = 0; });

it("does not redraw a tab for moves elsewhere, or for coming back", () => {
  const view = render(at("/one/feed"));
  for (const address of ["/one/connect?person=a", "/one", "/one/feed", "/one/feed/"]) view.rerender(at(address));
  expect(seen).toEqual(["/one/feed?"]);
});

it("follows its own links and forgets them when the person leaves", () => {
  const view = render(at("/one"));
  view.rerender(at("/one/feed?item=a"));
  view.rerender(at("/one/feed?item=b"));
  view.rerender(at("/one/connect?person=c"));
  expect(seen).toEqual(["/one/feed?", "/one/feed?item=a", "/one/feed?item=b", "/one/feed?"]);
});
