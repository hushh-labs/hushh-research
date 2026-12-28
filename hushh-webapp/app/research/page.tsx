import { redirect } from "next/navigation";
import type { Metadata } from "next";
import { buildPublicKnowledgeRoute } from "@/lib/navigation/top-shell-tabs";

export const metadata: Metadata = {
  title: "Research & Papers · hussh",
  description:
    "Open protocols and papers from hussh, donated to the commons. Home of PCHP, the Personal Consent Handshake Protocol.",
};

export default function ResearchPage() {
  redirect(buildPublicKnowledgeRoute("research"));
}
