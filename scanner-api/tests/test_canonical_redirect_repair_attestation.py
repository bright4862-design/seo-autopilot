from copy import deepcopy

import pytest

from app.canonical_validation import CANONICAL_REDIRECT_RULE_VERSION, attest_canonical_redirect_repairs
from app.main import apply_post_crawl_transforms
from app.repair_coverage import PUBLISHED_EVIDENCE_URL_IDENTITY_VERSION
from app.scan_job import build_local_review
from app.scanner import run_scan
from conftest import install_mock_network


ORIGIN = "https://example.com"
MOVED = "/MovedTarget/"
DIRECT = "/DirectTarget/"
SOURCES = [f"/shops/place-{number}/" for number in range(25)]


def html(path, target, *, links="", extra_head=""):
    title = f"Location guide for {path}"
    return (
        f'<html lang="en"><head><title>{title}</title><meta name="description" content="{title} hours">'
        f'<link rel="canonical" href="{ORIGIN}{target}">{extra_head}</head><body><h1>{title}</h1>'
        f'<p>{"Read our local opening hours, lunch menu, and directions. " * 15}</p>{links}</body></html>'
    )


async def scan_group(monkeypatch, *, last_declaration="exact"):
    healthy = "/shops/healthy/"
    paths = ["/", *SOURCES, healthy]
    routes = {
        ORIGIN + "/robots.txt": {"content_type": "text/plain", "body": f"User-agent: *\nAllow: /\nSitemap: {ORIGIN}/sitemap.xml"},
        ORIGIN + "/sitemap.xml": {
            "content_type": "application/xml",
            "body": "<urlset>" + "".join(f"<url><loc>{ORIGIN}{path}</loc></url>" for path in paths) + "</urlset>",
        },
        ORIGIN + "/": {"body": html("/", "/", links="".join(f'<a href="{path}">Visit {path}</a>' for path in paths[1:]))},
        ORIGIN + MOVED: {"status": 301, "headers": {"location": "/Published/"}},
        ORIGIN + "/NotModified/": {"status": 304, "headers": {"location": "/Published/"}},
        ORIGIN + "/NoLocation/": {"status": 301},
        ORIGIN + "/Published/": {"body": html("/Published/", "/Published/")},
        ORIGIN + DIRECT: {"body": html(DIRECT, DIRECT)},
        ORIGIN + DIRECT[:-1]: {"status": 301, "headers": {"location": DIRECT}},
        ORIGIN + healthy: {"body": html(healthy, DIRECT)},
    }
    for index, path in enumerate(SOURCES):
        extra = f'<link rel="canonical" href="{DIRECT}">' if last_declaration == "duplicate" and index == 24 else ""
        last_target = {"empty_query": MOVED + "?", "not_modified": "/NotModified/", "no_location": "/NoLocation/"}
        target = last_target.get(last_declaration, MOVED) if index == 24 else MOVED
        routes[ORIGIN + path] = {"body": html(path, target, extra_head=extra)}
    requests = install_mock_network(monkeypatch, routes)
    result = await run_scan(ORIGIN + "/", scan_mode="advanced", job_mode=True, concurrency=3)
    requested = [request.url.raw_path.decode() for request in requests]
    assert MOVED in requested and DIRECT in requested and DIRECT[:-1] not in requested
    result = apply_post_crawl_transforms(result)
    pages = result["crawled_pages"]
    healthy_page = next(page for page in pages if page["final_url"] == ORIGIN + healthy)
    assert healthy_page["canonical_target_status_code"] == 200
    assert "canonical_first_hop_observation_id" not in healthy_page
    assert all("_canonical_original_declared_url" not in page for page in pages)
    return result


def canonical_repair(result):
    review = build_local_review(result)
    rows = [item for item in review["canonical_repairs"] if item["rule"] == "canonical_target_redirect"]
    assert len(rows) == 1 and rows[0]["page_count"] == len(SOURCES)
    return rows[0]


@pytest.mark.asyncio
async def test_verified_group_survives_projection_but_rereview_cannot_mint_missing_evidence(monkeypatch):
    original = await scan_group(monkeypatch)
    repair = canonical_repair(original)
    assert set(repair["affected_pages"]) == {ORIGIN + source for source in SOURCES}
    assert repair["rule_definition_version"] == CANONICAL_REDIRECT_RULE_VERSION
    # A repeated merge or review cannot lend the sampled rows this group marker.
    for incomplete in [
        {"affected_pages_complete": False}, {"affected_page_count_is_lower_bound": True}, {"affected_reported": 26},
        {"page_count": 10, "affected_pages": repair["affected_pages"][:10]},
        {"verification_state": "needs_verification"}, {"evidence_class": "needs_verification"},
    ]:
        item = {**repair, **incomplete}
        attest_canonical_redirect_repairs(
            [item], original["crawled_pages"], scan_origin=ORIGIN, identity_version=PUBLISHED_EVIDENCE_URL_IDENTITY_VERSION,
        )
        assert "rule_definition_version" not in item
    for change in ["missing", "different_target", "different_source", "different_status", "different_location", "cached"]:
        result = deepcopy(original)
        rows = result["crawled_pages"]
        first = next(page for page in rows if page["final_url"] == ORIGIN + SOURCES[0])
        second = next(page for page in rows if page["final_url"] == ORIGIN + SOURCES[1])
        if change == "missing":
            first.pop("canonical_first_hop_observation_id")
        elif change == "different_target":
            first["canonical"] = first["canonical_target_url"] = ORIGIN + MOVED.rstrip("/")
        elif change == "different_source":
            first["canonical_first_hop_observation_id"] = second["canonical_first_hop_observation_id"]
        elif change == "different_status":
            first["canonical_target_status_code"] = 308
        elif change == "different_location":
            first["canonical_target_redirect_location"] = ORIGIN + "/Other/"
        else:
            first["canonical_target_evidence_source"] = "crawl"
        assert "rule_definition_version" not in canonical_repair(result), change


@pytest.mark.asyncio
@pytest.mark.parametrize("last_declaration", ["duplicate", "empty_query", "not_modified", "no_location"])
async def test_one_unproven_declaration_withholds_whole_redirect_group(monkeypatch, last_declaration):
    result = await scan_group(monkeypatch, last_declaration=last_declaration)
    observed = [page for page in result["crawled_pages"] if page.get("canonical_first_hop_observation_id")]
    assert len(observed) == 24
    assert "rule_definition_version" not in canonical_repair(result)
