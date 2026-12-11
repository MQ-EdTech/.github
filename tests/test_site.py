"""Checks for the MQ EdTech site: structure, wording rules, palette, privacy, and the tour's wiring.

Run from the repository root:  python3 -m unittest discover -s tests -v
Before going live:             RELEASE=1 python3 -m unittest discover -s tests -v
"""

import hashlib
import json
import os
import re
import unittest
from html.parser import HTMLParser
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent

VOID = {"area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "source", "track", "wbr"}
UNSEEN = {"script", "style", "noscript", "title"}

# The repository's own files, written before this site (the organisation's profile and its issue forms), the
# tests and the font folder are not site text.
# shodomo/ is generated and checked by its own generator (python -m showcase.freeze, in the showcase's repository).
NOT_SITE = {".git", ".github", ".superpowers", "profile", "tests", "fonts", "node_modules", "shodomo"}
TEXT_SUFFIXES = {".html", ".css", ".js", ".md", ".txt", ".svg", ""}


def _site_files():
    found = []
    for path in sorted(ROOT.rglob("*")):
        rel = path.relative_to(ROOT)
        if not path.is_file() or NOT_SITE.intersection(rel.parts) or path.name.startswith(".DS_"):
            continue
        if path.suffix in TEXT_SUFFIXES and path.name not in {".nojekyll", ".gitignore"}:
            found.append(path)
    return found


SITE_FILES = _site_files()


class Page(HTMLParser):
    """One page: its ids, every href and src, and the visible text inside any element that has an id."""

    def __init__(self, raw):
        super().__init__(convert_charrefs=True)
        self.raw = raw
        self.ids = set()
        self.links = []
        self.tags = []            # (tag, attrs) for every start tag
        self._stack = []          # (tag, id or None)
        self._text = {}           # id -> [text]
        self._main = []
        self.feed(raw)
        self.close()

    def handle_starttag(self, tag, attrs):
        attrs = dict(attrs)
        self.tags.append((tag, attrs))
        if attrs.get("id"):
            self.ids.add(attrs["id"])
            self._text.setdefault(attrs["id"], [])
        for name in ("href", "src"):
            if attrs.get(name) is not None:
                self.links.append(attrs[name])
        if tag not in VOID:
            self._stack.append((tag, attrs.get("id")))

    def handle_endtag(self, tag):
        for i in range(len(self._stack) - 1, -1, -1):
            if self._stack[i][0] == tag:
                del self._stack[i:]
                break

    def handle_data(self, data):
        open_tags = [t for t, _ in self._stack]
        if UNSEEN.intersection(open_tags):
            return
        for _, element_id in self._stack:
            if element_id:
                self._text[element_id].append(data)
        if "main" in open_tags:
            self._main.append(data)

    def text_of(self, element_id):
        return " ".join(" ".join(self._text[element_id]).split())

    @property
    def main_text(self):
        return " ".join(" ".join(self._main).split())


def load(rel_path):
    return Page((ROOT / rel_path).read_text(encoding="utf-8"))


def _luminance(colour):
    channels = [int(colour[i:i + 2], 16) / 255 for i in (1, 3, 5)]
    lin = [c / 12.92 if c <= 0.03928 else ((c + 0.055) / 1.055) ** 2.4 for c in channels]
    return 0.2126 * lin[0] + 0.7152 * lin[1] + 0.0722 * lin[2]


def contrast(fg, bg):
    """The WCAG 2 contrast ratio of two #rrggbb colours."""
    hi, lo = sorted((_luminance(fg), _luminance(bg)), reverse=True)
    return (hi + 0.05) / (lo + 0.05)


def _is_remote(address):
    return bool(re.match(r"\s*(?:[a-z][a-z0-9+.-]*:)?//", address, re.I))


class Home(unittest.TestCase):
    def setUp(self):
        self.page = load("index.html")
        self.raw = (ROOT / "index.html").read_text(encoding="utf-8")

    def test_the_name_is_said_once_in_the_bar(self):
        """Nothing is duplicated: the organisation's name is the bar's, and nowhere else on the page."""
        body = self.raw[self.raw.index("<body>"):]
        self.assertEqual(body.count("MQ EdTech"), 1)
        self.assertLess(body.index('<header id="bar">'), body.index("MQ EdTech"))
        self.assertLess(body.index("MQ EdTech"), body.index("</header>"))
        self.assertEqual(body.count("<h1"), 1)
        self.assertEqual(body.count("Macquarie University"), 1)
        self.assertNotIn("<footer", body)

    def test_the_bar_stays_on_screen_and_shows_the_mark(self):
        css = (ROOT / "home.css").read_text(encoding="utf-8")
        self.assertRegex(css, r"#bar \{\s*position: sticky; top: 0;")
        images = [attrs for tag, attrs in self.page.tags if tag == "img"]
        self.assertEqual([image["src"] for image in images], ["/favicon.ico"])
        self.assertEqual(images[0]["alt"], "")                    # decorative beside the name
        self.assertIn("/", self.page.links)
        self.assertFalse((ROOT / "logo.png").exists())            # one mark, in one place

    def test_says_what_the_group_does(self):
        self.assertIn("better outcomes for students", self.page.text_of("intro"))

    def test_lists_shodomo(self):
        self.assertIn("/shodomo/", self.page.links)
        self.assertIn("Shodomo", self.page.text_of("projects"))

    def test_lists_the_reference_validator(self):
        self.assertIn("https://mq-edtech.github.io/apa7-reference-checker/", self.page.links)
        self.assertIn("APA 7 Reference Validator", self.page.text_of("projects"))

    def test_icon(self):
        self.assertIn(("link", "/favicon.ico"), [(tag, attrs.get("href")) for tag, attrs in self.page.tags])
        self.assertEqual((ROOT / "favicon.ico").read_bytes()[:8], b"\x89PNG\r\n\x1a\n")

    def test_accent_is_readable(self):
        self.assertGreaterEqual(contrast("#a6192e", "#ffffff"), 4.5)
        self.assertGreaterEqual(contrast("#f5a3ae", "#181825"), 4.5)


class Research(unittest.TestCase):
    """The home page's Research section, and the pages under research/ that it lists."""

    ROUND = "research/summer-2026-27"
    PAGES = ["majordomo", "project-1", "project-2", "project-3", "project-4"]

    def setUp(self):
        self.home = load("index.html")
        self.raw = (ROOT / "index.html").read_text(encoding="utf-8")

    def test_the_home_page_has_projects_then_research(self):
        self.assertLess(self.raw.index("<h2>Projects</h2>"), self.raw.index("<h2>Research</h2>"))
        self.assertLess(self.raw.index("<h2>Research</h2>"), self.raw.index('<h3 id="internship">'))
        self.assertEqual(self.home.text_of("internship"), "Summer Research Internship 2026/2027")

    def test_the_internship_heading_opens_the_briefs_and_lists_the_four_projects(self):
        listed = [link for link in self.home.links if link.startswith("/research/")]
        self.assertEqual(listed, [f"/{self.ROUND}/{name}/" for name in self.PAGES])
        text = self.home.text_of("internship-2026-27")
        self.assertIn('<h3 id="internship"><a href="/research/summer-2026-27/majordomo/">', self.raw)
        for number in self.RESEARCHERS:
            self.assertIn(self.title(number), text)

    def test_every_page_is_there_and_links_home(self):
        for name in [f"{self.ROUND}/{name}" for name in self.PAGES]:
            page = load(f"{name}/index.html")
            self.assertIn("/", page.links, name)
            self.assertIn("/home.css", page.links, name)
            self.assertIn("/research/research.css", page.links, name)
            self.assertEqual(page.raw.count("<h1"), 1, name)

    def test_every_link_inside_the_site_leads_somewhere(self):
        for path in [ROOT / "index.html", *sorted((ROOT / "research").rglob("*.html"))]:
            page = Page(path.read_text(encoding="utf-8"))
            for link in page.links:
                if link.startswith("#"):
                    self.assertIn(link[1:], page.ids, f"{path}: {link}")
                elif link.startswith("/"):
                    address, _, fragment = link.partition("#")
                    target = ROOT / address.lstrip("/")
                    if not target.is_file():
                        target = target / "index.html"
                    self.assertTrue(target.is_file(), f"{path}: {link}")
                    if fragment:
                        self.assertIn(fragment, Page(target.read_text(encoding="utf-8")).ids, f"{path}: {link}")

    def test_the_briefs_page_holds_the_six_briefs(self):
        page = load(f"{self.ROUND}/majordomo/index.html")
        for number in "123456":
            self.assertIn(f"brief-{number}", page.ids)
            self.assertIn(f"#brief-{number}", page.links)
        self.assertIn("No project uses real student data", page.text_of("synthetic"))
        self.assertEqual(page.text_of("supervisors"), "Supervisor: Ansgar Fehnker, Co-Supervisor: Aaron Chakerian")

    RESEARCHERS = {1: "Lara Ergun", 2: "Ruprasa Shrestha", 3: "Thanh Vinh Vu", 4: "Anzhelika Vyatkina"}
    # The brief each project has taken: its number on the briefs page and its title. Project 1 has not chosen yet.
    BRIEFS = {2: (2, "Does grounding reduce hallucination and leakage?"),
              3: (4, "The perfect rule taxonomy"),
              4: (6, "Interoperability of Majordomo")}

    def title(self, number):
        """A project is called by its brief's title, once it has one."""
        return self.BRIEFS[number][1] if number in self.BRIEFS else "Project to be announced"

    def test_each_project_page_is_headed_by_its_title(self):
        for number in self.RESEARCHERS:
            page = load(f"{self.ROUND}/project-{number}/index.html")
            self.assertIn(f"<h1>{self.title(number)}</h1>", page.raw, number)
            self.assertIn(f"<title>{self.title(number)} · MQ EdTech</title>", page.raw, number)

    def test_a_project_without_a_brief_says_so(self):
        for number in set(self.RESEARCHERS) - set(self.BRIEFS):
            page = load(f"{self.ROUND}/project-{number}/index.html")
            self.assertIn(f"/{self.ROUND}/majordomo/", page.links, number)
            self.assertIn("has not been chosen", page.text_of("about"), number)

    def test_a_project_with_a_brief_names_it_and_links_to_it(self):
        briefs = load(f"{self.ROUND}/majordomo/index.html")
        for number, (brief, title) in self.BRIEFS.items():
            page = load(f"{self.ROUND}/project-{number}/index.html")
            self.assertIn(f"/{self.ROUND}/majordomo/#brief-{brief}", page.links, number)
            self.assertIn(f"Brief {brief}", page.text_of("about"), number)
            self.assertNotIn("has not been chosen", page.text_of("about"), number)
            self.assertIn(f"Brief {brief}: {title}", briefs.text_of(f"brief-{brief}"), number)
            self.assertIn("Supervisor: Ansgar Fehnker, Co-Supervisor: Aaron Chakerian", page.raw, number)

    def test_each_project_names_its_researcher(self):
        """The interns are credited as researchers, by name, in surname order: on the home page and their page."""
        listing = self.home.text_of("internship-2026-27")
        self.assertEqual(listing, " ".join(f"{self.title(n)} {name}" for n, name in self.RESEARCHERS.items()))
        for number, name in self.RESEARCHERS.items():
            page = load(f"{self.ROUND}/project-{number}/index.html")
            self.assertEqual(page.text_of("researcher"), name)

    def test_a_person_is_named_and_nothing_more(self):
        """A name is all the site holds about a person: no address, handle or student number."""
        for path in SITE_FILES:
            self.assertNotRegex(path.read_text(encoding="utf-8"), r"[\w.+-]+@[\w-]+\.[\w.]+", path)


class NotFound(unittest.TestCase):
    def test_links_home(self):
        self.assertIn("/", load("404.html").links)


class WholeSite(unittest.TestCase):
    def test_nothing_leaves_the_site(self):
        """Only a link a reader chooses to follow (<a href>) may point at another site."""
        for path in SITE_FILES:
            text = path.read_text(encoding="utf-8")
            if path.suffix == ".html":
                for tag, attrs in Page(text).tags:
                    for name, value in attrs.items():
                        loads = name in {"src", "srcset", "poster", "data", "action"} or (name == "href" and tag != "a")
                        if loads and value:
                            self.assertFalse(_is_remote(value), f"{path}: <{tag} {name}={value!r}>")
            if path.suffix in {".html", ".css"}:
                for address in re.findall(r"url\(\s*['\"]?([^'\")]+)", text):
                    self.assertFalse(_is_remote(address), f"{path}: url({address})")
                for address in re.findall(r"@import\s+['\"]([^'\"]+)", text):
                    self.assertFalse(_is_remote(address), f"{path}: @import {address}")

    def test_cname(self):
        self.assertEqual((ROOT / "CNAME").read_text().strip(), "mq-edtech.org")

    def test_forbidden_words(self):
        patterns = [r"(?i)ilearn", r"\b[A-Z]{4}\d{4}\b", r"(?i)password", r"(?i)api_key",
                    r"\b\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}\b", r"\b\d{8}\b"]
        for path in SITE_FILES:
            text = path.read_text(encoding="utf-8")
            for pattern in patterns:
                self.assertIsNone(re.search(pattern, text), f"{path}: {pattern}")

    def test_helpers(self):
        self.assertAlmostEqual(contrast("#000000", "#ffffff"), 21.0, places=1)
        self.assertGreaterEqual(contrast("#6b7280", "#f8f9fb"), 4.5)
        self.assertTrue(_is_remote("https://example.org/a.css"))
        self.assertTrue(_is_remote("//example.org/a.css"))
        self.assertFalse(_is_remote("/home.css"))
        self.assertFalse(_is_remote("fonts/inter.woff2"))


LIGHT = {"--bg": "#f8f9fb", "--surface": "#ffffff", "--border": "#e5e7eb", "--text": "#1f2937",
         "--text-secondary": "#6b7280", "--accent": "#4f46e5", "--band-bg": "#1a1d23", "--band-text": "#f3f4f6"}
DARK = {"--bg": "#181825", "--surface": "#1e1e2e", "--border": "#313244", "--text": "#cdd6f4",
        "--text-secondary": "#a6adc8", "--accent": "#a5b4fc"}
DARK_BLOCK = "@media (prefers-color-scheme: dark)"


def _blocks(css, opener):
    """The text inside every `opener { ... }` block of a stylesheet, braces matched."""
    found, at = [], css.find(opener)
    while at != -1:
        start = css.index("{", at) + 1
        depth, i = 1, start
        while depth:
            depth += {"{": 1, "}": -1}.get(css[i], 0)
            i += 1
        found.append(css[start:i - 1])
        at = css.find(opener, i)
    return "\n".join(found)


def _outside(css, opener):
    """The stylesheet with every `opener { ... }` block taken out."""
    out, at, last = [], css.find(opener), 0
    while at != -1:
        start = css.index("{", at) + 1
        depth, i = 1, start
        while depth:
            depth += {"{": 1, "}": -1}.get(css[i], 0)
            i += 1
        out.append(css[last:at])
        last = i
        at = css.find(opener, i)
    out.append(css[last:])
    return "".join(out)


def _declares(css, name, value):
    return re.search(re.escape(name) + r"\s*:\s*" + re.escape(value) + r"\s*;", css) is not None


class Shodomo(unittest.TestCase):
    """shodomo/ is generated (the walk-through of Majordomo, from the showcase's own repository, which checks
    it). Here: only that it is in place, where the home page says it is."""

    def test_the_walkthrough_is_in_its_folder(self):
        for name in ("index.html", "student/index.html", "dashboard/index.html", "about/index.html",
                     "replay/replay.js", "replay/data/samples.json"):
            self.assertTrue((ROOT / "shodomo" / name).is_file(), name)

    def test_it_is_generated_for_this_folder(self):
        landing = (ROOT / "shodomo" / "index.html").read_text(encoding="utf-8")
        self.assertIn('<script src="/shodomo/replay/replay.js"></script>', landing)
        self.assertIn('href="/shodomo/student"', landing)
        self.assertIn("We are a small team", landing)

    def test_every_kind_of_page_has_the_way_home(self):
        for name in ("index.html", "student/index.html", "about/index.html"):
            page = (ROOT / "shodomo" / name).read_text(encoding="utf-8")
            self.assertIn('<a class="navbar-home" href="/"><img src="/shodomo/mark.png"', page, name)
        self.assertIn('<a class="banner-home" href="/">', (ROOT / "shodomo/dashboard/index.html").read_text(encoding="utf-8"))


@unittest.skipUnless(os.environ.get("RELEASE"), "the release run only: RELEASE=1")
class Release(unittest.TestCase):
    def test_no_owner_gaps(self):
        """A fact the owner has not supplied is marked in the page; the site does not go live with one left."""
        for path in SITE_FILES:
            text = path.read_text(encoding="utf-8")
            self.assertNotIn("[OWNER", text, path)
            self.assertNotIn("owner-gap", text.replace(".owner-gap", ""), path)


if __name__ == "__main__":
    unittest.main()
