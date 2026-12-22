#!/usr/bin/env python3
"""Publish repository job outputs to Outline.

Uploads each file as an Outline attachment (stored privately in Garage),
creates or updates a document in the Shares collection that links every file,
and prints the document URL.

  outline-share --title "Job report" [--summary-file report.md] [FILE...]
  outline-share --doc <id-or-url> [--summary-file notes.md] [FILE...]

Reads OUTLINE_AGENT_API_KEY from the environment; never accepts credentials on
argv and never prints them.
"""

import argparse
import json
import mimetypes
import os
import re
import subprocess
import sys
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

OUTLINE = os.environ.get("OUTLINE_URL", "https://outline.lan.jlapenna.net").rstrip("/")
VIEWER = os.environ.get(
    "OUTLINE_SHARE_VIEWER_URL", "https://share.lan.jlapenna.net/share-viewer/"
)
DEFAULT_COLLECTION = "Shares"
TYPES = {
    ".tsv": "text/tab-separated-values",
    ".csv": "text/csv",
    ".json": "application/json",
    ".md": "text/markdown",
    ".html": "text/html",
    ".htm": "text/html",
    ".pdf": "application/pdf",
    ".stl": "model/stl",
    ".3mf": "model/3mf",
    ".step": "model/step",
    ".stp": "model/step",
    ".txt": "text/plain",
}
VIEWABLE = {".stl", ".3mf", ".step", ".stp", ".tsv", ".csv", ".json", ".html", ".htm"}
IMAGES = {".png", ".jpg", ".jpeg", ".gif", ".webp", ".svg"}


def api_key() -> str:
    key = os.environ.get("OUTLINE_AGENT_API_KEY", "").strip()
    if not key:
        sys.exit("outline-share: OUTLINE_AGENT_API_KEY is required in the environment")
    return key


def call(key: str, method: str, body: dict, timeout: int = 60) -> dict:
    req = urllib.request.Request(
        f"{OUTLINE}/api/{method}",
        data=json.dumps(body).encode("utf-8"),
        headers={
            "Authorization": f"Bearer {key}",
            "Content-Type": "application/json",
        },
    )
    try:
        with urllib.request.urlopen(req, timeout=timeout) as response:
            payload = json.load(response)
            return payload["data"]
    except urllib.error.HTTPError as err:
        detail = err.read()[:300].decode("utf-8", errors="replace")
        sys.exit(f"outline-share: {method} failed: HTTP {err.code} {detail}")
    except urllib.error.URLError as err:
        sys.exit(f"outline-share: {method} failed: {err.reason}")


def upload(key: str, path: Path) -> dict:
    ext = path.suffix.lower()
    ctype = TYPES.get(ext) or mimetypes.guess_type(path.name)[0] or "application/octet-stream"
    att = call(
        key,
        "attachments.create",
        {"name": path.name, "contentType": ctype, "size": path.stat().st_size},
    )
    cmd = [
        "curl",
        "-sS",
        "--connect-timeout",
        "10",
        "--max-time",
        "300",
        "-o",
        "/dev/null",
        "-w",
        "%{http_code}",
        "-X",
        "POST",
    ]
    for field, value in att.get("form", {}).items():
        cmd += ["--form-string", f"{field}={value}"]
    escaped_path = str(path).replace("\\", "\\\\").replace('"', '\\"')
    cmd += [
        "-F",
        f'file=@"{escaped_path}"',
        "--",
        urllib.parse.urljoin(OUTLINE + "/", att["uploadUrl"]),
    ]
    try:
        result = subprocess.run(cmd, capture_output=True, text=True, timeout=310)
    except subprocess.TimeoutExpired:
        sys.exit(f"outline-share: upload of {path.name} timed out")
    code = result.stdout.strip()
    if result.returncode != 0 or code not in ("200", "201", "204"):
        sys.exit(f"outline-share: upload of {path.name} failed with HTTP {code or 'error'}")
    return att["attachment"]


def doc_id_from(key: str, value: str) -> str:
    match = re.search(
        r"([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})",
        value,
    )
    if match:
        return match.group(1)
    parsed_path = urllib.parse.urlparse(value).path or value
    slug = parsed_path.rstrip("/").rsplit("/", 1)[-1]
    return call(key, "documents.info", {"id": slug})["id"]


def collection_id_by_name(key: str, name: str) -> str:
    collections = call(key, "collections.list", {"limit": 100})
    for col in collections:
        if col.get("name") == name:
            return col["id"]
    sys.exit(f"outline-share: collection {name!r} not found")


def file_lines(doc_id: str, files: list[tuple[Path, dict]]) -> str:
    lines = []
    for path, att in files:
        ext = path.suffix.lower()
        link = f"{OUTLINE}/api/attachments.redirect?id={att['id']}"
        if ext in IMAGES:
            lines.append(f"![{path.name}]({link})")
        elif ext in VIEWABLE:
            viewer = f"{VIEWER}?" + urllib.parse.urlencode(
                {"doc": doc_id, "att": att["id"], "name": path.name}
            )
            lines.append(f"- [{path.name}]({viewer}) ([download]({link}))")
        else:
            lines.append(f"- [{path.name}]({link})")
    return "\n".join(lines)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        prog="outline-share",
        description="Publish files and summary reports to Outline.",
    )
    target = parser.add_mutually_exclusive_group(required=True)
    target.add_argument("--title", help="Title for a new Outline document")
    target.add_argument("--doc", help="Existing Outline document URL, slug, or UUID")
    parser.add_argument("--summary", default="", help="Inline Markdown summary text")
    parser.add_argument("--summary-file", help="Path to a Markdown summary file")
    parser.add_argument(
        "--collection",
        default=DEFAULT_COLLECTION,
        help=f"Target collection name for new documents (default: {DEFAULT_COLLECTION})",
    )
    parser.add_argument("files", nargs="*", help="Files to upload as Outline attachments")
    args = parser.parse_args(argv)

    summary = args.summary
    if args.summary_file:
        summary_path = Path(args.summary_file)
        if not summary_path.is_file():
            sys.exit(f"outline-share: summary file not found: {args.summary_file}")
        summary = summary_path.read_text(encoding="utf-8")

    file_paths: list[Path] = []
    for raw in args.files:
        path = Path(raw)
        if not path.is_file():
            sys.exit(f"outline-share: file not found: {raw}")
        file_paths.append(path)

    key = api_key()
    # Resolve target document or collection before uploading attachments so an
    # invalid --doc or --collection never leaves orphaned uploads behind.
    if args.doc:
        doc_id = doc_id_from(key, args.doc)
        uploaded = [(path, upload(key, path)) for path in file_paths]
        parts = [part.strip() for part in (summary, file_lines(doc_id, uploaded)) if part.strip()]
        if parts:
            doc = call(
                key,
                "documents.update",
                {"id": doc_id, "text": "\n\n".join(parts), "append": True},
            )
        else:
            doc = call(key, "documents.info", {"id": doc_id})
    else:
        collection_id = collection_id_by_name(key, args.collection)
        uploaded = [(path, upload(key, path)) for path in file_paths]
        doc = call(
            key,
            "documents.create",
            {
                "title": args.title,
                "text": summary.strip() or args.title,
                "collectionId": collection_id,
                "publish": True,
            },
        )
        doc_id = doc["id"]
        if uploaded:
            parts = [part.strip() for part in (summary, file_lines(doc_id, uploaded)) if part.strip()]
            doc = call(
                key,
                "documents.update",
                {"id": doc_id, "text": "\n\n".join(parts)},
            )

    url = doc.get("url") or f"/doc/{doc['id']}"
    print(urllib.parse.urljoin(OUTLINE + "/", url.lstrip("/")))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
