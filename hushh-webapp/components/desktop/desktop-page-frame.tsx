/** The website pages that the One desktop app opens in the person's browser. */
export function DesktopPageFrame({ title, children }: { title: string; children?: React.ReactNode }) {
  return (
    <main className="mx-auto w-full max-w-sm px-6 pb-12 pt-[18vh] text-center">
      <h1 className="text-2xl font-semibold">{title}</h1>
      {children}
    </main>
  );
}
