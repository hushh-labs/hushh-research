import Link from "next/link";
import { Button } from "@/components/ui/button";
import { ArrowLeft } from "@/components/icons";
import {
  AppPageShell,
  AppPageHeaderRegion,
  AppPageContentRegion,
} from "@/components/app-ui/app-page-shell";
import { Figure } from "@/components/app-ui/sections";
import { ProseMarkdown } from "@/components/research/prose-markdown";
import { ROUTES } from "@/lib/navigation/routes";
import type { BlogPost } from "@/lib/research/blog";
import { formatBlogDate } from "@/lib/research/format-blog-date";

export function BlogPostView({ post }: { post: BlogPost }) {
  return (
    <AppPageShell
      width="reading"
      data-profile-type-scale="page"
      className="pb-6 pt-0 sm:pb-10"
    >
      <AppPageHeaderRegion>
        <Button asChild variant="plain" size="action" className="mb-3 -ml-3 px-3">
          <Link href={ROUTES.BLOG}>
            <ArrowLeft aria-hidden="true" className="size-4" />
            All posts
          </Link>
        </Button>

        <div className="mb-2 flex flex-wrap items-center gap-x-2 gap-y-1 text-one-caption text-foreground/75">
          <time dateTime={post.date}>{formatBlogDate(post.date)}</time>
          <span aria-hidden>·</span>
          <span>{post.readingMinutes} min read</span>
        </div>

        <h1 className="text-one-title font-semibold text-balance text-foreground">
          {post.title}
        </h1>
        <p className="mt-3 text-one-body text-foreground/75">{post.subtitle}</p>
        <p className="mt-4 border-b border-[color:var(--app-separator)] pb-6 text-one-caption text-foreground/75">
          By{" "}
          {post.author.startsWith("Manish Sainani") ? (
            <>
              <Link
                href={ROUTES.MANISH_SAINANI}
                className="font-medium text-foreground underline underline-offset-2"
              >
                Manish Sainani
              </Link>
              {post.author.slice("Manish Sainani".length)}
            </>
          ) : (
            <span className="font-medium text-foreground">{post.author}</span>
          )}
        </p>
      </AppPageHeaderRegion>

      <AppPageContentRegion className="mt-8">
        <ProseMarkdown>{post.body}</ProseMarkdown>

        <Figure className="mt-12">
          <p className="text-one-body text-foreground/75">
            PCHP is an open standard for sharing data with consent.{" "}
            <Link
              href={ROUTES.RESEARCH_PROTOCOL}
              className="font-medium text-foreground underline underline-offset-2"
            >
              Read the specification
            </Link>{" "}
            or{" "}
            <Link
              href={ROUTES.BLOG}
              className="font-medium text-foreground underline underline-offset-2"
            >
              browse all posts
            </Link>
            .
          </p>
        </Figure>
      </AppPageContentRegion>
    </AppPageShell>
  );
}
