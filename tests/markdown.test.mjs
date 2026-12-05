// Tests for the Markdown viewer's renderer (resources/kit-markdown/render.sys.mjs).
// Run by bin/check, or directly: node tests/markdown.test.mjs
import assert from "node:assert/strict";
import { renderMarkdown as md } from "../profile/chrome/resources/kit-markdown/render.sys.mjs";

let failed = 0;
function check(name, fn) {
  try {
    fn();
  } catch (e) {
    failed++;
    console.error(`✗ ${name}\n  ${String(e.stack || e.message).split("\n").join("\n  ")}`);
  }
}

check("headings and their anchors", () => {
  assert.equal(md("# Hello *world*"), '<h1 id="hello-world">Hello <em>world</em></h1>');
  assert.equal(md("## A\n## A"), '<h2 id="a">A</h2>\n<h2 id="a-1">A</h2>');
  assert.equal(md("### Done ###"), '<h3 id="done">Done</h3>');
  assert.equal(md("#hashtag"), "<p>#hashtag</p>");
  assert.equal(md("Title\n=====\n\nSub\n---"), '<h1 id="title">Title</h1>\n<h2 id="sub">Sub</h2>');
});

check("emphasis", () => {
  assert.equal(
    md("**b** *i* _u_ ~~s~~ ***bi*** snake_case_name 2 * 3"),
    "<p><strong>b</strong> <em>i</em> <em>u</em> <del>s</del> <strong><em>bi</em></strong> snake_case_name 2 * 3</p>"
  );
  assert.equal(md("\\*not em\\*"), "<p>*not em*</p>");
});

check("code", () => {
  assert.equal(md("use `a < b` and ``x ` y``"), "<p>use <code>a &lt; b</code> and <code>x ` y</code></p>");
  assert.equal(md("`*not em*`"), "<p><code>*not em*</code></p>");
  assert.equal(md("```js\nif (a < b) {}\n\n```"), '<pre><code class="language-js">if (a &lt; b) {}\n</code></pre>');
  assert.equal(md("    let x = 1;\n\npara"), "<pre><code>let x = 1;</code></pre>\n<p>para</p>");
  assert.equal(md("text\n```\ncode\n```"), "<p>text</p>\n<pre><code>code</code></pre>");
});

check("text is escaped, entities are kept", () => {
  assert.equal(md("a < b & c > d"), "<p>a &lt; b &amp; c &gt; d</p>");
  assert.equal(md("&copy; &#169;"), "<p>&copy; &#169;</p>");
});

check("lists", () => {
  assert.equal(md("- a\n  - b\n- c"), "<ul>\n<li>a\n<ul>\n<li>b</li>\n</ul></li>\n<li>c</li>\n</ul>");
  assert.equal(md("1. a\n\n2. b"), "<ol>\n<li><p>a</p></li>\n<li><p>b</p></li>\n</ol>");
  assert.equal(md("3. x\n4. y"), '<ol start="3">\n<li>x</li>\n<li>y</li>\n</ol>');
  assert.equal(md("- a\r\n- b"), "<ul>\n<li>a</li>\n<li>b</li>\n</ul>");
  assert.equal(md("- a\n+ b"), "<ul>\n<li>a</li>\n</ul>\n<ul>\n<li>b</li>\n</ul>");
  assert.equal(md("- a\ncontinued"), "<ul>\n<li>a\ncontinued</li>\n</ul>");
  assert.equal(md("- item\n\n  ```\n  code\n  ```"), "<ul>\n<li><p>item</p>\n<pre><code>code</code></pre></li>\n</ul>");
  assert.equal(md("para\n2. not a list"), "<p>para\n2. not a list</p>");
  assert.equal(md("- a\n\n\npara"), "<ul>\n<li>a</li>\n</ul>\n<p>para</p>");
});

check("task lists", () => {
  assert.equal(
    md("- [x] done\n- [ ] todo"),
    '<ul class="kit-md-tasks">\n<li class="kit-md-task"><input type="checkbox" disabled checked> done</li>\n' +
      '<li class="kit-md-task"><input type="checkbox" disabled> todo</li>\n</ul>'
  );
});

check("tables", () => {
  assert.equal(
    md("| a | b |\n|:--|--:|\n| 1 | `x|y` |"),
    '<table><thead><tr><th align="left">a</th><th align="right">b</th></tr></thead>' +
      '<tbody><tr><td align="left">1</td><td align="right"><code>x|y</code></td></tr></tbody></table>'
  );
  assert.equal(md("a | b\n--- | ---\n1"), "<table><thead><tr><th>a</th><th>b</th></tr></thead><tbody><tr><td>1</td><td></td></tr></tbody></table>");
  assert.equal(md("a | b\n---"), '<h2 id="a--b">a | b</h2>');
});

check("quotes and alerts", () => {
  assert.equal(md("> quoted\nlazy"), "<blockquote>\n<p>quoted\nlazy</p>\n</blockquote>");
  assert.equal(
    md("> [!WARNING]\n> Careful"),
    '<blockquote class="kit-md-alert kit-md-alert-warning">\n<p class="kit-md-alert-title">Warning</p>\n<p>Careful</p>\n</blockquote>'
  );
});

check("links and images", () => {
  assert.equal(
    md('[site](https://example.com "T") <https://a.b> https://c.d/x. [ref][r] [r]\n\n[r]: /path'),
    '<p><a href="https://example.com" title="T">site</a> <a href="https://a.b">https://a.b</a> ' +
      '<a href="https://c.d/x">https://c.d/x</a>. <a href="/path">ref</a> <a href="/path">r</a></p>'
  );
  assert.equal(md("(see https://x.y/a_(b))"), '<p>(see <a href="https://x.y/a_(b)">https://x.y/a_(b)</a>)</p>');
  assert.equal(md("[a **b**](docs/my file.md)"), "<p>[a <strong>b</strong>](docs/my file.md)</p>");
  assert.equal(md("[a **b**](<docs/my file.md>)"), '<p><a href="docs/my%20file.md">a <strong>b</strong></a></p>');
  assert.equal(md("[https://x.y](https://x.y)"), '<p><a href="https://x.y">https://x.y</a></p>');
  assert.equal(md("![alt *text*](img/a.png)"), '<p><img src="img/a.png" alt="alt text"></p>');
  assert.equal(md("[unknown] [x]"), "<p>[unknown] [x]</p>");
});

check("unsafe addresses are dropped", () => {
  assert.equal(md("[x](javascript:alert(1))"), "<p>x</p>");
  assert.equal(md("<javascript:alert(1)>"), "<p>&lt;javascript:alert(1)&gt;</p>");
  assert.equal(md("![i](data:image/png;base64,AA)"), '<p><img src="data:image/png;base64,AA" alt="i"></p>');
  assert.equal(md("![i](data:text/html,x)"), "<p>i</p>");
});

check("long malformed links and space-filled headings render quickly", () => {
  const line = "[x".repeat(32000) + " <kbd>&</kbd>";
  const heading = `Before${" ".repeat(32000)}after`;
  const start = performance.now();
  const html = md(`${line}\n\n## ${heading} ###\n\n**Next paragraph**`);
  const elapsed = performance.now() - start;
  assert.ok(elapsed < 1000, `rendering took ${Math.round(elapsed)} ms`);
  assert.equal(html, `<p>${"[x".repeat(32000)} &lt;kbd&gt;&amp;&lt;/kbd&gt;</p>\n<h2>${heading}</h2>\n<p><strong>Next paragraph</strong></p>`);
});

check("line breaks", () => {
  assert.equal(md("a  \nb\\\nc"), "<p>a<br>\nb<br>\nc</p>");
});

check("HTML is passed through", () => {
  assert.equal(
    md("<details>\n<summary>More</summary>\n\nText\n\n</details>\n<!-- hidden -->"),
    "<details>\n<summary>More</summary>\n<p>Text</p>\n</details>\n<!-- hidden -->"
  );
  assert.equal(md("a <kbd>Ctrl</kbd> b"), "<p>a <kbd>Ctrl</kbd> b</p>");
  assert.equal(md("<b>Note:</b> **x**"), "<p><b>Note:</b> <strong>x</strong></p>");
});

check("front matter, rules, tabs", () => {
  assert.equal(
    md("---\ntitle: X\n---\n# H"),
    '<pre class="kit-md-front-matter"><code class="language-yaml">title: X</code></pre>\n<h1 id="h">H</h1>'
  );
  assert.equal(md("a\n\n***\n\nb"), "<p>a</p>\n<hr>\n<p>b</p>");
  assert.equal(md("-\ta\n\t-\tb"), "<ul>\n<li>a\n<ul>\n<li>b</li>\n</ul></li>\n</ul>");
  assert.equal(md("x\u0001" + "0\u0002"), "<p>x�0�</p>");
});

if (failed) {
  console.error(`markdown tests: ${failed} failed`);
  process.exit(1);
}
console.log("markdown tests passed");
