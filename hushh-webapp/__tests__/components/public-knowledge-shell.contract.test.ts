import fs from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

const WEBAPP_ROOT = path.resolve(__dirname, "../..");

function read(relativePath: string) {
  return fs.readFileSync(path.join(WEBAPP_ROOT, relativePath), "utf8");
}

describe("public knowledge shell contract", () => {
  it("uses the shared top shell instead of rendering route-local tabs", () => {
    const routes = read("lib/navigation/top-shell-tabs.ts");
    const workspace = read("components/app-ui/public-knowledge-workspace.tsx");
    const research = read("components/research/research-landing.tsx");
    const blog = read("components/research/blog-post-list.tsx");
    const developers = read("components/developers/developer-docs-hub.tsx");

    expect(routes).toContain(
      "return resolvePublicKnowledgeTopShellTabSet(routeKey);",
    );
    expect(workspace).toContain("<SwipeViews");
    expect(workspace).toContain("buildPublicKnowledgeRoute(next)");
    expect(research).not.toContain("PublicKnowledgeNav");
    expect(blog).not.toContain("PublicKnowledgeNav");
    expect(developers).not.toContain("PublicKnowledgeNav");
  });

  it("keeps copy control inside the developer code editor chrome", () => {
    const developers = read("components/developers/developer-docs-hub.tsx");

    expect(developers).toContain('data-slot="developer-code-editor"');
    expect(developers).toContain("aria-label={`Copy ${copyLabel}`}");
  });

  it("keeps research, blog, and developers aligned to Profile typography and shared list grammar", () => {
    const research = read("components/research/research-landing.tsx");
    const blogIndex = read("components/research/blog-index.tsx");
    const blog = read("components/research/blog-post-list.tsx");
    const developers = read("components/developers/developer-docs-hub.tsx");
    const header = read("components/app-ui/knowledge-section-header.tsx");

    expect(research).not.toContain("PCHP_SPEC_META");
    expect(research).toContain('data-profile-type-scale="page"');
    expect(blogIndex).toContain('data-profile-type-scale="page"');
    expect(developers).toContain('data-profile-type-scale="page"');
    expect(header).toContain('data-profile-role="header"');
    expect(header).toContain('data-profile-role="description"');
    expect(research).toContain("<KnowledgeSectionHeader");
    expect(research).toContain('tone="blue"');
    expect(research).toContain("BLOG_POSTS.slice(0, 2)");
    expect(research).toContain("<SettingsGroup");
    expect(research).toContain("separatorInset");
    expect(research).toContain("<SettingsRow");
    expect(blog).toContain("<SettingsGroup separatorInset");
    expect(blog).toContain("<SettingsRow");
    expect(developers).not.toContain("DEVELOPER_API_ENABLED");
  });
});
