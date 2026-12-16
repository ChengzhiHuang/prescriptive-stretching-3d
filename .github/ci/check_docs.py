"""Fast offline validation of project docs, local links and Codex skill metadata."""
import json
from pathlib import Path
import re
from urllib.parse import unquote, urlsplit

import yaml


ROOT = Path(__file__).resolve().parents[2]
SKILL = ROOT / ".agents/skills/stretch-mesh-qa"
GUIDE = ROOT / "docs/整体技术方案.md"
FENCE = re.compile(r"^```(\w*)[^\n]*\n(.*?)^```[ \t]*$", re.M | re.S)
LINK = re.compile(r"(!?)\[[^\]\n]*\]\(([^)\n]+)\)")


def check(ok, message):
    if not ok:
        raise ValueError(message)


def check_link(source, link, image):
    url = urlsplit(link)
    if url.scheme in ("https", "http"):
        check(url.hostname, f"Invalid URL in {source}: {link}")
        return
    check(not url.netloc and not url.scheme, f"Unsupported link in {source}: {link}")
    dest = (source.parent / unquote(url.path)).resolve() if url.path else source
    check(dest.is_relative_to(ROOT) and dest.exists(), f"Broken link in {source}: {link}")
    if image or dest.suffix in {".png", ".jpg", ".webp", ".mp4"}:
        check(dest.is_file() and dest.stat().st_size > 0, f"Missing media: {link}")
    anchor = unquote(url.fragment)
    if not anchor:
        return
    text = dest.read_text(encoding="utf-8")
    if dest.suffix == ".md":
        headings = re.findall(r"^#{1,6} (.+)$", FENCE.sub("", text), re.M)
        slugs = [re.sub(r"[^\w -]", "", h.lower()).replace(" ", "-") for h in headings]
        check(anchor in slugs, f"Unknown section in {source}: {link}")
    elif anchor.startswith("L"):
        m = re.fullmatch(r"L(\d+)(?:-L(\d+))?", anchor)
        check(m and 1 <= int(m[1]) <= int(m[2] or m[1]) <= len(text.splitlines()), link)


def check_markdown(path):
    body = path.read_text(encoding="utf-8")
    check(body.strip(), f"Empty document: {path}")
    prose = FENCE.sub("", body)
    check(not re.search(r"^```", prose, re.M), f"Unclosed code block in {path}")
    links = LINK.findall(prose)
    for image, link in links:
        check_link(path, link, image)
    if path == GUIDE:
        diagrams = [s.strip() for lang, s in FENCE.findall(body) if lang == "mermaid"]
        check(len(diagrams) >= 5, "Missing architecture diagrams")
        for graph in diagrams:
            check(graph.startswith(("flowchart ", "sequenceDiagram")) and "-->" in graph,
                  f"Missing flow or sequence in {graph[:60]}")
        # The prose names the release benchmark, not a live runtime threshold.
        data = json.loads((ROOT / "docs/九期-网页性能.json").read_bytes())
        timing = json.loads((ROOT / "docs/九期/图谱扫描性能.json").read_bytes())
        elapsed = timing["combined"]["elapsedMS"]
        for number in [f"{r['meanMs']:.2f} ms" for r in data["summary"].values()] + [
                f"{data['improvementPct']:.2f}%", f"{elapsed // 60000} 分 {elapsed % 60000 / 1000:.3f} 秒",
                f"{timing['totalFrames']:,}", f"{timing['scannedFrames']:,}"]:
            check(number in body, f"Missing or outdated benchmark in guide: {number}")
    return len(links)


def check_skill():
    content = (SKILL / "SKILL.md").read_text(encoding="utf-8")
    m = re.match(r"^---\n(.+?)\n---\n", content, re.S)
    check(m, "Missing skill frontmatter")
    meta = yaml.safe_load(m[1])
    check(meta["name"] == SKILL.name, "Skill directory/name mismatch")
    description = meta["description"]
    check(isinstance(description, str) and 0 < len(description.strip()) <= 1024
          and not re.search(r"[<>]|\[TODO", description), "Invalid skill description")
    interface = yaml.safe_load((SKILL / "agents/openai.yaml").read_text(encoding="utf-8"))["interface"]
    check(interface["display_name"].strip() and 25 <= len(interface["short_description"]) <= 64
          and "$" + SKILL.name in interface["default_prompt"], "Invalid skill UI metadata")
    for ref in ("performance", "checks", "troubleshooting"):
        check(f"](references/{ref}.md)" in content, f"Unreachable skill reference: {ref}")
    for path in SKILL.rglob("*"):
        check(not path.is_symlink(), f"Use self-contained files: {path}")
        if path.is_file() and path.suffix in {".md", ".yaml", ".py"}:
            check(not re.search(r"/(?:Users|Volumes|private/tmp)/", path.read_text(encoding="utf-8")),
                  f"Local machine path in {path}")


if __name__ == "__main__":
    check_skill()
    documents = [ROOT / "README.md", ROOT / "web/README.md", *SKILL.rglob("*.md")]
    if GUIDE.exists():
        documents.append(GUIDE)
    count = sum(check_markdown(path) for path in documents)
    print(f"Checked skill metadata and {count} links in {len(documents)} documents")
