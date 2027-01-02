import "@/components/one-ui/styles-base.css";
import { createRoot } from "react-dom/client";
import { PublicKnowledgeWorkspace } from "@/components/app-ui/public-knowledge-workspace";
import { GuestPreview } from "@/components/onboarding/guest-preview";
import { BlogPostView } from "@/components/research/blog-post-view";
import { PchpSpecView } from "@/components/research/pchp-spec-view";
import { BLOG_POSTS } from "@/lib/research/blog";

const path = location.pathname;
createRoot(document.getElementById("root")!).render(
  path === "/" ? <GuestPreview onStart={() => {}} publicLinks /> :
  path === "/research/protocol" ? <PchpSpecView /> :
  path.startsWith("/blog/") ? <BlogPostView post={BLOG_POSTS[0]!} /> :
  <PublicKnowledgeWorkspace />,
);
