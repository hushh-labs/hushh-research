"use client";

import Link from "next/link";
import { CalendarDays } from "@/components/icons";

import { SettingsGroup, SettingsRow } from "@/components/app-ui/settings-ui";
import { ROUTES } from "@/lib/navigation/routes";
import type { BlogPost } from "@/lib/research/blog";
import { formatBlogDate } from "@/lib/research/format-blog-date";

type PostSummary = Pick<BlogPost, "slug" | "title" | "excerpt" | "date" | "readingMinutes">;

export function BlogPostRow({ post, testId }: { post: PostSummary; testId: string }) {
  return (
    <SettingsRow
      asChild
      icon={CalendarDays}
      iconTone="blue"
      title={post.title}
      description={post.excerpt}
      stackTrailingOnMobile
      trailing={
        <span className="flex min-w-0 flex-wrap gap-x-1.5 text-one-caption text-muted-foreground sm:flex-col sm:text-right">
          <time dateTime={post.date}>{formatBlogDate(post.date)}</time>
          <span aria-hidden="true" className="sm:hidden">·</span>
          <span>{post.readingMinutes} min read</span>
        </span>
      }
      chevron
      className="[--settings-row-stack-gap:0px] [--settings-row-stack-indent:calc(34px+var(--settings-row-gap))]"
      testId={testId}
    >
      <Link href={`${ROUTES.BLOG}/${post.slug}`} />
    </SettingsRow>
  );
}

export function BlogPostList({ posts }: { posts: readonly PostSummary[] }) {
  return (
    <SettingsGroup separatorInset testId="blog-post-list">
      {posts.map((post) => (
        <BlogPostRow key={post.slug} post={post} testId={`blog-post-${post.slug}`} />
      ))}
    </SettingsGroup>
  );
}
