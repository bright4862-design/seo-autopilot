import { LIMITED_RESULT_INTEGRITY_VERSION } from "./limitedResultIntegrity.js";

/** Select a short, varied first screen from the server's existing priority order. */
const id = fix => String(fix?.fix_id || fix?.issue_id || fix?.id || "");
const root = fix => String(fix?.root_cause_id || fix?.raw_finding?.root_cause_id || fix?.rule || "");
const template = fix => String(fix?.template_key || fix?.page_template_family || fix?.raw_finding?.template_key || "");
const ownerCanDo = fix => {
  if (fix?.requires_developer === true || fix?.raw_finding?.requires_developer === true) return false;
  const role = [fix?.who_can_do_this, fix?.who_does_it, fix?.implementation_owner, fix?.raw_finding?.implementation_owner]
    .map(value => String(value || "").trim().toLowerCase()).find(Boolean);
  // Effort alone cannot establish that the owner can perform the work.
  return ["you", "owner", "business_owner", "site_owner", "you_or_your_web_person", "you or your web person"].includes(role);
};
const rank = fix => Number.isFinite(Number(fix?.canonical_action_rank)) && Number(fix?.canonical_action_rank) > 0 ? Number(fix.canonical_action_rank) : Number.MAX_SAFE_INTEGER;
const compatible = (fix, chosen) => !chosen.some(other => id(other) === id(fix) || (root(fix) && root(other) === root(fix)) || (template(fix) && template(other) === template(fix)));

function isActionable(fix) {
  return fix.action_priority !== "review"
    && fix.evidence_status !== "needs_verification"
    && fix.verification_state !== "needs_verification";
}

function actionBand(fix) {
  if (fix.action_priority === "fix_first") return 0;
  if (fix.action_priority === "important") return 1;
  return 2;
}

const factorScore = fix => {
  const value = fix?.stage3_priority_factors?.priority_factor_score ?? fix?.raw_finding?.stage3_delivery?.priority_factors?.priority_factor_score;
  return typeof value === "number" && Number.isFinite(value) ? value : null;
};
const limitedPriority = new Map([["critical", 0], ["high", 1], ["medium", 2], ["low", 3]]);

export function topFixIds(fixes = [], { handoff } = {}) {
  const roots = new Map((Array.isArray(handoff?.fixes) ? handoff.fixes : [])
    .filter(fix => typeof fix?.rule_id === "string" && typeof fix?.root_cause_id === "string" && fix.root_cause_id.trim())
    .map(fix => [fix.rule_id, fix.root_cause_id]));
  // Stage3 retains verified root identities in its signed handoff source.
  const candidates = fixes.map(fix => roots.has(id(fix))
    ? { ...fix, root_cause_id: fix?.root_cause_id || fix?.raw_finding?.root_cause_id || roots.get(id(fix)) }
    : fix);
  const ordered = candidates
    .filter(fix => id(fix) && isActionable(fix))
    .sort((a, b) => actionBand(a) - actionBand(b)
      || (factorScore(b) ?? -Infinity) - (factorScore(a) ?? -Infinity)
      || rank(a) - rank(b));
  const selected = [];
  for (const fix of ordered) {
    if (compatible(fix, selected)) selected.push(fix);
    if (selected.length === 3) break;
  }
  if (!selected.some(ownerCanDo)) {
    const owner = ordered.find(ownerCanDo);
    if (owner) {
      // The owner action takes one slot. Drop conflicting root/template cards,
      // then refill in priority order while preserving that actionable step.
      const withOwner = [owner, ...selected.filter(fix => compatible(fix, [owner]))].slice(0, 3);
      for (const fix of ordered) {
        if (withOwner.length === 3) break;
        if (compatible(fix, withOwner)) withOwner.push(fix);
      }
      // An owner task may use a discretionary slot, but must preserve urgent work.
      const keepsUrgentFixes = selected.every(fix => actionBand(fix) !== 0 || withOwner.includes(fix));
      if (actionBand(owner) === 0 || keepsUrgentFixes) selected.splice(0, selected.length, ...withOwner);
    }
  }
  return selected.sort((a, b) => ordered.indexOf(a) - ordered.indexOf(b)).map(id);
}

export function withFirstFixes(projection, run = {}, verifiedItems = []) {
  if (run.page_cap !== undefined && projection.result_integrity_verified && !projection.authority_verified) {
    // Only v5 binds the report's raw redirect evidence. Older seals cover
    // priority, rule and evidence status, but cannot attest this exception.
    const hasReportEvidence = run.result_integrity_version === LIMITED_RESULT_INTEGRITY_VERSION;
    const fixes = (projection.fixItems || []).filter(fix => {
      const raw = fix.raw_finding;
      const destination = raw?.redirect_fetch_evidence;
      return !(hasReportEvidence && fix.rule === "redirect_chain" && fix.evidence_status === "confirmed"
        && raw?.non_scoring === true && destination?.classification === "redirect_to_usable_page"
        && destination.final_status === 200);
    }).map(({ fix_id, rule, priority, evidence_status }) => ({ fix_id, rule, priority, evidence_status }));
    fixes.sort((left, right) => (limitedPriority.get(left.priority) ?? 4) - (limitedPriority.get(right.priority) ?? 4));
    return { ...projection, top_fix_ids: topFixIds(fixes) };
  }
  if (run.page_cap !== undefined && projection.authority_verified) {
    const handoff = run?.health_score_explanation?.stage3_delivery?.handoff_v2_source;
    let visible = projection.fixItems || [];
    if (projection.access === "preview") {
      // Preview rows omit verification details. Check the sealed source without
      // returning its private fields or selecting beyond the visible preview.
      const rows = Array.isArray(verifiedItems) ? verifiedItems : [];
      const actionableIds = new Set(rows.filter(fix => id(fix) && isActionable(fix)).map(id));
      visible = visible.filter(fix => actionableIds.has(id(fix)));
    }
    return { ...projection, top_fix_ids: topFixIds(visible, { handoff }) };
  }
  return projection;
}
