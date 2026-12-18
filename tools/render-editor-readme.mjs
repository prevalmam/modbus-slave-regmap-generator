import {readFile} from "node:fs/promises";
import MarkdownIt from "markdown-it";

const root = new URL("../", import.meta.url);
const imageDirectory = new URL("images/readme/", root);
const repository = "https://github.com/prevalmam/modbus-slave-regmap-generator";

export async function renderEditorReadme() {
  const source = await readFile(new URL("README.md", root), "utf8");
  const policy = JSON.parse(await readFile(new URL("quality/library_rule.json", root), "utf8"));
  const libraryTable = Object.entries(policy.allow).map(([fn, rule]) =>
    "| `" + fn + "` | " + rule.purpose + " | " + rule.condition + " |");
  const section = source.replace(/\r/g, "").split("### 11.5 標準ライブラリの許可リスト");
  if (section.length !== 2 || section[1].split("\n### ")[0].trim().split("\n").filter(line =>
      line.startsWith("|")).slice(2).join("\n") !== libraryTable.join("\n")) {
    throw Error("LIB-001: README.md and quality/library_rule.json disagree");
  }
  const markdown = new MarkdownIt({html: true});
  markdown.renderer.rules.html_block = (tokens, index) => markdown.utils.escapeHtml(tokens[index].content);
  // Preserve Markdown's explicit heading anchor without passing other raw HTML to the editor.
  markdown.renderer.rules.html_inline = (tokens, index) => {
    const html = tokens[index].content;
    const match = /^<a id="([a-z][a-z0-9-]*)">$/.exec(html);
    if (match) return `<a id="readme-${match[1]}" tabindex="-1">`;
    return html === "</a>" ? html : markdown.utils.escapeHtml(html);
  };

  const env = {};
  const tokens = markdown.parse(source, env);
  const inline = tokens.flatMap(token => token.children ?? []);
  for (const link of inline.filter(token => token.type === "link_open")) {
    const href = link.attrGet("href");
    if (href === "modbus-regmap-editor.html") {
      link.attrSet("href", "#register-tab");
    } else if (href === "LICENSE") {
      link.attrSet("href", "#license-dialog");
      link.attrSet("aria-haspopup", "dialog");
    } else if (href.startsWith("#")) {
      link.attrSet("href", "#readme-" + href.slice(1));
    } else {
      if (!/^[a-z][a-z0-9+.-]*:/i.test(href)) {
        const view = href.endsWith("/") ? "tree" : "blob";
        link.attrSet("href", new URL(href, `${repository}/${view}/main/`).href);
      }
      link.attrSet("target", "_blank");
      link.attrSet("rel", "noopener noreferrer");
    }
  }
  await Promise.all(inline.filter(token => token.type === "image").map(async image => {
    const src = image.attrGet("src");
    const url = new URL(src, root);
    if (!url.href.startsWith(imageDirectory.href) || !url.pathname.endsWith(".svg")) {
      throw new Error(`README image must be a local SVG in images/readme/: ${src}`);
    }
    const svg = (await readFile(url, "utf8")).replace(/\r\n?/g, "\n");
    image.attrSet("src", "data:image/svg+xml;base64," + Buffer.from(svg, "utf8").toString("base64"));
  }));

  const policyColumns = ["identifier", "category", "category", "text"];
  const firstPolicy = "11.1 MISRA C:2012";
  const policyTables = new Map([
    ["11.5 標準ライブラリの許可リスト", ["identifier", "text", "text"]],
    ["凡例", ["text", "category", "text"]],
    [firstPolicy, policyColumns],
    ["11.2 BARR-C:2018", policyColumns],
    ["11.3 独自規約", policyColumns],
    ["11.4 生成器固有の整合性検査", policyColumns]
  ]);
  let heading;
  let columns;
  let column = 0;
  for (const [index, token] of tokens.entries()) {
    if (token.type === "heading_open") {
      heading = tokens[index + 1].content;
      columns = policyTables.get(heading);
    }
    if (!columns) continue;
    if (token.type === "table_open") {
      token.attrSet("data-table-type", "record");
      if (heading === firstPolicy) token.attrSet("class", "after-legend");
    }
    if (token.type === "tr_open") column = 0;
    if (token.type === "tr_close" && column !== columns.length) throw Error(`Expected ${columns.length} policy table columns`);
    if (token.type === "th_open") token.attrSet("scope", "col");
    if (token.type === "th_open" || token.type === "td_open") {
      token.attrSet("data-column-type", columns[column++]);
    }
    if (token.type === "table_close") columns = undefined;
  }

  const chapters = [];
  for (const [index, token] of tokens.entries()) {
    if (token.type !== "heading_open" || token.tag !== "h2") continue;
    const id = "readme-section-" + (chapters.length + 1);
    token.attrSet("id", id);
    token.attrSet("tabindex", "-1");
    chapters.push(`<li><a href="#${id}">${markdown.utils.escapeHtml(tokens[index + 1].content)}</a></li>`);
  }
  const contents = `<nav class="readme-contents" aria-labelledby="readme-contents-title">
  <h2 id="readme-contents-title">目次</h2>
  <ul>${chapters.join("\n")}</ul>
</nav>\n`;
  const afterTitle = tokens.findIndex(token => token.type === "heading_close" && token.tag === "h1") + 1;
  return markdown.renderer.render(tokens.slice(0, afterTitle), markdown.options, env) +
    contents + markdown.renderer.render(tokens.slice(afterTitle), markdown.options, env);
}
