import assert from "node:assert/strict";
import test from "node:test";
import { buildRepairCard, buildRepairCards, customerRepairObservationRows } from "../../src/lib/repairCardModel.js";
import { applyCustomerVocabulary } from "../../src/lib/fixVocabulary.js";
import { buildScanHandoff } from "../../src/lib/scanHandoff.js";

function customerCard(rule, observations, fields = {}) {
  return buildRepairCard({
    id: rule,
    rule,
    affected_pages: ["/activities/"],
    raw_finding: { repair_observation_samples: observations },
    ...fields,
  });
}

const origin = "https://example.com";

test("HTML template observations separate a source repair from a visitor-content check in the card and handoff", () => {
  for (const [kind, excerpt] of [["empty_shell", "main: No visible text, media or form in the content area."], ["placeholder_copy", "main: Lorem ipsum dolor sit amet"], ["unresolved_template", "meta: #location#"]]) {
    const item = customerCard("visible_template_content", [{ page_url: "/activities/", status: 200, issue_type: kind, excerpt }], {
      priority: "high", evidence_class: "confirmed_problem", action_priority: "important",
    });
    assert.match(item.title, /page source/);
    assert.match(item.whatToChange, /after it loads/);
    assert.match(item.whatToChange, /Correct any unfinished title or description/);
    assert.match(item.whatToChange, /fix its content or template/);
    assert.equal(item.priority, "high");
    assert.equal(item.evidenceClass, "confirmed_problem");
    assert.equal(item.actionPriority, "important");
    assert.equal(customerRepairObservationRows(item, origin)[0].valueLabel, excerpt);
    const handoff = buildScanHandoff({ scanRecord: { website_url: origin }, cards: [item] });
    assert.equal(handoff.fixes[0].what_to_change, item.whatToChange);
  }
});

test("archived explanations cannot turn a source observation into a claim about visitors", () => {
  const original = {
    rule: "visible_template_content",
    explanation: "Visitors see an empty page.",
    plain_english_explanation: "The page is blank for every visitor.",
    recommendation: "Replace the whole page now.",
  };
  const shown = applyCustomerVocabulary(original);
  assert.match(shown.explanation, /HTML it received/);
  assert.doesNotMatch(shown.explanation, /for every visitor|visitors see/i);
  assert.match(shown.recommendation, /after it loads/);
  assert.match(shown.recommendation, /fix its content or template/);
});

test("the H1 count describes the source and an unrecorded count does not become zero", () => {
  const checked = customerCard("rendered_heading_review", [{ page_url: "/activities/", status: 200, h1_count: 0 }], {
    title: "Check the main heading in a browser", action_priority: "review", evidence_class: "opportunity",
  });
  assert.match(checked.title, /browser/);
  assert.equal(checked.actionPriority, "review");
  assert.equal(customerRepairObservationRows(checked, origin)[0].valueLabel, "H1 count in the source HTML: 0");
  const unknown = customerCard("rendered_heading_review", [{ page_url: "/activities/", status: 200, h1_count: null, excerpt: "Check the rendered heading" }]);
  assert.equal(customerRepairObservationRows(unknown, origin)[0].valueLabel, "Check the rendered heading");
});

test("missing preferred addresses and existing addresses reported to redirect need different checks", () => {
  const missing = customerCard("canonical_missing", [{ page_url: "/activities/", status: 200, canonical_url: "" }]);
  assert.match(missing.whatToChange, /which address should appear in search/);
  assert.match(missing.whatToChange, /after it loads and its HTTP headers/);
  assert.match(customerRepairObservationRows(missing, origin)[0].valueLabel, /source HTML: missing/);
  const unknown = customerCard("canonical_missing", [{ page_url: "/activities/", status: 200, canonical_url: null, excerpt: "Value unavailable" }]);
  assert.equal(customerRepairObservationRows(unknown, origin)[0].valueLabel, "Value unavailable");
  const redirect = customerCard("canonical_target_redirect", []);
  assert.match(redirect.whatToChange, /including its trailing slash/);
  assert.match(redirect.whatToChange, /update the existing setting/);
  assert.match(redirect.whatToChange, /returns 200 at the intended address, keep the setting/);
  assert.doesNotMatch(redirect.whatToChange, /\badd\b/i);
});

test("canonical redirect confirmation requires the declared address and a matching first redirect for each listed page", () => {
  const source = "https://example.com/location/";
  const target = "https://example.com/Preferred/";
  const destination = "https://example.com/new/";
  const sample = { page_url: source, canonical_url: target, status: 200 };
  const hop = { url: target, status: 301, location: destination };
  const fetch = { requested_url: target, redirect_chain: [hop], final_url: destination, final_status: 200 };
  function row(samples, fetches, fields = {}) {
    return buildRepairCard({
      rule: "canonical_target_redirect", evidence_class: "confirmed_problem", action_priority: "fix_first",
      current_value: target + " — HTTP 301 — redirects to " + destination, affected_pages: [source],
      raw_finding: { repair_observation_samples: samples, redirect_fetch_evidence_samples: fetches },
      ...fields,
    });
  }
  for (const candidate of [
    row([], []),
    row([sample], []),
    row([], [fetch]),
    row([sample], [{ ...fetch, requested_url: target.slice(0, -1), redirect_chain: [{ ...hop, url: target.slice(0, -1) }] }]),
    row([sample], [{ ...fetch, requested_url: target.toLowerCase() }]),
    row([sample], [{ ...fetch, redirect_chain: [{ ...hop, status: 200 }, hop] }]),
    row([sample], [{ ...fetch, redirect_chain: [{ ...hop, status: 304 }] }]),
    row([sample], [{ ...fetch, redirect_chain: [{ ...hop, location: "" }] }]),
    row([sample], [{ ...fetch, redirect_chain: [] }, fetch]),
    row([sample, { ...sample, canonical_url: target + "different" }], [fetch]),
    row([sample], [fetch], { page_count: 7 }),
    row([{ ...sample, page_url: "https://example.com/other/" }], [fetch]),
    row([sample], [fetch], { affected_pages_complete: false }),
  ]) {
    assert.equal(candidate.evidenceClass, "needs_verification");
    assert.equal(candidate.actionPriority, "review");
  }
  const verified = row([sample], [fetch]);
  assert.equal(verified.evidenceClass, "confirmed_problem");
  assert.equal(verified.actionPriority, "fix_first");
});

test("a verified full report can attest a complete canonical redirect group beyond the display sample", () => {
  const addresses = Array.from({ length: 25 }, (_, index) => `https://example.com/locations/${index}/`);
  const row = {
    fix_id: "redirect", scan_run_id: "scan", fix_list_id: "list", project_id: "project",
    rule: "canonical_target_redirect", rule_definition_version: "canonical_target_redirect_v1_exact_declared_first_hop_all_affected",
    evidence_class: "confirmed_problem", evidence_status: "confirmed", verification_state: "verified",
    action_priority: "fix_first", repair_snapshot_contract_complete: true, affected_pages: addresses.slice(0, 10), page_count: 25,
  };
  function report(rows, fields = {}) {
    return { id: "scan", scan_id: "scan", fix_list_id: "list", project_id: "project", status: "complete",
      authority_verified: true, customer_access: "full", release_gate_eligible: true, is_authoritative: true, recommendations: rows,
      ...fields };
  }
  const full = report([row]);
  const original = JSON.stringify(full);
  assert.equal(buildRepairCards(full.recommendations, full, "scan")[0].evidenceClass, "confirmed_problem");
  assert.equal(JSON.stringify(full), original);
  assert.equal(buildRepairCards([row], full, "scan")[0].evidenceClass, "needs_verification");
  assert.equal(buildRepairCards(full.recommendations, full, "another")[0].evidenceClass, "needs_verification");
  assert.equal(buildRepairCard(row).evidenceClass, "needs_verification");
  for (const fields of [{ customer_access: "preview" }, { authority_verified: false }, { is_authoritative: false },
    { release_gate_eligible: false }, { score_is_provisional: true }, { evidence_quality_blocking: true }, { project_id: "other" }]) {
    const restricted = report([row], fields);
    assert.equal(buildRepairCards(restricted.recommendations, restricted, "scan")[0].evidenceClass, "needs_verification");
  }
  for (const fields of [{ rule_definition_version: "" }, { rule_definition_version: "unknown" }, { scan_run_id: "other" },
    { fix_list_id: "other" }, { project_id: "other" }, { verification_state: "unverified" }, { evidence_status: "pending" },
    { repair_snapshot_contract_complete: false }, { affected_page_count_is_lower_bound: true }]) {
    const conflicting = report([{ ...row, ...fields }]);
    assert.equal(buildRepairCards(conflicting.recommendations, conflicting, "scan")[0].evidenceClass, "needs_verification");
  }
});
