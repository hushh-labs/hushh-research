import Link from "next/link";
import { BookOpenText, FileText } from "@/components/icons";
import {
  AppPageShell,
  AppPageHeaderRegion,
  AppPageContentRegion,
} from "@/components/app-ui/app-page-shell";
import { KnowledgeSectionHeader } from "@/components/app-ui/knowledge-section-header";
import { SettingsGroup, SettingsRow } from "@/components/app-ui/settings-ui";
import { ROUTES } from "@/lib/navigation/routes";
import { BLOG_POSTS } from "@/lib/research/blog";
import { BlogPostRow } from "./blog-post-list";

export function ResearchLanding() {
  const latestPosts = BLOG_POSTS.slice(0, 2);

  return (
    <AppPageShell
      width="agent"
      fitContent
      data-profile-type-scale="page"
      className="relative isolate"
    >
      <AppPageHeaderRegion>
        <KnowledgeSectionHeader
          title="Open consent protocol"
          description="How people grant, limit, and revoke access to their data."
          icon={BookOpenText}
          tone="blue"
        />
      </AppPageHeaderRegion>

      <AppPageContentRegion className="mt-4 min-w-0 space-y-4">
        <SettingsGroup separatorInset testId="research-protocol-group">
          <SettingsRow
            asChild
            icon={FileText}
            iconTone="blue"
            title="PCHP specification"
            description="Access scopes, encryption, and conformance tests."
            trailing={
              <span className="hidden whitespace-nowrap text-one-caption text-foreground/75 sm:inline">
                Read
              </span>
            }
            chevron
            testId="research-pchp-spec-row"
          >
            <Link href={ROUTES.RESEARCH_PROTOCOL} />
          </SettingsRow>
        </SettingsGroup>

        <SettingsGroup
          title="Latest writing"
          separatorInset
          testId="research-latest-writing"
        >
          {latestPosts.map((post) => (
            <BlogPostRow
              key={post.slug}
              post={post}
              testId={`research-latest-post-${post.slug}`}
            />
          ))}
        </SettingsGroup>
      </AppPageContentRegion>
    </AppPageShell>
  );
}
