import Link from "next/link";
import { BookOpenText, CalendarDays, FileText } from "@/components/icons";
import {
  AppPageShell,
  AppPageHeaderRegion,
  AppPageContentRegion,
} from "@/components/app-ui/app-page-shell";
import { KnowledgeSectionHeader } from "@/components/app-ui/knowledge-section-header";
import { SettingsGroup, SettingsRow } from "@/components/app-ui/settings-ui";
import { ROUTES } from "@/lib/navigation/routes";
import { BLOG_POSTS } from "@/lib/research/blog";
import { formatBlogDate } from "@/lib/research/format-blog-date";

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
          description="Protocol notes, conformance, and the reasoning behind consented information exchange."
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
            title="PCHP Specification"
            description="Protocol, scopes, encryption, and conformance."
            trailing={
              <span className="hidden whitespace-nowrap text-one-caption text-muted-foreground sm:inline">
                Read
              </span>
            }
            chevron
            className="min-h-16"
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
            <SettingsRow
              key={post.slug}
              asChild
              icon={CalendarDays}
              iconTone="blue"
              title={post.title}
              description={post.excerpt}
              trailing={
                <span className="hidden whitespace-nowrap text-right text-one-caption text-muted-foreground sm:block">
                  {formatBlogDate(post.date)}
                  <br />
                  {post.readingMinutes} min read
                </span>
              }
              chevron
              className="min-h-20"
              testId={`research-latest-post-${post.slug}`}
            >
              <Link href={`${ROUTES.BLOG}/${post.slug}`} />
            </SettingsRow>
          ))}
        </SettingsGroup>
      </AppPageContentRegion>
    </AppPageShell>
  );
}
