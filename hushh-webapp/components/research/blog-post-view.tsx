import Link from "next/link";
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
        <Link
          href={ROUTES.BLOG}
          className="mb-6 inline-flex min-h-11 items-center gap-1.5 text-one-label text-muted-foreground transition-colors hover:text-foreground"
        >
          <ArrowLeft className="h-4 w-4" />
          All posts
        </Link>

        <div className="mb-2 flex flex-wrap items-center gap-x-2 gap-y-1 text-one-caption text-muted-foreground">
          <time dateTime={post.date}>{formatBlogDate(post.date)}</time>
          <span aria-hidden>·</span>
          <span>{post.readingMinutes} min read</span>
        </div>

        <h1 className="text-one-title font-semibold text-balance text-foreground">
          {post.title}
        </h1>
        <p className="mt-3 text-one-body text-muted-foreground">{post.subtitle}</p>
        <p className="mt-4 border-b border-[color:var(--app-separator)] pb-6 text-one-caption text-muted-foreground">
          By{" "}
          {post.author.startsWith("Manish Sainani") ? (
            <>
              <Link
                href={ROUTES.MANISH_SAINANI}
                className="font-medium text-foreground hover:underline"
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
          <p className="text-one-body text-muted-foreground">
            PCHP is an open standard, donated to the commons.{" "}
            <Link
              href={ROUTES.RESEARCH_PROTOCOL}
              className="font-medium text-[color:var(--app-accent-deep)] underline decoration-current/35 underline-offset-2 dark:text-[color:var(--app-accent-bright)]"
            >
              Read the specification
            </Link>{" "}
            or{" "}
            <Link
              href={ROUTES.BLOG}
              className="font-medium text-[color:var(--app-accent-deep)] underline decoration-current/35 underline-offset-2 dark:text-[color:var(--app-accent-bright)]"
            >
              browse more writing
            </Link>
            .
          </p>
        </Figure>
      </AppPageContentRegion>
    </AppPageShell>
  );
}
