import { describe, expect, test } from "vitest";
import { renderDocument } from "./markup";

const document = {
  title: "Research note",
  summary: "Findings",
  format: "html" as const,
  body: "",
  createdAt: Date.parse("2026-12-08T00:00:00Z"),
};

describe("document markup", () => {
  test("drops scripts, handlers and remote images, and keeps a callout", () => {
    const rendered = renderDocument({
      ...document,
      body: '<script>alert(1)</script><img src="https://evil.example/x.png"><div class="callout info" onclick="alert(1)"><p class="callout-title">What this means</p><p>Kept</p></div><a href="javascript:alert(1)">no</a><a href="https://example.com">yes</a>',
    });
    expect(rendered.html).not.toContain("<script");
    expect(rendered.html).not.toContain("onclick");
    expect(rendered.html).not.toContain("evil.example");
    expect(rendered.html).not.toContain("javascript:");
    expect(rendered.html).toContain("What this means");
    expect(rendered.html).toContain('href="https://example.com"');
  });

  test("markdown headings become a contents list", () => {
    const rendered = renderDocument({ ...document, format: "markdown", body: "## Findings\n\nText\n\n## Next\n\nMore" });
    expect(rendered.html).toContain('id="section-1"');
    expect(rendered.toc).toContain("Findings");
    expect(rendered.toc).toContain("Next");
  });
});
