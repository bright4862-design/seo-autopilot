from __future__ import annotations

import asyncio
import hashlib
import json
import time
from collections import Counter
from urllib.parse import urldefrag, urljoin, urlparse

from .extract import extract_page
from .finalize_probe_guard import (
    FINALIZE_OPTIONAL_PROBES_UNAVAILABLE,
    FinalizeProbeGuard,
    FinalizeProbeSuppressed,
)
from .redirect_validation import _comparable_origin_key
from .repair_coverage import PUBLISHED_EVIDENCE_URL_IDENTITY_VERSION, published_evidence_url_key
from .robots_policy import SCANNER_USER_AGENT, SEARCH_USER_AGENT, annotate_robots_evidence
from .security import DEFAULT_MAX_DECODED_RESPONSE_BYTES, safe_get_once


CANONICAL_TARGET_EVIDENCE_VERSION = "canonical_target_evidence_v4_exact_first_hop"
CANONICAL_REDIRECT_RULE_VERSION = "canonical_target_redirect_v1_exact_declared_first_hop_all_affected"
_REDIRECT_STATUSES = {301, 302, 303, 307, 308}
DEFAULT_MAX_TARGETS = 20
DEFAULT_CONCURRENCY = 4
DEFAULT_REQUEST_TIMEOUT_SECONDS = 8.0


def _normalize_url(value: str) -> str:
    raw, _ = urldefrag(str(value or "").strip())
    if not raw:
        return ""
    try:
        parsed = urlparse(raw)
    except Exception:
        return ""
    if parsed.scheme not in {"http", "https"} or not parsed.netloc:
        return ""
    path = parsed.path or "/"
    # A trailing slash and path case belong to the HTTP request target.
    return parsed._replace(scheme=parsed.scheme.lower(), netloc=parsed.netloc.lower(), path=path, fragment="").geturl()


def _origin_key(value: str) -> tuple[str, int | None]:
    parsed = urlparse(str(value or ""))
    return ((parsed.hostname or "").lower(), parsed.port)


def _same_canonical_origin(source: str, target: str) -> bool:
    """Treat only same-scheme exact hosts or apex/www aliases as one origin."""
    source_parsed = urlparse(str(source or ""))
    target_parsed = urlparse(str(target or ""))
    if not source_parsed.hostname or not target_parsed.hostname:
        return False
    if source_parsed.scheme.lower() != target_parsed.scheme.lower():
        return False
    if _origin_key(source) == _origin_key(target):
        return True
    return _comparable_origin_key(source) == _comparable_origin_key(target)


def _is_www_origin_alias(source: str, target: str) -> bool:
    if not _same_canonical_origin(source, target):
        return False
    source_host = (urlparse(str(source or "")).hostname or "").lower().strip(".")
    target_host = (urlparse(str(target or "")).hostname or "").lower().strip(".")
    if not source_host or not target_host or source_host == target_host:
        return False
    source_base = source_host[4:] if source_host.startswith("www.") else source_host
    target_base = target_host[4:] if target_host.startswith("www.") else target_host
    return source_base == target_base and (
        source_host.startswith("www.") or target_host.startswith("www.")
    )


def _page_identity_urls(page: dict) -> set[str]:
    return {
        normalized
        for normalized in (
            _normalize_url(page.get("url")),
            _normalize_url(page.get("final_url")),
        )
        if normalized
    }


def _evidence_from_page(page: dict, target: str, source: str = "crawl") -> dict:
    status_code = int(page.get("status_code") or 0)
    fetch_error = str(page.get("fetch_error") or "")
    indexability_state = str(page.get("indexability_state") or "")
    target_canonical = _normalize_url(page.get("canonical"))

    if status_code == 429:
        state = "unknown_access_limited"
        indexability_state = "Unknown"
        fetch_error = "rate_limited"
    elif indexability_state == "Blocked by robots.txt" or fetch_error == "blocked_by_robots_txt":
        state = "target_blocked_by_robots"
    elif 300 <= status_code < 400:
        state = "target_redirected"
    elif status_code >= 400 or fetch_error:
        state = "target_failed"
    elif indexability_state == "Noindexed":
        state = "target_noindexed"
    elif 200 <= status_code < 300 and page.get("indexable") is True:
        state = "valid"
    else:
        state = "unknown_access_limited"

    return {
        "state": state,
        "target_url": target,
        "status_code": status_code,
        "indexability_state": indexability_state,
        "fetch_error": fetch_error,
        "location": str(page.get("redirect_location") or ""),
        "target_canonical": target_canonical,
        "evidence_source": source,
    }


def _unchecked_target(target: str, *, block_reason: str) -> dict:
    if block_reason == FINALIZE_OPTIONAL_PROBES_UNAVAILABLE:
        evidence_source = "optional_probe_fence"
    else:
        evidence_source = "rate_limit" if block_reason else "budget"
    return {
        "state": "not_checked_due_to_limit" if block_reason else "not_checked_due_to_deadline",
        "target_url": target,
        "status_code": 0,
        "indexability_state": "Unknown",
        "fetch_error": "",
        "location": "",
        "target_canonical": "",
        "evidence_source": evidence_source,
    }


async def _fetch_target(
    client,
    target: str,
    robots_policy,
    deadline: float | None,
    *,
    rate_limited: bool = False,
    finalize_guard: FinalizeProbeGuard | None = None,
) -> dict:
    googlebot_allowed = robots_policy.allowed(SEARCH_USER_AGENT, target)
    scanner_allowed = robots_policy.allowed(SCANNER_USER_AGENT, target)
    if googlebot_allowed is False:
        return {
            "state": "target_blocked_by_robots",
            "target_url": target,
            "status_code": 0,
            "indexability_state": "Blocked by robots.txt",
            "fetch_error": "",
            "location": "",
            "target_canonical": "",
            "evidence_source": "robots_txt",
        }
    if scanner_allowed is False:
        return {
            "state": "unknown_access_limited",
            "target_url": target,
            "status_code": 0,
            "indexability_state": "Unknown",
            "fetch_error": "scanner_blocked_by_robots_txt",
            "location": "",
            "target_canonical": "",
            "evidence_source": "robots_txt",
        }

    remaining = None if deadline is None else deadline - time.monotonic()
    block_reason = finalize_guard.reason if finalize_guard else ""
    if rate_limited and not block_reason:
        block_reason = "rate_limit"
    if block_reason or (remaining is not None and remaining <= 0):
        return _unchecked_target(target, block_reason=block_reason)

    timeout = DEFAULT_REQUEST_TIMEOUT_SECONDS if remaining is None else max(0.1, min(DEFAULT_REQUEST_TIMEOUT_SECONDS, remaining))
    try:
        response = await asyncio.wait_for(
            safe_get_once(
                client,
                target,
                max_decoded_bytes=DEFAULT_MAX_DECODED_RESPONSE_BYTES,
            ),
            timeout=timeout,
        )
        if response is None:
            return {
                "state": "invalid_target",
                "target_url": target,
                "status_code": 0,
                "indexability_state": "Unknown",
                "fetch_error": "invalid_or_non_public_canonical_target",
                "location": "",
                "target_canonical": "",
                "evidence_source": "validation",
            }
    except FinalizeProbeSuppressed as exc:
        return _unchecked_target(target, block_reason=str(exc))
    except Exception as exc:
        return {
            "state": "target_failed",
            "target_url": target,
            "status_code": 0,
            "indexability_state": "Failed",
            "fetch_error": str(exc)[:180],
            "location": "",
            "target_canonical": "",
            "evidence_source": "validation",
        }

    status_code = int(getattr(response, "status_code", 0) or 0)
    if 300 <= status_code < 400:
        location = str(response.headers.get("location") or "")
        request_url = ""
        if (
            status_code in _REDIRECT_STATUSES and getattr(client, "follow_redirects", None) is False
            and location and location == location.strip()
            and getattr(response.headers, "get_list", lambda _: [])("location") == [location]
        ):
            try:
                request_url = str(response.request.url)
            except (AttributeError, RuntimeError):
                pass
        return {
            "first_hop_request_url": request_url,
            "state": "target_redirected",
            "target_url": target,
            "status_code": status_code,
            "indexability_state": "Redirected",
            "fetch_error": "",
            "location": urljoin(target, location) if location else "",
            "target_canonical": "",
            "evidence_source": "validation",
        }
    if status_code >= 400:
        return {
            "state": "unknown_access_limited" if status_code == 429 else "target_failed",
            "target_url": target,
            "status_code": status_code,
            "indexability_state": "Unknown" if status_code == 429 else "Failed",
            "fetch_error": "rate_limited" if status_code == 429 else "",
            "location": "",
            "target_canonical": "",
            "evidence_source": "validation",
        }

    content_type = str(response.headers.get("content-type") or "")
    if "html" not in content_type and content_type:
        return {
            "state": "unknown_access_limited",
            "target_url": target,
            "status_code": status_code,
            "indexability_state": "Unknown",
            "fetch_error": "non_html_canonical_target",
            "location": "",
            "target_canonical": "",
            "evidence_source": "validation",
        }

    target_page = extract_page(
        str(getattr(response, "text", "") or ""),
        target,
        str(getattr(response, "url", target) or target),
        status_code,
        content_type,
        {"discovered_from": ["canonical_target"], "source_pages": [], "link_text_samples": []},
        response_headers={"x-robots-tag": response.headers.get_list("x-robots-tag")},
    )
    annotate_robots_evidence(target_page, robots_policy, target)
    return _evidence_from_page(target_page, target, "validation")


def _first_hop_observation_id(source: str, target: str, status: int, location: str) -> str:
    # Bind the producer observation to the exact source and existing output
    # fields without duplicating customer URLs in each saved page. The writer
    # authenticates the resulting repair in the completion envelope.
    wire = json.dumps([source, target, status, location], ensure_ascii=True, separators=(",", ":"))
    return hashlib.sha256(wire.encode("ascii")).hexdigest()


def _apply_evidence(page: dict, target: str, evidence: dict) -> None:
    state = str(evidence.get("state") or "unknown_access_limited")
    target_canonical = _normalize_url(evidence.get("target_canonical"))
    if state == "valid" and target_canonical:
        if target_canonical in _page_identity_urls(page):
            state = "canonical_loop"
        elif target_canonical != target:
            state = "canonical_chain"

    if (
        evidence.get("first_hop_request_url") == target == page.get("_canonical_original_declared_url")
        and target == page.get("canonical")
        and evidence.get("status_code") in _REDIRECT_STATUSES
        and published_evidence_url_key(page.get("final_url"))
        and published_evidence_url_key(evidence.get("location"))
    ):
        page["canonical_first_hop_observation_id"] = _first_hop_observation_id(
            page["final_url"], target, evidence["status_code"], evidence["location"],
        )
    page.update({
        "canonical_target_validation_version": CANONICAL_TARGET_EVIDENCE_VERSION,
        "canonical_target_url": target,
        "canonical_target_state": state,
        "canonical_target_status_code": int(evidence.get("status_code") or 0),
        "canonical_target_indexability_state": str(evidence.get("indexability_state") or "Unknown"),
        "canonical_target_fetch_error": str(evidence.get("fetch_error") or ""),
        "canonical_target_redirect_location": str(evidence.get("location") or ""),
        "canonical_target_declared_canonical": target_canonical,
        "canonical_target_evidence_source": str(evidence.get("evidence_source") or "unknown"),
        "canonical_target_checked": state not in {"not_checked_due_to_deadline", "not_checked_due_to_limit"},
    })


def attest_canonical_redirect_repairs(items: list[dict], pages: list[dict], *, scan_origin: str, identity_version: str) -> None:
    """Version the final site-wide repair only from complete first-hop observations."""
    repairs = [item for item in items if item.get("rule") == "canonical_target_redirect"]
    for item in repairs:
        if item.get("rule_definition_version") == CANONICAL_REDIRECT_RULE_VERSION:
            item.pop("rule_definition_version")
    if not repairs or identity_version != PUBLISHED_EVIDENCE_URL_IDENTITY_VERSION:
        return

    # This rule groups all redirecting declarations across the site. Compare
    # against the full page population before either evidence/display sample cap.
    redirect_sources = set()
    observations = {}
    for page in pages:
        source = published_evidence_url_key(page.get("final_url"))
        redirected = page.get("canonical_target_state") == "target_redirected"
        if redirected:
            if not source:
                return
            redirect_sources.add(source)
        if not source:
            continue
        proof = page.get("canonical_first_hop_observation_id")
        target = page.get("canonical")
        status = page.get("canonical_target_status_code")
        location = page.get("canonical_target_redirect_location")
        observation = None
        if (redirected and proof and target == page.get("canonical_target_url")
                and page.get("canonical_target_validation_version") == CANONICAL_TARGET_EVIDENCE_VERSION
                and page.get("canonical_target_checked") is True and not page.get("canonical_target_fetch_error")
                and page.get("canonical_status") == "canonical_to_different_url"
                and page.get("canonical_target_indexability_state") == "Redirected"
                and type(status) is int and status in _REDIRECT_STATUSES and published_evidence_url_key(target)
                and published_evidence_url_key(location) and page.get("canonical_target_evidence_source") == "validation"
                and proof == _first_hop_observation_id(page["final_url"], target, status, location)):
            observation = (target, status, location)
        if source in observations and observations[source] != observation:
            observation = None
        observations[source] = observation

    if not redirect_sources or any(not observations[key] for key in redirect_sources):
        return
    for item in repairs:
        if (item.get("rule_definition_version") or item.get("evidence_class") != "confirmed_problem"
                or item.get("evidence_status") != "confirmed" or item.get("verification_state") != "verified"
                or item.get("affected_pages_complete") is not True or item.get("affected_page_count_is_lower_bound")):
            continue
        affected = item.get("affected_pages")
        if not isinstance(affected, list) or not affected:
            continue
        keys = {published_evidence_url_key(url, scan_origin=scan_origin) for url in affected}
        if (keys == redirect_sources and len(keys) == len(affected) == item.get("page_count")
                and all(item.get(field, len(keys)) == len(keys) for field in
                        ("affected_page_count", "affected_reported", "affected_observed", "affected_eligible"))):
            item["rule_definition_version"] = CANONICAL_REDIRECT_RULE_VERSION


async def validate_canonical_targets(
    client,
    pages: list[dict],
    robots_policy,
    *,
    deadline: float | None = None,
    rate_limited: bool = False,
    finalize_guard: FinalizeProbeGuard | None = None,
    max_targets: int = DEFAULT_MAX_TARGETS,
    concurrency: int = DEFAULT_CONCURRENCY,
) -> dict:
    page_by_url: dict[str, dict] = {}
    for page in pages:
        # A terminal response describes the final address. Its 200 cannot
        # establish the status of the earlier address in a redirect chain.
        page.pop("canonical_first_hop_observation_id", None)
        served_url = _normalize_url(page.get("final_url") or page.get("url"))
        if served_url:
            page_by_url.setdefault(served_url, page)

    same_origin_sources: dict[str, list[dict]] = {}
    declaration_count = 0
    origin_alias_declaration_count = 0
    for page in pages:
        if str(page.get("canonical_status") or "") != "canonical_to_different_url":
            continue
        target = _normalize_url(page.get("canonical"))
        if not target:
            continue
        declaration_count += 1
        source_url = _normalize_url(page.get("final_url") or page.get("url"))
        if not source_url or not _same_canonical_origin(source_url, target):
            _apply_evidence(page, target, {
                "state": "cross_domain_needs_verification",
                "target_url": target,
                "status_code": 0,
                "indexability_state": "Unknown",
                "fetch_error": "",
                "location": "",
                "target_canonical": "",
                "evidence_source": "declaration_only",
            })
            continue
        if _is_www_origin_alias(source_url, target):
            page.update({
                "canonical_origin_alias": True,
                "canonical_origin_alias_source_url": source_url,
                "canonical_origin_alias_target_url": target,
            })
            origin_alias_declaration_count += 1
        same_origin_sources.setdefault(target, []).append(page)

    target_evidence: dict[str, dict] = {}
    pending: list[str] = []
    for target in same_origin_sources:
        existing = page_by_url.get(target)
        if existing is not None:
            target_evidence[target] = _evidence_from_page(existing, target)
        else:
            pending.append(target)

    selected = pending[: max(0, int(max_targets))]
    for target in pending[len(selected):]:
        target_evidence[target] = {
            "state": "not_checked_due_to_limit",
            "target_url": target,
            "status_code": 0,
            "indexability_state": "Unknown",
            "fetch_error": "",
            "location": "",
            "target_canonical": "",
            "evidence_source": "budget",
        }

    semaphore = asyncio.Semaphore(max(1, int(concurrency)))

    async def inspect(target: str) -> tuple[str, dict]:
        async with semaphore:
            return target, await _fetch_target(
                client,
                target,
                robots_policy,
                deadline,
                rate_limited=rate_limited,
                finalize_guard=finalize_guard,
            )

    if selected:
        for target, evidence in await asyncio.gather(*(inspect(target) for target in selected)):
            target_evidence[target] = evidence

    for target, sources in same_origin_sources.items():
        evidence = target_evidence.get(target) or {
            "state": "unknown_access_limited",
            "target_url": target,
            "status_code": 0,
            "indexability_state": "Unknown",
            "fetch_error": "",
            "location": "",
            "target_canonical": "",
            "evidence_source": "unknown",
        }
        for page in sources:
            _apply_evidence(page, target, evidence)

    states = Counter(
        str(page.get("canonical_target_state") or "")
        for page in pages
        if page.get("canonical_target_state")
    )
    issue_states = {
        "target_redirected",
        "target_failed",
        "target_noindexed",
        "target_blocked_by_robots",
        "canonical_chain",
        "canonical_loop",
        "cross_domain_needs_verification",
        "invalid_target",
    }
    return {
        "version": CANONICAL_TARGET_EVIDENCE_VERSION,
        "pages_declaring_other_canonical": declaration_count,
        "origin_alias_declarations": origin_alias_declaration_count,
        "unique_same_origin_targets": len(same_origin_sources),
        "targets_fetched": sum(1 for evidence in target_evidence.values() if evidence.get("evidence_source") == "validation"),
        "state_counts": dict(sorted(states.items())),
        "representative_issues": [
            {
                "page": page.get("path") or page.get("url"),
                "target": page.get("canonical_target_url"),
                "state": page.get("canonical_target_state"),
            }
            for page in pages
            if page.get("canonical_target_state") in issue_states
        ][:20],
    }
