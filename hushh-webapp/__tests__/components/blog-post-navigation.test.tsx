import { render, screen, within } from "@testing-library/react";
import { expect, it } from "vitest";

import { BlogIndex } from "@/components/research/blog-index";
import { BlogPostView } from "@/components/research/blog-post-view";
import { ROUTES } from "@/lib/navigation/routes";
import { BLOG_POSTS } from "@/lib/research/blog";
import { formatBlogDate } from "@/lib/research/format-blog-date";

it("keeps the date and reading time inside each post's single full-row link", () => {
  render(<BlogIndex />);
  const links = within(screen.getByTestId("blog-post-list")).getAllByRole("link");
  expect(links).toHaveLength(BLOG_POSTS.length);
  BLOG_POSTS.forEach((post, index) => {
    const link = links[index];
    expect(link).toHaveAttribute("href", `${ROUTES.BLOG}/${post.slug}`);
    expect(link).toHaveTextContent(post.title);
    expect(link).toHaveTextContent(post.excerpt);
    const date = within(link).getByText(formatBlogDate(post.date));
    expect(date).toHaveAttribute("datetime", post.date);
    expect(date.closest(".hidden")).toBeNull();
    expect(within(link).getByText(`${post.readingMinutes} min read`)).toBeVisible();
    expect(link.querySelectorAll(".morphy-ripple-host")).toHaveLength(1);
  });
});

it("links the article back to the blog and keeps its author and specification accessible", () => {
  const post = BLOG_POSTS[0];
  render(<BlogPostView post={post} />);
  expect(screen.getByRole("heading", { level: 1, name: post.title })).toBeVisible();
  const back = screen.getByRole("link", { name: "All posts" });
  expect(back).toHaveAttribute("href", ROUTES.BLOG);
  expect(back.querySelectorAll(".morphy-ripple-host")).toHaveLength(1);
  expect(screen.getByRole("link", { name: "Manish Sainani" })).toHaveAttribute("href", ROUTES.MANISH_SAINANI);
  expect(screen.getByRole("link", { name: "Read the specification" })).toHaveAttribute("href", ROUTES.RESEARCH_PROTOCOL);
});
