import { createRoot } from "react-dom/client";
import { A2uiCatalogMatrixSpecimen } from "@/components/design-system/a2ui-catalog-matrix-specimen";
import { TooltipProvider } from "@/components/ui/tooltip";

const root = document.getElementById("root");
if (root) {
  createRoot(root).render(
    <TooltipProvider>
      <main className="mx-auto w-full max-w-4xl p-4">
        <A2uiCatalogMatrixSpecimen />
      </main>
    </TooltipProvider>,
  );
}
