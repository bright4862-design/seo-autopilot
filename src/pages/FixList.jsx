import React, { useEffect, useId, useMemo, useRef, useState } from "react";
import { useNavigate, useSearchParams } from "react-router-dom";
import { Check, ChevronDown, Copy, Download, ExternalLink, FileText } from "lucide-react";

import { isRateLimitFinding, shouldUseLegacyRateLimitPresentation } from "@/lib/reviewContract";
import { getScanRunWithFixList, getScanComparison, listAccountScanRuns } from "@/lib/scanRuns";
import { customerRecoveryFailure } from "@/lib/scanRuns";
import { ACTIVE_SCAN_RUN_STATUSES } from "@/lib/scanRunIdentity";
import { UNLOCK_PRICE_LABEL } from "@/lib/access";
import UnlockAccessButton from "@/components/billing/UnlockAccessButton";
import { CUSTOMER_BOUNDARY_EVENT } from "@/lib/customerBrowserCache";
import ScoreRing from "@/components/fixlist/ScoreRing";
import RecentScanRow from "@/components/fixlist/RecentScanRow";
import RepairWorkSurface from "@/components/fixlist/RepairWorkSurface";
import CustomerRepairGuidance from "@/components/fixlist/CustomerRepairGuidance";
import ScanComparisonPanel from "@/components/fixlist/ScanComparisonPanel";
import ExplicitPassedChecks from "@/components/fixlist/ExplicitPassedChecks";
import SuggestedFix from "@/components/fixlist/SuggestedFix";
import GeoReadinessPanel from "@/components/fixlist/GeoReadinessPanel";
import { deleteScanRun } from "@/lib/scanHistory";
import { prepareCustomerFixes, priorityBucket } from "@/lib/fixRanking";
import { buildRepairWorkSurfacePresentation } from "@/lib/repairWorkSurfacePresentation";
import { applyCustomerVocabulary, customerPriorityLabel, customerScopeRelationshipLabel } from "@/lib/fixVocabulary";
import { repairSuggestion } from "@/lib/repairSuggestions";
import {
  buildRepairCards,
  isFullAuthoritativeScan,
  withRepeatedTitleScopeHints,
  customerEvidenceGroupHeading,
  customerEvidenceGroupRows,
  customerRedirectEvidenceRows,
  customerRepairObservationRows,
} from "@/lib/repairCardModel";
import { evidenceLink, evidenceIdentityOptions } from "@/lib/evidenceUrl";
import { serializeAffectedUrlsCsv, serializeAffectedUrlsText } from "@/lib/affectedUrlExport";
import { buildScanHandoff, scanHandoffFilename, serializeScanHandoff } from "@/lib/scanHandoff";
import { buildCustomerRepairPlan } from "@/lib/customerRepairPlan";
import { checkedFolderRows, scanCoverageDisclosure } from "@/lib/scanCoverageDisclosure";
import { trackEvent } from "@/lib/analytics";
import { samplingDisclosure } from "@/lib/samplingDisclosure";
import { displayPathPrefix, focusedPathSections, focusedSectionOnboardingPath, orderFocusedScanHistory } from "@/lib/focusedScanScope";
import { buildPageAccounting } from "@/lib/pageAccounting";
import { customerSafeLimitationLine, durableScanStatePresentation } from "@/lib/durableScanStatePresentation";
import { readSiteOwnership, resolveScanOwnership } from "@/lib/siteOwnershipPolicy";
import { confirmedScanPageLimit, pageCapFromRecord, inventoryCoverageLine, optionalChecksNotice, savedReportCoverageNote, serverSelectedPriorityCards } from "@/lib/scanPresentation";
import { healthScoreExplanation } from "@/lib/healthScoreExplanation";

const CMS_OPTIONS = [
  { value: "wordpress", label: "WordPress" },
  { value: "squarespace", label: "Squarespace" },
  { value: "wix", label: "Wix" },
  { value: "shopify", label: "Shopify" },
  { value: "webflow", label: "Webflow" },
  { value: "framer", label: "Framer" },
  { value: "godaddy", label: "GoDaddy" },
  { value: "joomla", label: "Joomla" },
  { value: "custom", label: "Custom / Not sure" },
];

const CATEGORY_LABELS = {
  "404_error": "Broken page",
  broken_page: "Broken page",
  blocked_page: "Scan coverage",
  blocked_page_429: "Scan coverage",
  scanner_blocked: "Scan coverage",
  meta_title: "Search title",
  meta_description: "Search description",
  duplicate_content: "Duplicate search text",
  canonical: "Canonical / duplicate page setting",
  schema: "Trust signals",
  thin_content: "Page content",
  web_dev: "Website setup",
  image_alt_text: "Images",
  alt_text: "Images",
  internal_link: "Internal links",
  performance: "Performance",
  performance_hint: "Performance",
  js_rendering: "JavaScript rendering",
  indexability: "Indexability",
  social_metadata: "Social sharing",
};

const ENERGY_PATH_HINTS = ["energie", "énergie", "electricite", "électricité", "gaz", "fournisseur", "kwh", "tarif"];
const CREDIT_PATH_HINTS = ["rachat-de-credits", "rachat-de-credit", "credit", "crédit", "credits", "crédits", "pret", "prêt", "emprunt"];

export const PRIORITY_SUMMARY_VERSION = "priority_summary_v1_action_band_consistent";
export const COUNT_COPY_VERSION = "count_copy_v2_agreeing_verbs";

const CUSTOMER_RECOVERY_COPY = Object.freeze({
  unauthorized: {
    title: "Sign in again to open this scan",
    detail: "Your session could not be confirmed. Sign in again, then reopen the saved scan from your account.",
    action: "login",
  },
  not_found: {
    title: "Scan not found",
    detail: "This scan does not exist or is not available to this signed-in account. No other scan has been substituted.",
    action: "history",
  },
  access_conflict: {
    title: "We couldn't confirm this account's access",
    detail: "Your saved scan has not been replaced or removed. Contact support and include the reference below so the access record can be checked.",
    action: "support",
  },
  unavailable: {
    title: "This saved scan is temporarily unavailable",
    detail: "We couldn't reach the saved result service. Your scan has not been removed; try loading it again.",
    action: "retry",
  },
  release_mismatch: {
    title: "Your result is waiting for an app update",
    detail: "The scan finished, but the result service and this app are on different release versions. Your scan is saved; try loading it again after the update completes.",
    action: "retry",
  },
  authority_invalid: {
    title: "We couldn't verify this saved result",
    detail: "The result did not match its server verification seal, so no fix details are being shown. Contact support and include the reference below.",
    action: "support",
  },
  not_authoritative: {
    title: "This scan has no verified result",
    detail: "The scan did not produce a result that passed the release checks, so no fix details are being shown. You can run a fresh scan.",
    action: "new_scan",
  },
  load_failed: {
    title: "We couldn't load this saved scan",
    detail: "An unexpected error interrupted the read. Your saved scan has not been replaced; try loading it again.",
    action: "retry",
  },
});

/**
 * The same failure kind describes two different things depending on what was
 * being read: one saved scan, or the account's whole saved-scan history. Only
 * the button label varied by target before, so a history read that failed for
 * the entire account told the customer "your saved scan has not been replaced"
 * -- singular, about a record they had not asked for -- above a button offering
 * to retry loading saved scans, plural.
 *
 * Only the kinds a history read can actually produce are overridden.
 * getCustomerScanResult's list actions raise unauthorized and
 * result_load_failed, and transport failures classify as unavailable. Anything
 * else falls back to the single-scan wording rather than inventing copy for a
 * state that cannot be reached.
 */
const CUSTOMER_RECOVERY_HISTORY_COPY = Object.freeze({
  unauthorized: {
    title: "Sign in again to see your saved scans",
    detail: "Your session could not be confirmed. Sign in again to load the scans saved to your account.",
    action: "login",
  },
  unavailable: {
    title: "Your saved scans are temporarily unavailable",
    detail: "We couldn't reach the saved result service. None of your scans have been removed; try loading them again.",
    action: "retry",
  },
  load_failed: {
    title: "We couldn't load your saved scans",
    detail: "An unexpected error interrupted the read. Your saved scans have not been changed; try loading them again.",
    action: "retry",
  },
});

export function resolveRecoveryCopy(kind, target) {
  if (target !== "history") return CUSTOMER_RECOVERY_COPY[kind] || CUSTOMER_RECOVERY_COPY.load_failed;
  // A known kind with no history override keeps its own accurate meaning; only
  // an unrecognized one falls through, and it must land on the account-wide
  // catch-all rather than back on the singular copy this exists to avoid.
  return CUSTOMER_RECOVERY_HISTORY_COPY[kind]
    || CUSTOMER_RECOVERY_COPY[kind]
    || CUSTOMER_RECOVERY_HISTORY_COPY.load_failed;
}

export default function FixList() {
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const requestedScanId = searchParams.get("scan_id") || "";
  const [scanRecord, setScanRecord] = useState(null);
  const [requestedScanState, setRequestedScanState] = useState(requestedScanId ? "loading" : "idle");
  const [requestedScanFailure, setRequestedScanFailure] = useState(null);
  const [reloadToken, setReloadToken] = useState(0);
  // Survive effect re-runs: a poll re-runs the effect, so "have we already
  // loaded this exact scan?" cannot live in the effect's own scope.
  const loadedScanIdRef = useRef("");
  const pollTimerRef = useRef(0);
  const [selectedCms, setSelectedCms] = useState("custom");
  const [recentScans, setRecentScans] = useState([]);
  const [recentScansState, setRecentScansState] = useState(requestedScanId ? "idle" : "loading");
  const [recentScansFailure, setRecentScansFailure] = useState(null);
  const [historyReloadToken, setHistoryReloadToken] = useState(0);
  const [deletingScanId, setDeletingScanId] = useState("");
  useEffect(() => {
    let cancelled = false;

    // A background reread must never blank the view. Polling used to call
    // applyRecord(null) on every tick, so an active scan visibly alternated
    // between its real status and "Loading this scan…" with a "no scan" debug
    // footer every 2.5 seconds. The record is now cleared only when the scan
    // being viewed actually changes, when there is no scan id, or when the
    // customer/auth boundary is cleared.
    const isBackgroundRead = loadedScanIdRef.current === requestedScanId && Boolean(requestedScanId);

    function applyRecord(next) {
      if (cancelled) return;
      setScanRecord(next);
      if (next?.cms_platform) setSelectedCms(normalizeCmsValue(next.cms_platform));
    }

    function clearRecord() {
      if (cancelled) return;
      loadedScanIdRef.current = "";
      setScanRecord(null);
    }

    async function loadRequestedScan() {
      if (!requestedScanId) {
        clearRecord();
        setRequestedScanFailure(null);
        setRequestedScanState("idle");
        return;
      }
      // "Loading this scan…" is an initial-load state only.
      if (!isBackgroundRead) {
        clearRecord();
        setRequestedScanFailure(null);
        setRequestedScanState("loading");
      }

      const durableBundle = await getScanRunWithFixList(requestedScanId);
      if (cancelled) return;
      // Never substitute another scan for the one that was requested.
      const isExactScan = String(durableBundle?.run?.id || "") === String(requestedScanId);
      if (durableBundle?.ok === true && durableBundle?.run && isExactScan) {
        loadedScanIdRef.current = requestedScanId;
        applyRecord(normalizeDurableScanBundle(durableBundle));
        setRequestedScanFailure(null);
        setRequestedScanState("loaded");
        // Polling stops as soon as the run reaches a terminal state.
        if (ACTIVE_SCAN_RUN_STATUSES.has(String(durableBundle.run.status || ""))) {
          pollTimerRef.current = window.setTimeout(() => {
            if (!cancelled) setReloadToken((value) => value + 1);
          }, 2500);
        }
        return;
      }

      const failure = durableBundle?.ok === false
        ? durableBundle
        : customerRecoveryFailure({ error_code: "result_load_failed" }, `result:${requestedScanId}`);

      // A transient read error during polling must not erase the last exact,
      // proof-verified record. Keep it visible, explain the refresh failure,
      // and retry. Integrity, access, auth, and not-found failures clear it.
      if (
        isBackgroundRead
        && loadedScanIdRef.current === requestedScanId
        && failure.retryable === true
      ) {
        setRequestedScanFailure(failure);
        setRequestedScanState("loaded");
        pollTimerRef.current = window.setTimeout(() => {
          if (!cancelled) setReloadToken((value) => value + 1);
        }, 2500);
        return;
      }
      clearRecord();
      setRequestedScanFailure(failure);
      setRequestedScanState(failure.kind);
    }

    function clearProtectedView(event) {
      const reason = String(event?.detail?.reason || "");
      window.clearTimeout(pollTimerRef.current);
      if (!requestedScanId) {
        loadedScanIdRef.current = "";
        setScanRecord(null);
        setRequestedScanFailure(null);
        setRequestedScanState("idle");
        return;
      }

      // Only a real authentication boundary is allowed to declare the current
      // protected view unavailable without another server read. Project/cache
      // changes are not evidence that this exact ScanRun disappeared: reload
      // the requested scan_id and let getCustomerScanResult enforce ownership.
      if (["auth_expired", "session_cleared", "logout"].includes(reason)) {
        cancelled = true;
        loadedScanIdRef.current = "";
        setScanRecord(null);
        const failure = customerRecoveryFailure({ error_code: "unauthorized" }, `result:${requestedScanId}`);
        setRequestedScanFailure(failure);
        setRequestedScanState(failure.kind);
        return;
      }

      // Account switches clear any previously rendered protected data before
      // re-reading. Same-owner project/cache changes may keep the last exact
      // record visible while the new server-authorized read is in flight.
      if (reason === "account_switch") {
        loadedScanIdRef.current = "";
        setScanRecord(null);
        setRequestedScanState("loading");
      }
      setRequestedScanFailure(null);
      setReloadToken((value) => value + 1);
    }

    loadRequestedScan();
    window.addEventListener(CUSTOMER_BOUNDARY_EVENT, clearProtectedView);
    return () => {
      cancelled = true;
      window.clearTimeout(pollTimerRef.current);
      window.removeEventListener(CUSTOMER_BOUNDARY_EVENT, clearProtectedView);
    };
  }, [requestedScanId, reloadToken]);

  useEffect(() => {
    let cancelled = false;

    if (requestedScanId) {
      setRecentScans([]);
      setRecentScansFailure(null);
      setRecentScansState("idle");
      return undefined;
    }

    async function loadRecentScans() {
      setRecentScansFailure(null);
      setRecentScansState("loading");
      try {
        const historyResult = await listAccountScanRuns(20);
        if (cancelled) return;
        if (historyResult?.ok !== true) {
          const failure = historyResult?.ok === false
            ? historyResult
            : customerRecoveryFailure({ error_code: "result_load_failed" }, "history:account");
          setRecentScans([]);
          setRecentScansFailure(failure);
          setRecentScansState(failure.kind);
          return;
        }
        setRecentScans((historyResult.runs || []).map(toRecentScanSummary).filter(Boolean));
        setRecentScansFailure(null);
        setRecentScansState("loaded");
      } catch (error) {
        if (cancelled) return;
        const failure = customerRecoveryFailure(error, "history:account");
        console.warn("Saved scan history read failed.", failure.kind, failure.support_reference);
        setRecentScans([]);
        setRecentScansFailure(failure);
        setRecentScansState(failure.kind);
      }
    }

    function clearRecentScans(event) {
      cancelled = true;
      setRecentScans([]);
      const reason = String(event?.detail?.reason || "");
      if (["auth_expired", "session_cleared"].includes(reason)) {
        const failure = customerRecoveryFailure({ error_code: "unauthorized" }, "history:session");
        setRecentScansFailure(failure);
        setRecentScansState(failure.kind);
        return;
      }
      setRecentScansFailure(null);
      setRecentScansState("idle");
    }

    loadRecentScans();
    window.addEventListener(CUSTOMER_BOUNDARY_EVENT, clearRecentScans);
    return () => {
      cancelled = true;
      window.removeEventListener(CUSTOMER_BOUNDARY_EVENT, clearRecentScans);
    };
  }, [requestedScanId, historyReloadToken]);

  const recommendations = useMemo(() => prepareCustomerPageRecommendations(scanRecord), [scanRecord]);
  const pages = useMemo(() => getPages(scanRecord), [scanRecord]);
  const healthScore = getHealthScore(scanRecord);
  const scoreUnavailable = isHealthScoreUnavailable(scanRecord);
  const pagesScanned = getPagesScanned(scanRecord, pages);
  const pagesFound = getPagesFound(scanRecord);
  const observedScanCoverage = useMemo(() => scanCoverageDisclosure(scanRecord), [scanRecord]);
  const locked = scanRecord?.customer_access === "locked";
  const preview = scanRecord?.customer_access === "preview";
  const previewComplete = Boolean(
    preview
    && scanRecord?.status === "complete"
    && scanRecord?.authority_verified === true
  );
  // An authoritative result and a verified limited result are both readable;
  // only the first is authoritative. Keeping them as two conditions rather than
  // relaxing one is what stops a provisional scan from being read as complete.
  const hasAuthoritativeScan = Boolean(
    scanRecord
    && scanRecord.authority_verified === true
    && scanRecord.status === "complete"
    && scanRecord.release_gate_eligible === true
    && scanRecord.is_authoritative === true
    && scanRecord.score_is_provisional !== true
    && scanRecord.evidence_quality_blocking !== true
  );
  const hasVerifiedLimitedScan = Boolean(
    scanRecord
    && scanRecord.result_integrity_verified === true
    && scanRecord.status === "limited"
    && scanRecord.release_gate_eligible !== true
    && scanRecord.authority_verified !== true
    && (scanRecord.recommendations?.length || 0) > 0
  );
  const hasUsefulScan = hasAuthoritativeScan || hasVerifiedLimitedScan;
  const noHighConfidenceFindings = isNoHighConfidenceFindings(scanRecord, recommendations);
  const storedNextBestStep = getNextBestStep(scanRecord, noHighConfidenceFindings);
  const websiteKey = websiteKeyOf(scanRecord);
  const websiteHost = safeHostname(scanRecord?.website_url) || websiteKey || "";

  // Until customer workflow state has a durable, authorized mutation path,
  // every saved recommendation remains part of the reloadable work surface.
  const active = recommendations;
  const repairWorkSurface = buildRepairWorkSurfacePresentation({
    snapshotItems: recommendations,
    visibleItems: active,
    scan: scanRecord,
    initialFixFirstLimit: 3,
  });
  const repairPresentation = repairWorkSurface.presentation;
  const rawCustomerRepairCards = useMemo(
    () => repairPresentation.canonical === true ? buildRepairCards(active, scanRecord, requestedScanId) : [],
    [active, repairPresentation.canonical, scanRecord, requestedScanId],
  );
  const customerRepairPlan = useMemo(
    () => buildCustomerPageRepairPlan(rawCustomerRepairCards, storedNextBestStep),
    [rawCustomerRepairCards, storedNextBestStep],
  );
  const customerRepairCards = customerRepairPlan.cards;
  const nextBestStep = repairPresentation.canonical === true
    ? customerRepairPlan.nextBestStep
    : storedNextBestStep;
  const displayedRepairCount = repairPresentation.canonical === true ? customerRepairCards.length : active.length;
  const legacyActive = repairPresentation.canonical || repairPresentation.unsupported ? [] : repairPresentation.legacyItems;
  const topPriorities = legacyActive.slice(0, 3);
  const remaining = legacyActive.slice(3);
  const moreImportant = remaining.filter((item) => priorityBucket(item.priority) === "fix_first");
  const improveNext = remaining.filter((item) => priorityBucket(item.priority) === "improve_next");
  const worthChecking = remaining.filter((item) => priorityBucket(item.priority) === "worth_checking");
  const shownTopPriorities = topPriorities;
  const limitationNote = getLimitationNote(scanRecord);
  const summaryItems = repairPresentation.canonical === true ? customerRepairCards : recommendations;
  const summary = hasUsefulScan ? getBestSummary(scanRecord, pagesScanned, pagesFound, summaryItems) : "";
  const sampleCoverage = hasUsefulScan ? samplingDisclosure(scanRecord) : null;
  // What an assistant reading the export must not overclaim. Each of these is
  // already stated on this page; carrying them into the file is what stops a
  // model from answering confidently for pages nobody looked at.
  const handoffLimitations = useMemo(() => {
    const notes = [limitationNote, sampleCoverage?.unsampledSummary];
    if (pagesFound > pagesScanned && pagesScanned > 0) {
      notes.push(`This scan checked ${formatCount(pagesScanned)} of the ${formatCount(pagesFound)} pages found on this site. Pages outside that sample were not examined, so nothing here describes them.`);
    }
    return notes.map((note) => cleanString(note)).filter(Boolean);
  }, [limitationNote, sampleCoverage?.unsampledSummary, pagesFound, pagesScanned]);
  const focusedRescanTarget = scanRecord?.scope_type === "path_prefix"
    ? focusedSectionOnboardingPath(scanRecord?.parent_scan_id, {
        requested_origin: scanRecord?.requested_origin || scanRecord?.website_url,
        requested_path_prefix: scanRecord?.requested_path_prefix || scanRecord?.path_prefix,
        discovered_from: scanRecord?.discovered_from || "sitemap",
      })
    : "";
  const focusedSections = useMemo(
    () => hasAuthoritativeScan
      && !String(scanRecord?.scope_type || "").trim()
      && !String(scanRecord?.path_prefix || scanRecord?.requested_path_prefix || "").trim()
      ? focusedPathSections(scanRecord)
      : [],
    [hasAuthoritativeScan, scanRecord],
  );
  const pageAccounting = useMemo(
    () => buildPageAccounting(scanRecord, focusedSections),
    [scanRecord, focusedSections],
  );
  const showPageAccounting = Boolean(
    hasAuthoritativeScan
    && pageAccounting.total > pageCapFromRecord(scanRecord)
    && !String(scanRecord?.scope_type || "").trim()
    && !String(scanRecord?.path_prefix || scanRecord?.requested_path_prefix || "").trim()
  );
  const fullResultLayout = Boolean(requestedScanId && hasUsefulScan && !locked && !previewComplete);
  const scanInProgress = ACTIVE_SCAN_RUN_STATUSES.has(scanRecord?.status);

  function retryRequestedScan() {
    setRequestedScanFailure(null);
    if (!scanRecord) setRequestedScanState("loading");
    setReloadToken((value) => value + 1);
  }

  async function handleDeleteScan(projectId, scanId) {
    setDeletingScanId(scanId);
    const result = await deleteScanRun(projectId, scanId);
    setDeletingScanId("");
    if (result.ok) setRecentScans((scans) => scans.filter((scan) => scan.id !== scanId));
  }

  function retryRecentScans() {
    setRecentScansFailure(null);
    setRecentScansState("loading");
    setHistoryReloadToken((value) => value + 1);
  }

  function handleRecoveryAction(action, target) {
    if (action === "retry") {
      if (target === "history") retryRecentScans();
      else retryRequestedScan();
      return;
    }
    if (action === "login") {
      navigate("/login", { replace: true });
      return;
    }
    if (action === "history") {
      navigate("/dashboard", { replace: true });
      return;
    }
    if (action === "new_scan") navigate("/onboarding");
  }


  return (
    <div className={`min-h-screen text-ink antialiased ${fullResultLayout ? "bg-[#F6F4EF] [&_.text-ink-faint]:text-ink-muted" : "bg-paper"}`}>
      <div className={`mx-auto px-5 pb-24 sm:px-6 ${fullResultLayout ? "max-w-[880px]" : "max-w-[680px]"}`}>
        {!fullResultLayout && !scanInProgress ? <div className="flex items-center justify-between pt-7">
          <div className="text-[15px] font-medium tracking-tight text-ink-muted">{websiteHost || ""}</div>
          <button
            type="button"
            onClick={() => previewComplete ? navigate("/billing") : navigate(focusedRescanTarget || "/onboarding")}
            className="rounded-full bg-ink px-4 py-2 text-[13px] font-medium text-paper transition-opacity hover:opacity-80 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ink"
          >
            {previewComplete ? "Unlock full access" : hasUsefulScan ? "Scan again" : "Run a scan"}
          </button>
        </div> : null}

        {requestedScanId && scanRecord && requestedScanFailure?.retryable === true ? (
          <CustomerRecoveryNotice failure={requestedScanFailure} onRetry={retryRequestedScan} />
        ) : null}

        {!requestedScanId ? (
          <RecentScansState
            scans={recentScans}
            state={recentScansState}
            failure={recentScansFailure}
            onAction={(action) => handleRecoveryAction(action, "history")}
            onScan={() => navigate("/onboarding")}
            onDelete={handleDeleteScan}
            deletingScanId={deletingScanId}
          />
        ) : requestedScanState === "loading" && !scanRecord ? (
          <RequestedScanState title="Loading this scan…" detail="FixList is reopening the exact saved scan from your account." />
        ) : requestedScanFailure && !scanRecord ? (
          <CustomerRecoveryState
            failure={requestedScanFailure}
            target="scan"
            onAction={(action) => handleRecoveryAction(action, "scan")}
          />
        ) : locked ? (
          <LockedResultState />
        ) : previewComplete ? (
          <PreviewResultState scanRecord={scanRecord} />
        ) : scanRecord && !hasUsefulScan ? (
          <RequestedScanState
            targetLabel={websiteHost}
            presentation={durableScanStatePresentation(scanRecord, {
              // What the customer told us before the scan decides whether a
              // blocked crawl reads as "open your firewall" or "ask whoever
              // runs the site". Read at render from the site's own key, so a
              // result opened later from history still gets the right advice.
              // The run's own answer first, the browser's only for runs saved
              // before the policy travelled on them. A scan reopened from history
              // on another device has no local answer to read.
              ownership: resolveScanOwnership(scanRecord, readSiteOwnership(scanRecord.website_url)),
            })}
            limitation={customerSafeLimitationLine(scanRecord)}
            reference={scanRecord.scan_id || scanRecord.id}
          />
        ) : hasUsefulScan ? (
          <>
            <CustomerResultsSummary
              scanRecord={scanRecord}
              websiteHost={websiteHost}
              healthScore={healthScore}
              scoreUnavailable={scoreUnavailable}
              pagesScanned={pagesScanned}
              pagesFound={pagesFound}
              repairCount={displayedRepairCount}
            >
              <div className="mt-5 flex flex-wrap items-start gap-2.5">
                {scanRecord?.customer_access === "full" && repairPresentation.canonical === true && customerRepairCards.length > 0 ? (
                  <ScanExportControls
                    scanRecord={scanRecord}
                    cards={customerRepairCards}
                    issues={active}
                    businessName={scanRecord?.business_name || websiteHost || "Your website"}
                    healthScore={healthScore}
                    scoreUnavailable={scoreUnavailable}
                    pagesScanned={pagesScanned}
                    pagesFound={pagesFound}
                    summary={summary}
                    nextBestStep={nextBestStep}
                    limitations={handoffLimitations}
                    geoReadiness={scanRecord?.geo_readiness}
                  />
                ) : null}
                <button
                  type="button"
                  onClick={() => navigate(focusedRescanTarget || "/onboarding")}
                  className="min-h-9 rounded-[10px] border border-hairline bg-white px-4 py-2 text-[13.5px] font-medium text-ink transition-colors hover:bg-paper focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ink"
                >
                  Scan again
                </button>
              </div>
              {!Array.isArray(scanRecord.top_fix_ids) ? <ScoreExplanation explanation={healthScoreExplanation(scanRecord)} /> : null}
            </CustomerResultsSummary>

            <OptionalChecksNotice scanRecord={scanRecord} />

            {displayedRepairCount === 0 ? (
              <p className="mt-6 max-w-[60ch] text-[14px] leading-relaxed text-ink-muted">
                {getHeroSub({ noHighConfidenceFindings, nextBestStep, activeCount: displayedRepairCount })}
              </p>
            ) : null}

            {limitationNote ? (
              <p className="mt-6 border-l-2 border-warnink/40 pl-3 text-[13.5px] leading-relaxed text-ink-muted">{limitationNote}</p>
            ) : hasVerifiedLimitedScan ? (
              <p className="mt-6 max-w-[60ch] border-l-2 border-warnink/40 pl-3 text-[13.5px] leading-relaxed text-ink-muted">
                This scan has limited evidence. These findings describe the pages we could check and do not establish a complete site result.
              </p>
            ) : null}

            {repairPresentation.unsupported ? (
              <div className="mt-12 rounded-2xl border border-hairline-soft bg-white/40 px-5 py-6">
                <h2 className="text-[20px] font-semibold tracking-tight">We can&rsquo;t safely display this saved FixList</h2>
                <p className="mt-2 max-w-[52ch] text-[14px] leading-relaxed text-ink-muted">
                  This saved scan uses a repair format this interface does not understand. No browser-ranked substitute is being shown. Run a fresh scan to create a compatible FixList.
                </p>
              </div>
            ) : repairPresentation.canonical === true ? (
              <CustomerCanonicalRepairs
                scanRecord={scanRecord}
                requestedScanId={requestedScanId}
                customerRepairCards={customerRepairCards}
              />
            ) : (
              <RepairWorkSurface
                {...repairWorkSurface}
                renderRow={({ item, suggestion }) => (
                  <FixRow
                    key={item.id}
                    item={item}
                    suggestion={suggestion}
                    cms={selectedCms}
                    embedded
                  />
                )}
              />
            )}

            {repairPresentation.legacySections?.length === 0 && shownTopPriorities.length > 0 ? (
              <>
                <SectionEyebrow label="Your priorities" count={shownTopPriorities.length} />
                <div className="mt-2">
                  {shownTopPriorities.map((item) => (
                    <FixRow key={item.id} item={item} cms={selectedCms} />
                  ))}
                </div>
              </>
            ) : null}

            {repairPresentation.legacySections?.length === 0 && moreImportant.length > 0 ? (
              <>
                <SectionEyebrow label="More important fixes" count={moreImportant.length} />
                <div className="mt-2">
                  {moreImportant.map((item) => (
                    <FixRow key={item.id} item={item} cms={selectedCms} />
                  ))}
                </div>
              </>
            ) : null}

            {repairPresentation.legacySections?.length === 0 && improveNext.length > 0 ? (
              <>
                <SectionEyebrow label="Improve next" count={improveNext.length} />
                <div className="mt-2">
                  {improveNext.map((item) => (
                    <FixRow key={item.id} item={item} cms={selectedCms} />
                  ))}
                </div>
              </>
            ) : null}

            {repairPresentation.legacySections?.length === 0 && worthChecking.length > 0 ? (
              <>
                <SectionEyebrow label="Worth checking" count={worthChecking.length} />
                <div className="mt-2">
                  {worthChecking.map((item) => (
                    <FixRow key={item.id} item={item} cms={selectedCms} />
                  ))}
                </div>
              </>
            ) : null}

            <details className="group/report mt-12 rounded-[14px] border border-hairline-soft bg-white" aria-labelledby="report-details-heading">
              <summary className="flex cursor-pointer list-none items-center justify-between gap-4 rounded-[14px] px-5 py-4 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ink [&::-webkit-details-marker]:hidden">
                <span>
                  <span id="report-details-heading" className="block text-[16px] font-semibold tracking-tight text-ink">Report details</span>
                  <span className="mt-1 block text-[12.5px] leading-relaxed text-ink-muted">What we checked, comparison with your last scan, and the experimental GEO assessment</span>
                </span>
                <ChevronDown aria-hidden="true" className="h-4 w-4 shrink-0 transition-transform group-open/report:rotate-180" />
              </summary>
              <div className="border-t border-hairline-soft px-5 pb-5 pt-5">
                <h2 className="text-[14px] font-semibold text-ink">What we checked</h2>
                {Array.isArray(scanRecord.top_fix_ids) ? <ScoreExplanation explanation={healthScoreExplanation(scanRecord)} /> : null}
                <p className="mt-2 max-w-[65ch] text-[13px] leading-relaxed text-ink-muted">
                  This scan checked {formatCount(pagesScanned)}{pagesFound > 0 ? ` of ${formatCount(pagesFound)} pages found` : " pages"}.
                  {pagesFound > pagesScanned ? " Pages outside that sample were not checked, so findings and page counts describe the collected evidence." : " Findings describe the evidence collected in this scan."}
                  {" "}Affected page groups can overlap and are not added into a site total.
                </p>
                {repairPresentation.canonical !== true && summary ? <p className="mt-3 text-[13px] leading-relaxed text-ink-muted">{summary}</p> : null}

            <CustomerScanComparison scanRecord={scanRecord} requestedScanId={requestedScanId} />

            <ExplicitPassedChecks scan={scanRecord} />

            <ObservedScanCoverage coverage={observedScanCoverage} folders={checkedFolderRows(scanRecord)} />

            {sampleCoverage ? (
              <details className="mt-5 max-w-[60ch] rounded-xl border border-hairline-soft bg-white/35 px-4 py-3">
                <summary className="cursor-pointer text-[12.5px] font-medium text-ink-muted underline decoration-hairline underline-offset-4">
                  How this scan chose what to look at
                </summary>
                <div className="mt-3 space-y-2 text-[12.5px] leading-relaxed text-ink-faint">
                  <p>
                    Route patterns: <span className="font-medium text-ink-muted">{sampleCoverage.routesSelected} of {sampleCoverage.routesDiscovered}</span> chosen for this scan
                    {sampleCoverage.localeVariantsCollapsed > 0
                      ? ` · ${formatCount(sampleCoverage.localeVariantsCollapsed)} additional URL${sampleCoverage.localeVariantsCollapsed === 1 ? "" : "s"} grouped under existing route patterns`
                      : ""}
                  </p>
                  {sampleCoverage.identityDiscovered > 0 ? (
                    <p>
                      Business-critical pages: <span className="font-medium text-ink-muted">{sampleCoverage.identitySelected} of {sampleCoverage.identityDiscovered}</span> chosen for this scan.
                    </p>
                  ) : null}
                  {sampleCoverage.marketSummary ? <p>{sampleCoverage.marketSummary}</p> : null}
                  {sampleCoverage.familySummary ? <p>{sampleCoverage.familySummary}</p> : null}
                  {sampleCoverage.notChosenSummary ? (
                    <p className="text-ink-muted">{sampleCoverage.notChosenSummary}</p>
                  ) : null}
                  <p>These are the pages this scan set out to check, up to its {pageCapFromRecord(scanRecord)}-page limit. The counts above the fix list say how many it reached.</p>
                </div>
              </details>
            ) : null}

            {showPageAccounting ? (
              <details className="mt-5 max-w-[60ch] rounded-xl border border-hairline-soft bg-white/35 px-4 py-3" aria-labelledby="pages-found-accounting">
                <summary id="pages-found-accounting" className="cursor-pointer text-[13px] font-medium text-ink">
                  Pages found
                </summary>
                <p className="mt-2 text-[13px] leading-relaxed text-ink-muted">
                  FixList found {scanRecord.inventory_capped === true || scanRecord.sampling_evidence?.inventory_capped === true ? "at least " : ""}{formatCount(pageAccounting.total)} pages. The counts below add up to that total; pages without a clear folder are kept in the final row.
                </p>
                <dl className="mt-4 divide-y divide-hairline-soft">
                  {pageAccounting.rows.map((row) => (
                    <div key={row.key} className="flex items-baseline justify-between gap-4 py-2.5 first:pt-1">
                      <dt className="min-w-0 text-[13px] text-ink-muted">
                        <span className="font-medium text-ink">{row.label}</span>
                        {row.path ? <span className="ml-2 break-all text-[12px] text-ink-faint">{displayPathPrefix(row.path)}</span> : null}
                      </dt>
                      <dd className="shrink-0 text-[13px] font-medium tabular-nums text-ink">{formatCount(row.count)}</dd>
                    </div>
                  ))}
                  <div className="flex items-baseline justify-between gap-4 py-2.5">
                    <dt className="text-[13px] font-semibold text-ink">Total pages found</dt>
                    <dd className="text-[13px] font-semibold tabular-nums text-ink">{formatCount(pageAccounting.total)}</dd>
                  </div>
                </dl>
                {pageAccounting.isPartial ? (
                  <p className="mt-3 text-[11.5px] leading-relaxed text-ink-faint">
                    The site only supplied a partial folder breakdown. The remaining pages are included above instead of being hidden from the total.
                  </p>
                ) : null}
              </details>
            ) : null}

            {focusedSections.length > 0 ? (
              <details className="mt-5 max-w-[60ch] rounded-xl border border-hairline-soft bg-white/35 px-4 py-3" aria-labelledby="sections-to-scan-next">
                <summary id="sections-to-scan-next" className="cursor-pointer text-[13px] font-medium text-ink">
                  Sections to scan next
                </summary>
                <p className="mt-2 text-[13px] leading-relaxed text-ink-muted">
                  Run a separate scan of up to {pageCapFromRecord(scanRecord)} pages in one of these suggested folders.
                </p>
                <div className="mt-4 divide-y divide-hairline-soft">
                  {focusedSections.map((section) => {
                    // "sampled" and "represented" were both computed from the
                    // URLs chosen before the crawl, so a section could read
                    // "30 sampled · 60% represented" on a scan that checked
                    // seven of its pages. A percentage is shown only where an
                    // outcome was actually recorded; a record that only knows
                    // what it intended says exactly that.
                    const checkedCoveragePercent = section.checkedCoverage === null
                      ? null
                      : Math.round(section.checkedCoverage * 100);
                    const target = focusedSectionOnboardingPath(scanRecord?.scan_id || scanRecord?.id, section);
                    return (
                      <div key={section.requested_path_prefix} className="flex flex-col gap-3 py-4 first:pt-1 sm:flex-row sm:items-center sm:justify-between">
                        <div className="min-w-0">
                          <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
                            <span className="text-[13px] font-medium text-ink">{section.label}</span>
                            <span className="break-all text-[12px] text-ink-faint">{displayPathPrefix(section.requested_path_prefix)}</span>
                          </div>
                          <p className="mt-1 text-[12px] leading-relaxed text-ink-faint">
                            {section.coverageEvidence === "checked"
                              ? `${formatCount(section.discovered)} found · ${formatCount(section.checked)} checked here · ${checkedCoveragePercent}% checked`
                              : `${formatCount(section.discovered)} found · ${formatCount(section.selected)} chosen for this scan`}
                          </p>
                        </div>
                        <button
                          type="button"
                          onClick={() => target && navigate(target)}
                          disabled={!target}
                          className="shrink-0 self-start rounded-full border border-hairline px-3.5 py-2 text-[12px] font-medium text-ink transition-colors hover:bg-ink/[0.035] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ink disabled:cursor-not-allowed disabled:opacity-40"
                        >
                          Scan this section separately
                        </button>
                      </div>
                    );
                  })}
                </div>
                <p className="mt-3 text-[11.5px] leading-relaxed text-ink-faint">
                  Each scan stays within the selected folder on this website.
                </p>
              </details>
            ) : null}

            <GeoReadinessPanel
              geoReadiness={scanRecord?.geo_readiness}
              customerAccess={scanRecord?.customer_access}
              cards={customerRepairCards}
              siteOrigin={scanRecord?.website_url}
              completedAt={scanRecord?.completed_at || scanRecord?.created_at}
            />

                <section className="mt-6 border-t border-hairline-soft pt-5">
                  <h2 className="text-[14px] font-semibold text-ink">How to read this list</h2>
                  <p className="mt-2 max-w-[65ch] text-[13px] leading-relaxed text-ink-muted">
                    Confirmed problems are supported by observed evidence. Suggestions may need review because the current setup could be intentional. A later scan can confirm a change only when it checks comparable pages and collects the required evidence.
                  </p>
                </section>
              </div>
            </details>


            {active.length > 0 && repairPresentation.canonical !== true ? <CmsPicker selectedCms={selectedCms} onChange={setSelectedCms} /> : null}
          </>
        ) : (
          <NoScanState onScan={() => navigate("/onboarding")} />
        )}

      </div>
    </div>
  );
}

function verifiedLimitedCoverageLine(record) {
  if (record.status !== "limited" || record.result_integrity_verified !== true || record.scan_coverage_verified !== true
    || record.authority_verified === true || record.release_gate_eligible === true) return "";
  const { usable_html_pages: usable, urls_attempted: attempted } = scanCoverageDisclosure(record);
  const found = record.pages_found;
  if (![usable, attempted, found].every(Number.isSafeInteger) || attempted < 1 || found < 1 || usable > attempted) return "";
  return `We evaluated ${formatCount(usable)} usable HTML ${usable === 1 ? "page" : "pages"}. FixList attempted ${formatCount(attempted)} ${attempted === 1 ? "URL" : "URLs"} and found ${formatCount(found)} ${found === 1 ? "page" : "pages"}.`;
}

export function CustomerResultsSummary({
  scanRecord = {}, websiteHost = "", healthScore = null, scoreUnavailable = true,
  pagesScanned = 0, pagesFound = 0, repairCount = 0, children,
}) {
  const limitedCoverage = verifiedLimitedCoverageLine(scanRecord);
  const pageLimit = confirmedScanPageLimit(scanRecord);
  const coverage = limitedCoverage || (pagesFound > 0
    ? inventoryCoverageLine({ ...scanRecord, pages_crawled: pagesScanned, pages_found: pagesFound })
    : `${formatCount(pagesScanned)} ${pagesScanned === 1 ? "page" : "pages"} checked.`);
  const coverageNote = savedReportCoverageNote(scanRecord, { checked: pagesScanned, found: pagesFound });
  const hasPriorities = Array.isArray(scanRecord.top_fix_ids);
  return (
    <header className="pt-10 sm:pt-12">
      {scanRecord.status === "limited" ? (
        <p className="mb-4 inline-flex rounded-full bg-warnink/10 px-3 py-1 text-[12px] font-medium text-ink-muted">Limited report</p>
      ) : null}
      <div className="flex items-center gap-4">
        {!hasPriorities ? <ScoreRing score={healthScore} unavailable={scoreUnavailable} size={64} /> : null}
        <div className="min-w-0">
          <h1 className="break-words text-[27px] font-semibold leading-tight tracking-[-0.03em] sm:text-[30px]">{websiteHost || safeHostname(scanRecord.website_url) || "Website scan"}</h1>
          <p className="mt-2 text-[13px] leading-relaxed text-ink-muted tabular-nums sm:text-[14px]">
            Scanned {scanRecord.created_at ? formatDate(scanRecord.created_at) : "recently"}
            {" · "}{formatCount(repairCount)} {repairCount === 1 ? "recommendation" : "recommendations"}
          </p>
        </div>
      </div>
      <dl className="mt-5 flex flex-col gap-3 rounded-xl border border-hairline-soft bg-white px-4 py-3 sm:flex-row sm:items-start sm:justify-between sm:gap-6">
        <div>
          <dt className="text-[12px] font-medium text-ink-muted">Scan coverage</dt>
          <dd className="mt-0.5 text-[14px] leading-relaxed text-ink">
            {coverage}
            {coverageNote ? <span className="mt-1 block text-[13px] text-ink-muted">{coverageNote}</span> : null}
          </dd>
        </div>
        {pageLimit !== null ? (
          <div className="shrink-0 border-t border-hairline-soft pt-3 sm:border-l sm:border-t-0 sm:pl-6 sm:pt-0">
            <dt className="text-[12px] font-medium text-ink-muted">Scan limit</dt>
            <dd className="mt-0.5 text-[14px] leading-relaxed text-ink">Up to {formatCount(pageLimit)} pages</dd>
          </div>
        ) : null}
      </dl>
      {children}
    </header>
  );
}

function customerEvidenceClassLabel(value = "") {
  const normalized = String(value || "").trim().toLowerCase();
  if (normalized === "confirmed_problem") return "Confirmed problem";
  if (normalized === "needs_verification") return "Needs verification";
  if (normalized === "improvement" || normalized === "recommendation") return "Suggestion";
  return "";
}

/**
 * The FixList is the deliverable, and until now it only existed on this screen.
 * A customer who wants an assistant to walk them through it has to retype it,
 * and a customer who wants their web person to do the work has nothing to send.
 *
 * Both exports are built from `cards` -- the same array rendered above them --
 * so a downloaded file can never describe a different scan than the one on the
 * page.
 */
export function ScanExportControls({
  scanRecord,
  cards = [],
  issues = [],
  businessName = "",
  healthScore = null,
  scoreUnavailable = false,
  pagesScanned = 0,
  pagesFound = 0,
  summary = "",
  nextBestStep = "",
  limitations = [],
  geoReadiness,
}) {
  const [copied, setCopied] = useState(false);
  const [pdfPending, setPdfPending] = useState(false);
  const [failure, setFailure] = useState("");
  const [menuOpen, setMenuOpen] = useState(false);
  const menuRef = useRef(null);
  const menuId = useId();

  function closeMenu() {
    setMenuOpen(false);
    menuRef.current?.querySelector("summary")?.focus();
  }

  useEffect(() => {
    if (!menuOpen || typeof document === "undefined") return undefined;
    function closeOutside(event) {
      if (!menuRef.current?.contains(event.target)) setMenuOpen(false);
    }
    document.addEventListener("pointerdown", closeOutside);
    return () => document.removeEventListener("pointerdown", closeOutside);
  }, [menuOpen]);

  const scanId = cleanString(scanRecord?.scan_id || scanRecord?.id);

  function buildHandoff() {
    return buildScanHandoff({
      scanRecord,
      cards,
      healthScore,
      scoreUnavailable,
      pagesScanned,
      pagesFound,
      summary,
      nextBestStep,
      limitations,
      geoReadiness,
    });
  }

  // Deliberately narrow: the admin report counts exports by format, and the
  // scan id is already the customer's own. Nothing about the findings goes out.
  function recordExport(format, fixCount) {
    trackEvent("report_exported", { format, fix_count: fixCount, scan_id: scanId });
  }

  function handleDownloadJson() {
    setFailure("");
    try {
      const handoff = buildHandoff();
      downloadTextFile(serializeScanHandoff(handoff), scanHandoffFilename(scanRecord), "application/json;charset=utf-8");
      recordExport("json", handoff.fix_count);
    } catch (error) {
      console.warn("Could not download the FixList export.", error);
      setFailure("That download could not start. Copying it to your clipboard still works.");
      return;
    }
  }

  async function handleCopyJson() {
    setFailure("");
    try {
      const handoff = buildHandoff();
      await navigator.clipboard.writeText(serializeScanHandoff(handoff));
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
      recordExport("json_clipboard", handoff.fix_count);
    } catch (error) {
      console.warn("Could not copy the FixList export.", error);
      setFailure("Your browser blocked the clipboard. Use the download instead.");
      return;
    }
  }

  async function handleDownloadPdf() {
    setFailure("");
    setPdfPending(true);
    try {
      // The PDF writer pulls in a document library that nothing else on this
      // page needs, so it is fetched when someone asks for a PDF rather than by
      // every reader of every FixList.
      const { exportScanReportPdf } = await import("@/lib/exportScanReport");
      exportScanReportPdf({
        project: {
          business_name: businessName,
          website_url: scanRecord?.website_url || "",
          // A provisional or unmeasured score must print as an em dash, never
          // as a number a reader would take for a measurement.
          seo_score: scoreUnavailable ? null : healthScore,
          last_crawl_at: scanRecord?.created_at || "",
        },
        crawlJob: {
          website_url: scanRecord?.website_url || "",
          pages_crawled: pagesScanned || null,
          completed_at: scanRecord?.completed_at || scanRecord?.created_at || "",
        },
        issues,
      });
    } catch (error) {
      console.warn("Could not build the FixList PDF.", error);
      setFailure("The PDF could not be created. The other two options still work.");
      return;
    } finally {
      setPdfPending(false);
    }
    recordExport("pdf", cards.length);
  }

  return (
    <div className="relative max-w-full">
      <details
        ref={menuRef}
        open={menuOpen}
        className="relative"
        onKeyDown={(event) => {
          if (event.key === "Escape" && menuOpen) {
            event.preventDefault();
            closeMenu();
          }
        }}
      >
        <summary
          aria-expanded={menuOpen}
          aria-controls={menuId}
          onClick={(event) => { event.preventDefault(); setMenuOpen((open) => !open); }}
          className="flex min-h-9 w-fit cursor-pointer list-none items-center gap-2 rounded-[10px] border border-hairline bg-white px-3.5 py-2 text-[13.5px] font-medium text-ink hover:bg-paper focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ink [&::-webkit-details-marker]:hidden"
        >
          Export
          <ChevronDown aria-hidden="true" className={`h-3.5 w-3.5 transition-transform ${menuOpen ? "rotate-180" : ""}`} />
        </summary>
        <div id={menuId} className="absolute left-0 top-full z-30 mt-2 w-64 max-w-[calc(100vw-2.5rem)] space-y-1 rounded-xl border border-hairline bg-white p-1.5 shadow-lg">
          <p className="px-2.5 pb-1 pt-1.5 text-[11px] leading-relaxed text-ink-muted">Take this exact saved FixList with you.</p>
        <button
          type="button"
          onClick={() => { closeMenu(); handleDownloadJson(); }}
          className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2.5 text-left text-[13px] text-ink hover:bg-paper focus-visible:outline focus-visible:outline-2 focus-visible:outline-ink"
        >
          <Download className="h-3.5 w-3.5" />
          Download for ChatGPT or Claude
        </button>
        <button
          type="button"
          onClick={() => { closeMenu(); handleCopyJson(); }}
          className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2.5 text-left text-[13px] text-ink hover:bg-paper focus-visible:outline focus-visible:outline-2 focus-visible:outline-ink"
        >
          {copied ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
          {copied ? "Copied" : "Copy for ChatGPT or Claude"}
        </button>
        <button
          type="button"
          onClick={() => { closeMenu(); handleDownloadPdf(); }}
          disabled={pdfPending}
          className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2.5 text-left text-[13px] text-ink hover:bg-paper focus-visible:outline focus-visible:outline-2 focus-visible:outline-ink disabled:cursor-not-allowed disabled:opacity-50"
        >
          <FileText className="h-3.5 w-3.5" />
          {pdfPending ? "Preparing PDF…" : "Download PDF"}
        </button>
        </div>
      </details>

      {copied ? <p role="status" className="mt-2 text-[12px] text-ink-muted">FixList copied.</p> : null}
      {pdfPending ? <p role="status" className="mt-2 text-[12px] text-ink-muted">Preparing PDF…</p> : null}

      {failure ? (
        <p role="status" className="mt-2 max-w-[32ch] text-[12.5px] leading-relaxed text-warnink">{failure}</p>
      ) : null}
    </div>
  );
}

function OptionalChecksNotice({ scanRecord }) {
  const notice = optionalChecksNotice(scanRecord);
  return notice ? <p className="mt-4 max-w-[60ch] text-[13.5px] leading-relaxed text-ink-muted">{notice}</p> : null;
}

function ObservedScanCoverage({ coverage = {}, folders = [] }) {
  const rows = [
    ["urls_attempted", "URLs attempted"],
    ["usable_html_pages", "Usable HTML pages"],
    ["verified_http_failures", "Verified HTTP failures"],
    ["access_unverified_pages", "Could not fully verify access"],
    ["non_html_resources", "Non-HTML resources"],
    ["unique_retained_destinations", "Unique final destinations"],
  ].filter(([key]) => Number.isInteger(coverage[key]) && coverage[key] >= 0);
  if (!rows.length && !folders.length) return null;
  return (
    <details className="mt-5 max-w-[60ch] rounded-xl border border-hairline-soft bg-white/35 px-4 py-3">
      <summary className="cursor-pointer text-[12.5px] font-medium text-ink-muted underline decoration-hairline underline-offset-4">
        What this scan actually reached
      </summary>
      <dl className="mt-3 divide-y divide-hairline-soft">
        {rows.map(([key, label]) => (
          <div key={key} className="flex items-baseline justify-between gap-4 py-1.5">
            <dt className="text-[12px] text-ink-faint">{label}</dt>
            <dd className="text-[12px] font-medium tabular-nums text-ink-muted">{coverage[key]}</dd>
          </div>
        ))}
      </dl>
      {rows.length > 0 && (
        <p className="mt-2 text-[11.5px] leading-relaxed text-ink-faint">
          A page with restricted access can also count as a verified HTTP failure.
        </p>
      )}
      {folders.length > 0 && (
        <table className="mt-4 w-full text-left text-[12px]">
          <caption className="mb-2 text-left font-medium text-ink">Coverage by URL folder</caption>
          <thead className="text-ink-muted">
            <tr>
              <th scope="col">Folder</th>
              <th scope="col" className="text-right">Found</th>
              <th scope="col" className="text-right">Chosen</th>
              <th scope="col" className="text-right">Checked</th>
            </tr>
          </thead>
          <tbody>
            {folders.map(folder => (
              <tr key={folder.path} className="border-t border-hairline-soft">
                <th scope="row" className="break-all py-1.5 font-normal text-ink-muted">{folder.path}/</th>
                <td className="text-right tabular-nums">{folder.found ?? "—"}</td>
                <td className="text-right tabular-nums">{folder.selected ?? "—"}</td>
                <td className="text-right font-medium tabular-nums">{folder.checked}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </details>
  );
}

export function prepareCustomerPageRecommendations(scanRecord) {
  return prepareCustomerFixes(
    mergeMetaDescriptionRecommendations(
      getRecommendations(scanRecord).map((item) => normalizeRecommendation(item, scanRecord)),
    ).map(applyCustomerVocabulary),
  );
}

export function buildCustomerPageRepairPlan(cards, fallbackNextBestStep = "") {
  // Planning needs the Stage-3 origin marker. Scope hints clone cards, so apply
  // them afterward to the finished population without losing the source order.
  const plan = buildCustomerRepairPlan(cards, { fallbackNextBestStep });
  return { ...plan, cards: withRepeatedTitleScopeHints(plan.cards) };
}

/** Comparison has its own authenticated read; current-result authority is not comparison proof. */
export function CustomerScanComparison({ scanRecord, requestedScanId }) {
  const [comparison, setComparison] = useState(null);
  const eligible = isFullAuthoritativeScan(scanRecord, requestedScanId);
  const readScanId = eligible ? requestedScanId : "";

  useEffect(() => {
    let cancelled = false;
    setComparison(null);
    if (!readScanId) return undefined;

    function clearComparison() {
      cancelled = true;
      setComparison(null);
    }
    async function loadComparison() {
      try {
        const result = await getScanComparison(readScanId);
        if (cancelled) return;
        setComparison(result?.scan_id === readScanId ? result : {
          scan_id: readScanId, comparison_status: "unavailable", comparison_verified: false,
        });
      } catch {
        if (!cancelled) setComparison({
          scan_id: readScanId, comparison_status: "unavailable", comparison_verified: false,
        });
      }
    }
    window.addEventListener(CUSTOMER_BOUNDARY_EVENT, clearComparison);
    loadComparison();
    return () => {
      cancelled = true;
      window.removeEventListener(CUSTOMER_BOUNDARY_EVENT, clearComparison);
    };
  }, [readScanId, scanRecord]);

  if (!eligible || comparison?.scan_id !== readScanId || comparison?.comparison_status === "no_previous_scan") return null;
  return (
    <div className="mt-6">
      <ScanComparisonPanel
        presentation={comparison?.comparison || {}}
        currentScanId={readScanId}
        authorityVerified={comparison?.comparison_status === "ready" && comparison?.comparison_verified === true}
        supportReference={comparison?.support_reference}
      />
    </div>
  );
}

/** Keep planner inputs in the exact authenticated row population, before legacy display normalization. */
export function CustomerCanonicalRepairs({ scanRecord, requestedScanId, customerRepairCards = [] }) {
  const sourceItems = Array.isArray(scanRecord?.recommendations) ? scanRecord.recommendations : [];
  const completePopulation = isFullAuthoritativeScan(scanRecord, requestedScanId)
    && Number.isInteger(scanRecord?.total_fixes)
    && scanRecord.total_fixes === sourceItems.length
    && customerRepairCards.length === sourceItems.length;
  if (!completePopulation) {
    return <CustomerRepairList cards={customerRepairCards} websiteUrl={scanRecord?.website_url} topFixIds={scanRecord?.top_fix_ids} />;
  }
  return (
    <CustomerRepairGuidance
      sourceItems={sourceItems}
      cards={customerRepairCards}
      trustedScanId={requestedScanId}
      sourceScanId={scanRecord.scan_id}
      cardsScanId={scanRecord.scan_id}
      authorityVerified={completePopulation}
      renderCards={(cards, { explanationForCard }) => (
        <CustomerRepairList cards={cards} explanationForCard={explanationForCard} websiteUrl={scanRecord.website_url} topFixIds={scanRecord.top_fix_ids} />
      )}
    />
  );
}

function CustomerRepairList({ cards = [], websiteUrl = "", explanationForCard, topFixIds, allFindings = false }) {
  const list = Array.isArray(cards) ? cards.filter(Boolean) : [];
  if (list.length === 0) return null;
  const shortlist = serverSelectedPriorityCards(list, topFixIds);
  const promoted = shortlist?.first.filter(card => card.evidenceClass !== "needs_verification" && !card.optionalRedirectShortcut);
  if (promoted?.length) {
    return (
      <section className="mt-8" aria-labelledby="priority-fixes-heading">
        <h2 id="priority-fixes-heading" className="text-[19px] font-semibold tracking-tight">
          {promoted.length === 1 ? "Start with this fix" : `Start with these ${promoted.length} fixes`}
        </h2>
        <div className="mt-4 space-y-4">
          {promoted.map(card => <PriorityRepairCard key={card.fixId || card.evidence.mergedFromFixIds.join("|")} card={card} websiteUrl={websiteUrl} />)}
        </div>
        <details className="mt-6 rounded-xl border border-hairline-soft bg-white px-5 py-4">
          <summary className="cursor-pointer text-[14px] font-medium">See all {list.length} fixes</summary>
          <CustomerRepairList cards={list} websiteUrl={websiteUrl} explanationForCard={explanationForCard} allFindings />
        </details>
      </section>
    );
  }

  // An explicit empty shortlist means the server selected no immediate fixes.
  const reviewOnly = (Array.isArray(topFixIds) && topFixIds.length === 0) || list.every(card => card.optionalRedirectShortcut);
  const firstNeedsVerification = list[0].evidenceClass === "needs_verification";
  const sections = allFindings || reviewOnly ? [{ key: "all", cards: list }] : [
    { key: "start", label: list[0].optionalRedirectShortcut ? "Optional improvement" : firstNeedsVerification ? "Verify before making changes" : "Start here", cards: list.slice(0, 1) },
    { key: "then", label: firstNeedsVerification ? "Other findings" : "Then", cards: list.slice(1) },
  ].filter((section) => section.cards.length > 0);
  const evidenceLabels = unique(list.map((card) => customerEvidenceClassLabel(card.evidenceClass)).filter(Boolean));

  return (
    <div className="mt-10 sm:mt-12" aria-labelledby="customer-fixlist-heading">
      <div className="mb-5 border-b border-hairline pb-4">
        <h2 id="customer-fixlist-heading" className="text-[19px] font-semibold tracking-tight text-ink">
          {allFindings ? "All findings" : reviewOnly ? "Findings to review" : "Your fixes, in order"}
        </h2>
        <p className="mt-1.5 max-w-[65ch] text-[13px] leading-relaxed text-ink-muted">
          Page groups can overlap, so the counts below aren&rsquo;t added up.
        </p>
        {evidenceLabels.length > 0 ? (
          <ul aria-label="Finding types" className="mt-2 flex flex-wrap items-center gap-x-5 gap-y-2 text-[12px] text-ink-muted">
            {evidenceLabels.map((label) => (
              <li key={label} className="flex items-center gap-2">
                <span aria-hidden="true" className={`h-2 w-2 rounded-full ${label === "Confirmed problem" ? "bg-[#A3410D]" : "border border-ink-muted"}`} />
                {label}
              </li>
            ))}
          </ul>
        ) : null}
      </div>

      {sections.map((section) => (
        <section key={section.key} className="mt-6 first:mt-0" aria-labelledby={section.label ? `customer-repair-section-${section.key}` : "customer-fixlist-heading"}>
          {section.label && (
            <h3 id={`customer-repair-section-${section.key}`} className="text-[10.5px] font-medium uppercase tracking-[0.12em] text-ink-muted">
              {section.label}
            </h3>
          )}
          <div className="mt-1">
            {section.cards.map((card, index) => (
              <CustomerRepairCard
                key={card.evidence?.mergedFromFixIds?.join("|") || `${section.key}-${index}`}
                card={card}
                explanation={card.optionalRedirectShortcut ? undefined : explanationForCard?.(card)}
                websiteUrl={websiteUrl}
                initiallyOpen={section.key === "start" && index === 0}
              />
            ))}
          </div>
        </section>
      ))}
    </div>
  );
}

function PriorityRepairCard({ card, websiteUrl }) {
  const [copyState, setCopyState] = useState("");
  const developerOwned = /developer|web person|specialist/i.test(card.who || "");
  const pageCount = Math.max(Number(card.evidence?.pageCount || 0), card.evidence?.affectedPages?.length || 0);
  async function copyBrief() {
    const brief = [card.title, websiteUrl, `Why: ${card.whyItMatters}`, `What to change: ${card.whatToChange}`, card.where, ...(card.evidence?.affectedPages || [])].filter(Boolean).join("\n\n");
    try {
      await navigator.clipboard.writeText(brief);
      setCopyState("Brief copied");
    } catch {
      setCopyState("Could not copy. Open Show me how to select the instructions.");
    }
  }
  return (
    <article className="rounded-xl border border-hairline-soft bg-white p-5">
      <h3 className="text-[17px] font-semibold leading-snug">{card.title}</h3>
      <p className="mt-2 text-[14px] leading-relaxed text-ink-muted">{card.whyItMatters}</p>
      <p className="mt-3 text-[12.5px] text-ink-muted">
        {developerOwned ? "Your web person" : card.who || "You"}
        {pageCount > 0 ? ` · ${card.evidence?.pageCountIsLowerBound ? "at least " : ""}${pageCount} ${pageCount === 1 ? "page" : "pages"}` : ""}
        {card.sharedRepairConfirmed ? " · one shared change" : ""}
      </p>
      {card.templateImpactEstimates?.map(estimate => (
        <p key={estimate.route_pattern} className="mt-2 text-[12px] leading-relaxed text-ink-muted">Estimate: {estimate.qualification}</p>
      ))}
      <details className="mt-4">
        <summary className="w-fit cursor-pointer rounded-lg bg-ink px-4 py-2 text-[13px] font-medium text-white">Show me how</summary>
        <p className="mt-3 whitespace-pre-line text-[14px] leading-relaxed text-ink-muted">{card.whatToChange}</p>
        {card.where ? <p className="mt-2 text-[13px] leading-relaxed text-ink-muted">{card.where}</p> : null}
      </details>
      {developerOwned ? <button type="button" onClick={copyBrief} className="mt-3 text-[13px] font-medium underline underline-offset-4">Copy brief for my web person</button> : null}
      {copyState ? <p role="status" className="mt-2 text-[12px] text-ink-muted">{copyState}</p> : null}
    </article>
  );
}

function CustomerRepairCard({ card = {}, websiteUrl = "", explanation, initiallyOpen = false }) {
  const pages = Array.isArray(card?.evidence?.affectedPages) ? card.evidence.affectedPages.filter(Boolean) : [];
  const reportedCount = Math.max(Number(card?.evidence?.pageCount || 0), pages.length);
  const evidenceLabel = customerEvidenceClassLabel(card.evidenceClass);
  const needsVerification = card.evidenceClass === "needs_verification";
  const evidenceGroups = customerEvidenceGroupRows(card, websiteUrl);
  const redirectRows = customerRedirectEvidenceRows(card, websiteUrl);
  const observationRows = customerRepairObservationRows(card, websiteUrl);

  return (
    <article className="border-b border-hairline-soft">
      <details open={initiallyOpen} className="group/repair">
      <summary className="grid cursor-pointer list-none grid-cols-[12px_minmax(0,1fr)_20px] items-start gap-4 rounded-lg py-[18px] text-left focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ink [&::-webkit-details-marker]:hidden">
        <span aria-hidden="true" className={`mt-2 h-2.5 w-2.5 rounded-full ${card.evidenceClass === "confirmed_problem" ? "bg-[#A3410D]" : "border border-ink-muted"}`} />
        <div className="min-w-0 flex-1">
          <h4 className="text-[16px] font-medium leading-snug tracking-tight text-ink">{card.title}</h4>
          {/*
            The scope hint appears only on cards whose title is repeated in this
            FixList, which is where a customer otherwise has no way to tell two
            entries apart without opening both. It is metadata, not part of the
            repair title: the title stays exactly as analytics and screen
            readers see it.
          */}
          <p className="mt-1.5 flex flex-wrap gap-x-3 gap-y-1 text-[12px] leading-relaxed text-ink-muted">
            <span>{evidenceLabel || card.customerCategory}</span>
            {card.scopeHint ? ` · ${card.scopeHint}` : ""}
            {reportedCount > 0 ? <span>{card.evidence?.pageCountIsLowerBound ? "At least " : ""}{reportedCount} {reportedCount === 1 ? "page" : "pages"}</span> : null}
          </p>
        </div>
        <ChevronDown aria-hidden="true" className="mt-1 h-4 w-4 text-ink-muted transition-transform group-open/repair:rotate-180" />
      </summary>

      <div className="pb-6 pl-7 sm:pr-9">
      <dl className="space-y-4">
        <div>
          <dt className="text-[11px] font-semibold uppercase tracking-[0.08em] text-ink-muted">{explanation?.explanationHeading || "Why it matters"}</dt>
          <dd className="mt-1 max-w-[58ch] text-[14px] leading-relaxed text-ink-muted">{explanation?.explanation || card.whyItMatters}</dd>
        </div>
        {/*
          whereLine() returns "" for a card with no page count, and the row was
          rendered regardless -- a heading with nothing under it, which reads as
          missing data rather than as an answer that does not apply. The
          affected URLs and evidence are still below either way.
        */}
        {String(card.where || "").trim() ? (
          <div>
            <dt className="text-[11px] font-semibold uppercase tracking-[0.08em] text-ink-faint">Where</dt>
            <dd className="mt-1 max-w-[58ch] text-[14px] leading-relaxed text-ink-muted">{card.where}</dd>
          </div>
        ) : null}
        <div>
          <dt className="text-[11px] font-semibold uppercase tracking-[0.08em] text-ink-faint">What to change</dt>
          <dd className="mt-1 max-w-[58ch] text-[14px] leading-relaxed text-ink">{card.whatToChange}</dd>
        </div>
      </dl>

      <div className="mt-4 flex flex-wrap gap-x-5 gap-y-1 text-[12.5px] text-ink-faint">
        <span><span className="font-medium text-ink-muted">Who:</span> {card.who}</span>
        {card.effort ? <span><span className="font-medium text-ink-muted">Estimated work:</span> {card.effort}</span> : null}
      </div>

      <details className="mt-4 max-w-[60ch]">
        <summary className="cursor-pointer text-[12.5px] font-medium text-ink-muted underline decoration-hairline underline-offset-4">
          {needsVerification ? "View pages to check and evidence" : <>View affected URLs &amp; evidence</>}
        </summary>
        <div className="mt-3 rounded-lg border border-hairline-soft bg-white/40 px-3 py-3">
          {needsVerification && card.rule === "canonical_target_redirect" ? (
            <p className="mb-2 text-[13px] leading-relaxed text-ink-muted">
              The saved evidence does not match a redirect response to the exact preferred address on every listed page. Check each address before editing it.
            </p>
          ) : null}
          {card.technicalLabel ? (
            <p className="text-[12px] leading-relaxed text-ink-faint">
              Check: <span className="text-ink-muted">{card.technicalLabel}</span>
            </p>
          ) : null}
          {reportedCount > 0 ? (
            <p className={`${card.technicalLabel ? "mt-1.5 " : ""}text-[12px] leading-relaxed text-ink-faint`}>
              {card.evidence?.pageCountIsLowerBound ? "At least " : ""}{reportedCount} {needsVerification ? (reportedCount === 1 ? "page to check" : "pages to check") : (reportedCount === 1 ? "affected page" : "affected pages")}.
              {pages.length < reportedCount
                ? ` This saved result contains ${pages.length} of those URLs in its evidence list.`
                : ""}
            </p>
          ) : null}
          {card.templateImpactEstimates?.map(estimate => (
            <p key={estimate.route_pattern} className="mt-2 text-[12px] leading-relaxed text-ink-muted">Estimate: {estimate.qualification}</p>
          ))}
          {redirectRows.length > 0 ? (
            <section className="mt-3 border-t border-hairline-soft pt-3" aria-label="Observed redirect evidence">
              <h5 className="text-[11px] font-semibold uppercase tracking-[0.08em] text-ink-faint">Observed redirect evidence</h5>
              <ul className="mt-2 space-y-2 text-[12px] text-ink-muted">
                {redirectRows.map((row, index) => (
                  <li key={`${row.requested.href || row.requested.label}-${index}`} className="rounded-md border border-hairline-soft px-2.5 py-2">
                    <p className="break-all"><span className="text-ink-faint">Requested:</span> {row.requested.href || row.requested.label}{row.firstStatus ? ` · first response ${row.firstStatus}` : ""}</p>
                    <p className="mt-1 break-all"><span className="text-ink-faint">Observed destination:</span> {row.destination.href || row.destination.label} · {row.statusLabel}</p>
                    <p className="mt-1"><span className="text-ink-faint">Classification:</span> {row.classificationLabel} · {row.verificationLabel}</p>
                  </li>
                ))}
              </ul>
            </section>
          ) : null}
          {observationRows.length > 0 ? (
            <section className="mt-3 border-t border-hairline-soft pt-3" aria-label="Observed page evidence">
              <div className="flex items-baseline justify-between gap-3">
                <h5 className="text-[11px] font-semibold uppercase tracking-[0.08em] text-ink-faint">Observed page evidence</h5>
                {Number(card?.evidence?.repairObservationCount || 0) > observationRows.length ? (
                  <span className="text-[11px] tabular-nums text-ink-faint">Showing {observationRows.length} of {card.evidence.repairObservationCount}</span>
                ) : null}
              </div>
              <ul className="mt-2 space-y-2 text-[12px] text-ink-muted">
                {observationRows.map((row, index) => (
                  <li key={`${row.page.href || row.page.label}-${index}`} className="rounded-md border border-hairline-soft px-2.5 py-2">
                    <p className="break-all">{row.page.href || row.page.label}</p>
                    <p className="mt-1 text-ink-faint">{row.statusLabel} · {row.valueLabel}</p>
                  </li>
                ))}
              </ul>
            </section>
          ) : null}
          {evidenceGroups.length > 0 ? (
            <section className="mt-3 border-t border-hairline-soft pt-3" aria-label={customerEvidenceGroupHeading(evidenceGroups)}>
              <h5 className="text-[11px] font-semibold uppercase tracking-[0.08em] text-ink-faint">
                {customerEvidenceGroupHeading(evidenceGroups)}
              </h5>
              <ul className="mt-2 space-y-2">
                {evidenceGroups.map((group, index) => {
                  const link = group.representativeLink;
                  return (
                    <li key={group.id || `${group.representativePage}-${index}`} className="rounded-md border border-hairline-soft px-2.5 py-2">
                      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
                        <p className="text-[12px] font-medium text-ink-muted">
                          {group.familyLabel || `Page group ${index + 1}`}
                          {group.locale ? ` · ${group.locale.toUpperCase()}` : ""}
                        </p>
                        {group.count > 0 ? (
                          <span className="text-[11px] tabular-nums text-ink-faint">
                            {group.count} {group.count === 1 ? "page" : "pages"}
                          </span>
                        ) : null}
                      </div>
                      {group.representativePage ? (
                        <div className="mt-1.5 text-[12px]">
                          <span className="text-ink-faint">Representative: </span>
                          {link.isLinkable ? (
                            <a
                              href={link.href}
                              rel="noopener noreferrer"
                              title={link.title}
                              aria-label={link.linkName}
                              className="break-all font-medium text-ink underline decoration-hairline underline-offset-4"
                            >
                              {link.label}
                            </a>
                          ) : (
                            <span className="break-all font-medium text-ink-muted">{link.label}</span>
                          )}
                        </div>
                      ) : null}
                    </li>
                  );
                })}
              </ul>
            </section>
          ) : null}
          {pages.length > 0 ? (
            <div className="mt-3">
              <p className="text-[11px] font-semibold uppercase tracking-[0.08em] text-ink-faint">{needsVerification ? "Pages to check" : "All affected URLs"}</p>
              {/*
                This is the list a customer actually works from, and it rendered
                every URL as plain text -- only the one representative page per
                group was clickable. Someone fixing twelve pages had to retype
                each of them. Both surfaces resolve through the same
                `evidenceLink` contract, so a page cannot read one way here and
                another in the group above it or in the export.
              */}
              <ul className="mt-2 max-h-64 space-y-1.5 overflow-y-auto pr-1 text-[12px] text-ink-muted">
                {pages.map((page) => {
                  const pageLink = evidenceLink(page, websiteUrl, evidenceIdentityOptions(card));
                  return (
                    <li key={page} className="break-all">
                      {pageLink.isLinkable ? (
                        <a
                          href={pageLink.href}
                          rel="noopener noreferrer"
                          title={pageLink.title}
                          aria-label={pageLink.linkName}
                          className="text-ink-muted underline decoration-hairline underline-offset-4 transition-colors hover:text-ink"
                        >
                          {pageLink.label}
                        </a>
                      ) : (
                        <span title={pageLink.title}>{pageLink.label}</span>
                      )}
                    </li>
                  );
                })}
              </ul>
            </div>
          ) : (
            <p className="mt-2 text-[12px] leading-relaxed text-ink-faint">
              No affected URL list was persisted for this repair.
            </p>
          )}
        </div>
      </details>
      </div>
      </details>
    </article>
  );
}

function SectionEyebrow({ label, count }) {
  return (
    <div className="mt-16 flex items-baseline gap-2 text-[11px] font-semibold uppercase tracking-[0.08em] text-ink-faint">
      {label}
      {typeof count === "number" ? <span className="font-normal tabular-nums">{count}</span> : null}
    </div>
  );
}


/**
 * Where the score's points went.
 *
 * Collapsed, because most owners want the list of work rather than the
 * arithmetic -- but the number is the first thing they argue with, and until
 * now there was nothing to open. Everything here was computed and sealed by the
 * scanner; nothing is derived in the browser.
 */
function ScoreExplanation({ explanation }) {
  if (!explanation?.available) {
    return explanation?.legacy ? (
      <p className="mt-3 text-[12.5px] text-ink-faint">{explanation.legacyNote}</p>
    ) : null;
  }

  const { deductions, totalDeduction, remainingDeduction, ceilingNote, floorNote, verificationExcluded } = explanation;

  return (
    <details className="mt-4 max-w-[56ch]">
      <summary className="cursor-pointer text-[12.5px] font-medium text-ink-muted underline decoration-hairline underline-offset-4">
        Why this score?
      </summary>
      <div className="mt-3 rounded-lg border border-hairline-soft bg-white/40 px-3.5 py-3">
        <p className="text-[12.5px] leading-relaxed text-ink-faint">
          This number weighs the technical work this scan found. It is not a mark out of a hundred for your business.
        </p>

        {deductions.length > 0 ? (
          <dl className="mt-3 space-y-1.5">
            <div className="flex items-baseline justify-between gap-4 border-b border-hairline-soft pb-1.5">
              <dt className="text-[13px] text-ink-muted">Starting from</dt>
              <dd className="text-[13px] tabular-nums text-ink-muted">100</dd>
            </div>
            {deductions.map((row) => (
              <div key={row.category} className="flex items-baseline justify-between gap-4">
                <dt className="text-[13px] text-ink-muted">{row.category}</dt>
                <dd className="text-[13px] tabular-nums text-ink-muted">&minus;{row.points}</dd>
              </div>
            ))}
            {remainingDeduction > 0 ? (
              <div className="flex items-baseline justify-between gap-4">
                <dt className="text-[13px] text-ink-faint">Everything else</dt>
                <dd className="text-[13px] tabular-nums text-ink-faint">&minus;{remainingDeduction}</dd>
              </div>
            ) : null}
            <div className="flex items-baseline justify-between gap-4 border-t border-hairline-soft pt-1.5">
              <dt className="text-[13px] font-medium text-ink">This scan</dt>
              <dd className="text-[13px] font-medium tabular-nums text-ink">{explanation.finalScore}</dd>
            </div>
          </dl>
        ) : (
          <p className="mt-2 text-[13px] leading-relaxed text-ink-muted">
            Nothing this scan found took points off{totalDeduction === 0 ? "" : ""}.
          </p>
        )}

        {floorNote ? <p className="mt-3 text-[12.5px] leading-relaxed text-ink-faint">{floorNote}</p> : null}
        {ceilingNote ? <p className="mt-3 text-[12.5px] leading-relaxed text-ink-faint">{ceilingNote}</p> : null}
        {verificationExcluded ? (
          <p className="mt-3 text-[12.5px] leading-relaxed text-ink-faint">
            Items below that only ask you to check something did not reduce this score.
          </p>
        ) : null}
      </div>
    </details>
  );
}

function RequestedScanState({ title = "", detail = "", presentation = null, limitation = "", reference = "", targetLabel = "" }) {
  // Either a plain title/detail pair, for the states that have nothing to
  // explain -- loading, mostly -- or a full presentation, which answers what
  // happened, whether the saved evidence is worth anything, and what to do.
  // The headings exist because those are three separate questions and running
  // them together as one paragraph is how every limited scan came to read the
  // same as every other one.
  if (!presentation) {
    return (
      <div className="mt-16 rounded-2xl border border-hairline-soft bg-white p-6">
        <h1 className="text-[22px] font-semibold tracking-tight">{title}</h1>
        <p className="mt-2 max-w-[52ch] text-[14px] leading-relaxed text-ink-muted">{detail}</p>
        {reference ? <p className="mt-4 text-[12px] text-ink-faint">Scan reference: <span className="font-mono tabular-nums">{reference}</span></p> : null}
      </div>
    );
  }

  const inProgress = presentation.kind === "in_progress";
  return (
    <div className="mt-10 rounded-2xl border border-hairline-soft bg-white p-5 sm:p-6" role={inProgress ? "status" : undefined} aria-live={inProgress ? "polite" : undefined}>
      {inProgress && targetLabel ? <p className="mb-2 break-words text-[13px] font-medium text-ink-muted">{targetLabel}</p> : null}
      <h1 className="text-[22px] font-semibold tracking-tight">{presentation.title}</h1>

      {!inProgress ? <h2 className="mt-5 text-[12px] font-medium uppercase tracking-wide text-ink-faint">What happened</h2> : null}
      <p className="mt-2 max-w-[52ch] text-[14px] leading-relaxed text-ink-muted">{presentation.detail}</p>
      {limitation ? (
        <p className="mt-2 max-w-[52ch] text-[14px] leading-relaxed text-ink-muted">{limitation}</p>
      ) : null}

      {/*
        A count is shown whenever the scan has one; a bar only where the backend
        called the total final. Discovery runs while crawling, so 38 of 3,689
        discovered URLs is not 1% done -- the count is real, the ratio is not.
      */}
      {presentation.countLabel ? (
        <p className="mt-4 text-[15px] font-medium tabular-nums text-ink">{presentation.countLabel}</p>
      ) : null}
      {presentation.pageLimit !== null ? (
        <p className="mt-1 text-[13px] text-ink-muted">Up to {formatCount(presentation.pageLimit)} pages in this scan</p>
      ) : null}
      {presentation.percent !== null ? (
        <div
          className="mt-2 h-1 w-full max-w-[52ch] overflow-hidden rounded-full bg-hairline-soft"
          role="progressbar"
          aria-valuenow={presentation.percent}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-label="Planned pages checked"
        >
          <div className="h-full rounded-full bg-ink/60 transition-[width] duration-500" style={{ width: `${presentation.percent}%` }} />
        </div>
      ) : null}
      {presentation.slowNote ? (
        <p className="mt-3 max-w-[52ch] text-[13px] leading-relaxed text-ink-faint">{presentation.slowNote}</p>
      ) : null}

      {!inProgress ? <h2 className="mt-5 text-[12px] font-medium uppercase tracking-wide text-ink-faint">What to do next</h2> : null}
      <p className="mt-3 max-w-[52ch] text-[14px] leading-relaxed text-ink-muted">{presentation.nextStep}</p>
      {!inProgress ? <p className="mt-1.5 max-w-[52ch] text-[13.5px] leading-relaxed text-ink-faint">{presentation.retryAdvice}</p> : null}

      {reference && !inProgress ? <p className="mt-5 text-[12px] text-ink-faint">Scan reference: <span className="font-mono tabular-nums">{reference}</span></p> : null}
    </div>
  );
}

export function CustomerRecoveryState({ failure, target, onAction }) {
  const copy = resolveRecoveryCopy(failure?.kind, target);
  const reloadSavedScan = target === "scan" && failure?.kind === "release_mismatch";
  const actionLabel = reloadSavedScan ? "Reload and open this scan" : recoveryActionLabel(copy.action, target);
  const detail = reloadSavedScan
    ? "Your scan is saved. Reload this page to open it with the latest available version of FixList. If this message returns, contact support with the reference below."
    : copy.detail;
  return (
    <div className="mt-16 rounded-2xl border border-hairline-soft bg-white p-6">
      <h1 className="text-[22px] font-semibold tracking-tight">{copy.title}</h1>
      <p className="mt-2 max-w-[52ch] text-[14px] leading-relaxed text-ink-muted">{detail}</p>
      {actionLabel ? (
        <button
          type="button"
          onClick={() => reloadSavedScan ? window.location.reload() : onAction(copy.action)}
          className="mt-5 rounded-full bg-ink px-4 py-2 text-[13px] font-medium text-paper transition-opacity hover:opacity-80 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ink"
        >
          {actionLabel}
        </button>
      ) : null}
      {failure?.support_reference ? (
        <p className="mt-4 text-[12px] text-ink-faint">
          Support reference: <span className="font-mono tabular-nums">{failure.support_reference}</span>
        </p>
      ) : null}
    </div>
  );
}

function CustomerRecoveryNotice({ failure, onRetry }) {
  const copy = CUSTOMER_RECOVERY_COPY[failure?.kind] || CUSTOMER_RECOVERY_COPY.load_failed;
  return (
    <div className="mt-6 rounded-xl border border-hairline-soft bg-white px-4 py-3" role="status">
      <p className="text-[13px] font-medium text-ink">{copy.title}</p>
      <p className="mt-1 text-[12px] leading-relaxed text-ink-muted">
        The last verified result remains visible. Support reference: <span className="font-mono tabular-nums">{failure.support_reference}</span>
      </p>
      <button
        type="button"
        onClick={onRetry}
        className="mt-2 text-[12px] font-medium text-ink underline decoration-hairline underline-offset-4 hover:no-underline focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ink"
      >
        Retry loading this scan
      </button>
    </div>
  );
}

function recoveryActionLabel(action, target) {
  if (action === "retry") return target === "history" ? "Retry loading saved scans" : "Retry loading this scan";
  if (action === "login") return "Sign in again";
  if (action === "history") return "View saved scans";
  if (action === "new_scan") return "Run a fresh scan";
  return "";
}

function RecentScansState({ scans, state, failure, onAction, onScan, onDelete, deletingScanId }) {
  if (state === "loading") {
    return <RequestedScanState title="Loading your scans…" detail="FixList is checking your account for saved scans." />;
  }

  if (failure) return <CustomerRecoveryState failure={failure} target="history" onAction={onAction} />;

  if (scans.length === 0) return <NoScanState onScan={onScan} />;

  return (
    <section className="mt-16" aria-labelledby="recent-scans-heading">
      <h1 id="recent-scans-heading" className="text-[26px] font-semibold leading-tight tracking-tight">Recent scans</h1>
      <p className="mt-2 text-[14px] leading-relaxed text-ink-muted">
        Reopen a saved scan to see its current status or verified FixList.
      </p>
      <div className="mt-6 overflow-hidden rounded-2xl border border-hairline-soft bg-white">
        {orderFocusedScanHistory(scans).map((scan) => (
          <RecentScanRow
            key={scan.id}
            scan={scan}
            status={getRecentScanStatus(scan.status)}
            occurredLabel={scan.occurredAt ? formatDate(scan.occurredAt) : "Date unavailable"}
            deleting={deletingScanId === scan.id}
            onDelete={onDelete}
            child={Boolean(scan.parent_scan_id)}
          />
        ))}
      </div>
      <p className="mt-3 text-[12px] text-ink-faint">
        Showing up to 20 recent scans across your websites. You can delete a finished scan from this list.
      </p>
    </section>
  );
}

function toRecentScanSummary(run = {}) {
  const id = String(run.id || "").trim();
  if (!id) return null;
  const scopeType = String(run.scope_type || "").trim();
  const pathPrefix = String(run.requested_path_prefix || run.path_prefix || "").trim();
  return {
    id: id,
    project_id: String(run.project_id || ""),
    website: safeHostname(run.website_url || run.submitted_url || run.final_url) || "Website scan",
    status: String(run.status || "").trim().toLowerCase(),
    scope_type: scopeType,
    parent_scan_id: String(run.parent_scan_id || "").trim(),
    requested_path_prefix: pathPrefix,
    scopeLabel: scopeType === "path_prefix" && pathPrefix ? `Focused · ${displayPathPrefix(pathPrefix)}` : "",
    occurredAt: run.queued_at || run.created_date || run.created_at || run.started_at || run.reviewing_at || run.completed_at || "",
  };
}

function getRecentScanStatus(status) {
  if (status === "queued") return { label: "Queued", active: true };
  if (status === "crawling") return { label: "Scanning", active: true };
  if (status === "reviewing") return { label: "Preparing FixList", active: true };
  if (status === "complete") return { label: "Report ready", active: false };
  if (status === "failed") return { label: "Failed", active: false };
  if (status === "limited") return { label: "Limited", active: false };
  if (status === "cancelled") return { label: "Cancelled", active: false };
  return { label: "Saved", active: false };
}

function LockedResultState() {
  return (
    <div className="mt-16 rounded-2xl border border-hairline-soft bg-white p-6">
      <h1 className="text-[22px] font-semibold tracking-tight">Your saved result is locked</h1>
      <p className="mt-2 max-w-[52ch] text-[14px] leading-relaxed text-ink-muted">
        Activate Standard 150 access for {UNLOCK_PRICE_LABEL} to open verified fixes and run scans. Result details stay on the server until access is confirmed.
      </p>
      <div className="mt-5">
        <UnlockAccessButton />
      </div>
    </div>
  );
}

function PreviewResultState({ scanRecord = {} }) {
  const previewItems = Array.isArray(scanRecord.recommendations) ? scanRecord.recommendations.filter(Boolean) : [];
  const detailedItems = previewItems.filter((item) => item?.preview_locked_detail !== true).slice(0, 2);
  const score = getHealthScore(scanRecord);
  const pagesFound = getPagesFound(scanRecord);
  const pagesScanned = getPagesScanned(scanRecord, []);
  const totalFixes = Math.max(Number(scanRecord.total_fixes || 0), detailedItems.length);
  const hiddenFixCount = Math.max(0, totalFixes - detailedItems.length);

  return (
    <div className="mt-16">
      <p className="text-[13px] text-ink-faint tabular-nums">
        Free test scan
        {pagesFound > 0 ? ` · ${formatCount(pagesFound)} pages found` : ""}
        {pagesScanned > 0 ? ` · ${formatCount(pagesScanned)} checked` : ""}
      </p>

      <div className="mt-4 flex items-center gap-7">
        <ScoreRing score={score} unavailable={score === null} />
        <div>
          <h1 className="text-[26px] font-semibold leading-tight tracking-tight">Your free FixList preview is ready</h1>
          <p className="mt-1.5 text-[15px] text-ink-muted">
            {totalFixes > 0
              ? `${formatCount(totalFixes)} ${totalFixes === 1 ? "issue" : "issues"} found · ${formatCount(detailedItems.length)} shown in your free preview`
              : "Your scan is complete."}
          </p>
        </div>
      </div>

      <OptionalChecksNotice scanRecord={scanRecord} />

      <GeoReadinessPanel
        geoReadiness={scanRecord?.geo_readiness}
        customerAccess="preview"
        siteOrigin={scanRecord?.website_url}
        completedAt={scanRecord?.completed_at || scanRecord?.created_at}
      />

      {detailedItems.length > 0 ? (
        <section className="mt-10" aria-labelledby="preview-findings-heading">
          <div className="flex items-baseline justify-between gap-4">
            <div>
              <h2 id="preview-findings-heading" className="text-[20px] font-semibold tracking-tight text-ink">What FixList found</h2>
              <p className="mt-1.5 max-w-[54ch] text-[12.5px] leading-relaxed text-ink-faint">
                Up to two of the highest-priority findings are shown with enough detail to judge the scan. Complete evidence, every affected URL, step-by-step instructions, copy, download and export require full access.
              </p>
            </div>
            <span className="shrink-0 text-[12px] text-ink-faint">Free preview</span>
          </div>

          <div className="mt-4 divide-y divide-hairline-soft border-y border-hairline-soft">
            {detailedItems.map((item, index) => {
              const title = cleanString(item.issue_title) || `Issue ${index + 1}`;
              const category = cleanString(item.customer_category);
              const priority = customerPriorityLabel(item.action_priority || item.priority);
              const pageCount = Math.max(0, Number(item.affected_page_count ?? item.page_count ?? 0));
              const explanation = cleanString(item.plain_english_explanation);
              const why = cleanString(item.why_it_matters);
              const recommendation = cleanString(item.recommended_value || item.simple_next_step);
              const who = customerOwnerLabel(item.who_can_do_this, item.requires_developer);
              const examplePage = cleanString(item.preview_example_page);
              return (
                <article key={item.id || item.fix_id || `${title}-${index}`} className="py-6">
                  <div className="flex flex-wrap items-start justify-between gap-x-5 gap-y-2">
                    <div className="min-w-0 flex-1">
                      <h3 className="text-[17px] font-medium tracking-tight text-ink">{title}</h3>
                      <p className="mt-1 text-[12px] font-medium text-ink-faint">
                        {[priority, category, pageCount > 0 ? `${item.affected_page_count_is_lower_bound === true ? "at least " : ""}${formatCount(pageCount)} ${pageCount === 1 ? "page" : "pages"}` : ""].filter(Boolean).join(" · ")}
                      </p>
                    </div>
                  </div>

                  {explanation ? <p className="mt-3 max-w-[58ch] text-[14px] leading-relaxed text-ink-muted">{explanation}</p> : null}

                  <dl className="mt-4 space-y-3">
                    {why ? (
                      <div>
                        <dt className="text-[11px] font-semibold uppercase tracking-[0.08em] text-ink-faint">Why it matters</dt>
                        <dd className="mt-1 max-w-[58ch] text-[13.5px] leading-relaxed text-ink-muted">{why}</dd>
                      </div>
                    ) : null}
                    {recommendation ? (
                      <div>
                        <dt className="text-[11px] font-semibold uppercase tracking-[0.08em] text-ink-faint">What to change</dt>
                        <dd className="mt-1 max-w-[58ch] text-[13.5px] leading-relaxed text-ink">{recommendation}</dd>
                      </div>
                    ) : null}
                    {examplePage ? (
                      <div>
                        <dt className="text-[11px] font-semibold uppercase tracking-[0.08em] text-ink-faint">Example affected page</dt>
                        <dd className="mt-1 max-w-[58ch] break-all text-[12.5px] leading-relaxed text-ink-muted">{examplePage}</dd>
                      </div>
                    ) : null}
                  </dl>

                  <p className="mt-4 text-[12px] text-ink-faint"><span className="font-medium text-ink-muted">Who:</span> {who}</p>
                  <p className="mt-3 text-[11.5px] leading-relaxed text-ink-faint">
                    The complete affected-page list, technical evidence and reusable export are reserved for full access.
                  </p>
                </article>
              );
            })}
          </div>
        </section>
      ) : null}

      {hiddenFixCount > 0 ? (
        <section className="mt-9 rounded-2xl border border-hairline-soft bg-white/45 px-5 py-5" aria-labelledby="more-preview-findings-heading">
          <div className="flex items-baseline justify-between gap-4">
            <h2 id="more-preview-findings-heading" className="text-[17px] font-semibold tracking-tight text-ink">More fixes are ready</h2>
            <span className="text-[11px] uppercase tracking-[0.08em] text-ink-faint">Locked</span>
          </div>
          <p className="mt-3 text-[12.5px] leading-relaxed text-ink-muted">
            {formatCount(hiddenFixCount)} more {hiddenFixCount === 1 ? "fix is" : "fixes are"} included in your complete FixList.
          </p>
        </section>
      ) : null}

      <section className="mt-10 rounded-2xl border border-hairline-soft bg-white p-6" aria-labelledby="unlock-preview-heading">
        <h2 id="unlock-preview-heading" className="text-[21px] font-semibold tracking-tight text-ink">Unlock full FixList</h2>
        <p className="mt-2 max-w-[54ch] text-[14px] leading-relaxed text-ink-muted">
          Pay {UNLOCK_PRICE_LABEL} once to open every finding, every affected URL, complete evidence and implementation guidance. Full access also enables copy, CSV/PDF/JSON downloads, exports and future Standard 150 scans.
        </p>
        <p className="mt-3 text-[12.5px] leading-relaxed text-ink-faint">
          Free preview is view-only. The complete URL lists and export payloads are not sent to this browser until access is confirmed.
        </p>
        <div className="mt-5">
          <UnlockAccessButton />
        </div>
      </section>
    </div>
  );
}

function FixRow({ item, cms, embedded = false, suggestion: suppliedSuggestion }) {
  const [open, setOpen] = useState(embedded);
  // The presentation seam already computed this for canonical rows. Legacy rows
  // reach the same deterministic suggestion here rather than going without one.
  const suggestion = useMemo(
    () => suppliedSuggestion || repairSuggestion(item),
    [suppliedSuggestion, item],
  );
  const [showAllPages, setShowAllPages] = useState(false);
  const [copied, setCopied] = useState(false);
  const severe = item.priority === "critical" || item.priority === "high";
  const cmsSteps = item.optionalRedirectShortcut ? [] : getCmsSteps(cms, item);
  const evidenceItems = buildEvidenceItems(item).slice(0, 4);
  const availableCount = item.affectedPages.length;
  const reportedCount = Math.max(Number(item.pageCount || 0), availableCount);
  const shownPages = showAllPages ? item.affectedPages : item.affectedPages.slice(0, 8);
  const extraCount = Math.max(0, availableCount - shownPages.length);

  async function copyAffectedUrls() {
    try {
      const text = serializeAffectedUrlsText(item);
      await navigator.clipboard.writeText(text);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    } catch (error) {
      console.warn("Could not copy affected URLs.", error);
    }
  }

  function downloadAffectedUrls() {
    const csv = serializeAffectedUrlsCsv(item);
    const host = safeHostname(item.websiteUrl) || "website";
    const rule = String(item.rule || "finding").replace(/[^a-z0-9_-]+/gi, "-").replace(/^-+|-+$/g, "").toLowerCase();
    downloadTextFile(csv, `fixlist-${host}-${rule || "finding"}-urls.csv`, "text/csv;charset=utf-8");
  }

  return (
    <div className={embedded ? "border-b-0" : "border-b border-hairline-soft"}>
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
        className={embedded ? "hidden" : "flex w-full items-start gap-3.5 py-5 text-left focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ink"}
      >
        <span className={`mt-[7px] h-[7px] w-[7px] shrink-0 rounded-full ${severe ? "bg-crit" : "bg-warnink"}`} />
        <span className="min-w-0 flex-1">
          <span className="block text-[16px] font-medium tracking-tight">{item.title}</span>
          <span className="mt-1 block text-[12px] font-medium text-ink-faint">
            {customerPriorityLabel(item.priority)} · {item.customerCategory}
            {reportedCount > 0 ? ` · ${reportedCount} ${reportedCount === 1 ? "page" : "pages"}` : ""}
          </span>
          <span className="mt-1 block text-[13.5px] text-ink-muted">{clampText(item.explanation, 140)}</span>
        </span>
        <span className="mt-0.5 flex shrink-0 items-center gap-3">
          <span className="hidden text-[12px] text-ink-faint sm:block">{item.needsHelp ? "Web developer" : "You"}</span>
          <span className={`text-[12px] leading-none text-ink-faint transition-transform ${open ? "rotate-90" : ""}`}>›</span>
        </span>
      </button>

      {open ? (
        <div className={embedded ? "pb-1 text-[14px] text-ink-muted" : "pb-6 pl-[21px] text-[14px] text-ink-muted"}>
          <div className="text-[11px] font-semibold uppercase tracking-[0.08em] text-ink-faint">Why this matters</div>
          <p className="mt-1 max-w-[56ch]">{item.whyItMatters}</p>

          {evidenceItems.length > 0 ? (
            <details className="mt-5 max-w-[60ch] rounded-lg border border-hairline-soft px-3 py-2.5">
              <summary className="cursor-pointer text-[12.5px] font-medium text-ink-muted">Technical details</summary>
              <p className="mt-2 text-[12.5px] leading-relaxed text-ink-faint">
                {evidenceItems.map((entry) => `${entry.label}: ${entry.value}`).join(" · ")}
              </p>
            </details>
          ) : null}

          {item.groupingExplanation ? (
            <>
              <div className="mt-5 text-[11px] font-semibold uppercase tracking-[0.08em] text-ink-faint">Why these pages are grouped</div>
              <p className="mt-1 max-w-[56ch] text-[13.5px]">{item.groupingExplanation}</p>
            </>
          ) : null}

          {item.optionalRedirectShortcut ? (
            <p className="mt-4 max-w-[56ch] text-[13.5px] leading-relaxed">{item.recommendation}</p>
          ) : embedded ? (
            suggestion.bestApproach ? (
              <>
                <div className="mt-5 text-[11px] font-semibold uppercase tracking-[0.08em] text-ink-faint">How to approach it</div>
                <p className="mt-1 max-w-[56ch] text-[13.5px] leading-relaxed">{suggestion.bestApproach}</p>
              </>
            ) : null
          ) : (
            <SuggestedFix suggestion={suggestion} />
          )}

          {cmsSteps.length > 0 ? (
            <>
              <div className="mt-6 text-[11px] font-semibold uppercase tracking-[0.08em] text-ink-faint">What to do</div>
              <details className="mt-2 max-w-[60ch]">
                <summary className="cursor-pointer text-[13px] font-medium text-ink-muted underline decoration-hairline underline-offset-4">Step-by-step instructions</summary>
                <ol className="mt-3 list-decimal space-y-2 pl-5 text-ink">
                  {cmsSteps.map((step, index) => <li key={`${step}-${index}`} className="pl-1 leading-relaxed">{step}</li>)}
                </ol>
              </details>
            </>
          ) : null}

          {reportedCount > 0 ? (
            <>
              <div className="mt-6 flex flex-wrap items-center justify-between gap-3">
                <div className="text-[11px] font-semibold uppercase tracking-[0.08em] text-ink-faint">
                  Affected pages <span className="font-normal tabular-nums">{availableCount}{reportedCount > availableCount ? ` of ${reportedCount}` : ""}</span>
                </div>
                {availableCount > 0 ? (
                  <div className="flex flex-wrap items-center gap-3 text-[12px]">
                    <button type="button" onClick={copyAffectedUrls} className="flex items-center gap-1.5 text-ink-muted transition-colors hover:text-ink">
                      <Copy className="h-3.5 w-3.5" />
                      {copied ? "Copied" : "Copy page list"}
                    </button>
                    <button type="button" onClick={downloadAffectedUrls} className="flex items-center gap-1.5 text-ink-muted transition-colors hover:text-ink">
                      <Download className="h-3.5 w-3.5" />
                      Download CSV
                    </button>
                  </div>
                ) : null}
              </div>

              {reportedCount > availableCount ? (
                <p className="mt-2 max-w-[60ch] rounded-md bg-warnink/[0.07] px-3 py-2 text-[12.5px] leading-relaxed text-ink-muted">
                  This saved result contains {availableCount} of {reportedCount} affected pages. Run a fresh scan after the update is published to capture the complete list.
                </p>
              ) : null}

              {item.excludedEvidenceCount > 0 ? (
                <p className="mt-2 max-w-[60ch] text-[12.5px] text-ink-faint">
                  {item.excludedEvidenceCount} non-HTML or system URL{item.excludedEvidenceCount === 1 ? " was" : "s were"} excluded from this customer-facing list.
                </p>
              ) : null}

              {shownPages.length > 0 ? (
                <div className="mt-3 space-y-2">
                  {shownPages.map((page, index) => (
                    <AffectedPage key={`${page}-${index}`} page={page} websiteUrl={item.websiteUrl} identityOptions={evidenceIdentityOptions(item)} index={index} />
                  ))}
                  {extraCount > 0 ? (
                    <button type="button" onClick={() => setShowAllPages(true)} className="mt-1 text-[13px] font-medium text-ink underline decoration-hairline underline-offset-4">
                      Show all {availableCount} pages
                    </button>
                  ) : null}
                  {showAllPages && availableCount > 8 ? (
                    <button type="button" onClick={() => setShowAllPages(false)} className="mt-1 text-[13px] text-ink-muted underline decoration-hairline underline-offset-4">
                      Show fewer pages
                    </button>
                  ) : null}
                </div>
              ) : null}
            </>
          ) : null}

        </div>
      ) : null}
    </div>
  );
}

function CmsPicker({ selectedCms, onChange }) {
  return (
    <div className="mt-16 flex items-center gap-3 text-[13.5px] text-ink-muted">
      <label htmlFor="cms-picker">Instructions written for</label>
      <select
        id="cms-picker"
        value={selectedCms}
        onChange={(event) => onChange(event.target.value)}
        className="cursor-pointer rounded-full border border-hairline bg-transparent px-3 py-1.5 text-[13px] font-medium text-ink focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ink"
      >
        {CMS_OPTIONS.map((cmsOption) => (
          <option key={cmsOption.value} value={cmsOption.value}>{cmsOption.label}</option>
        ))}
      </select>
    </div>
  );
}

function NoScanState({ onScan }) {
  return (
    <div className="mt-24">
      <h1 className="text-[26px] font-semibold leading-tight tracking-tight">No FixList yet.</h1>
      <p className="mt-2 max-w-[48ch] text-[15px] text-ink-muted">
        Run a scan and we&rsquo;ll turn what we find into a short, plain-English list of fixes — each with where to click and who should do it.
      </p>
      <button
        type="button"
        onClick={onScan}
        className="mt-6 rounded-full bg-ink px-5 py-2.5 text-[13px] font-medium text-paper transition-opacity hover:opacity-80 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ink"
      >
        Run my scan
      </button>
    </div>
  );
}

function AffectedPage({ page, websiteUrl, identityOptions, index }) {
  // One shared contract decides how a page reads and whether it may be a link,
  // so a card, a modal and an export cannot describe the same page differently.
  const link = evidenceLink(page, websiteUrl, identityOptions);
  const host = formatPageLabel(link.href || page);
  const showHost = link.isLinkable && cleanString(host) !== cleanString(link.label);

  return (
    <div className="flex items-start gap-2 rounded-md border border-hairline-soft px-2.5 py-2 text-[13px] tabular-nums">
      <span className="mt-0.5 w-5 shrink-0 text-right text-[11px] text-ink-faint">{index + 1}</span>
      <div className="min-w-0 flex-1">
        {link.isLinkable ? (
          // The label itself is the link: the audit found evidence rendered as
          // plain text with only a small icon to click.
          <a
            href={link.href}
            rel="noopener noreferrer"
            title={link.title}
            aria-label={link.linkName}
            className="block truncate font-medium text-ink underline decoration-hairline underline-offset-4 transition-colors hover:text-ink"
          >
            {link.label}
          </a>
        ) : (
          <p className="truncate font-medium text-ink" title={link.title}>{link.label}</p>
        )}
        {showHost ? <p className="break-all text-ink-faint">{host}</p> : null}
      </div>
      {link.isLinkable ? (
        <a
          href={link.href}
          rel="noopener noreferrer"
          title={link.title}
          className="shrink-0 p-1 text-ink-faint transition-colors hover:text-ink"
          aria-label={link.linkName}
        >
          <ExternalLink className="h-3.5 w-3.5" />
        </a>
      ) : null}
    </div>
  );
}

function normalizeAffectedPageList(values) {
  return unique((values || []).map(String).filter(isUsableAffectedPageUrl));
}

function isUsableAffectedPageUrl(value) {
  const raw = String(value || "").trim();
  if (!raw || /^(?:mailto|tel|javascript|data):/i.test(raw)) return false;
  let pathname = raw;
  try {
    pathname = new URL(raw, "https://fixlist.invalid").pathname || "/";
  } catch {}
  if (/^\/cdn-cgi\//i.test(pathname)) return false;
  if (/\.(?:avif|bmp|css|csv|doc|docx|eot|gif|ico|jpe?g|js|json|map|mjs|mp3|mp4|mpeg|mov|ogg|otf|pdf|png|ppt|pptx|svg|tiff?|ttf|wav|webm|webp|woff2?|xls|xlsx|xml|zip)$/i.test(pathname)) return false;
  return raw.startsWith("/") || /^https?:\/\//i.test(raw);
}

function downloadTextFile(content, filename, type) {
  const blob = new Blob([content], { type });
  const objectUrl = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = objectUrl;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);
}

function getHeroSub({ noHighConfidenceFindings, nextBestStep, activeCount }) {
  if (noHighConfidenceFindings && activeCount === 0) {
    return nextBestStep || "No high-confidence issues were found in the pages we checked.";
  }
  const word = ["", "One", "Two", "Three", "Four", "Five", "Six", "Seven", "Eight", "Nine"][activeCount] || activeCount;
  return `${word} fix${activeCount === 1 ? "" : "es"} to work through — start at the top.`;
}

function getLimitationNote(record) {
  // The scanner's own sentence carries the concrete numbers, so it is worth
  // showing -- but it is passed through rather than written here, so it goes
  // through the same gate as the limited-state copy.
  const limitation = customerSafeLimitationLine(record);
  if (record?.status === "limited" && record.result_integrity_verified === true
    && record.authority_verified !== true && record.release_gate_eligible !== true
    && Array.isArray(record.coverage_reasons) && record.coverage_reasons.includes("staged_rate_limit")) {
    // Select provider-neutral copy from the signed reason alone.
    const { title, detail, nextStep } = durableScanStatePresentation({
      status: "limited", coverage_reasons: ["staged_rate_limit"],
    });
    return `${title}. ${limitation || detail} ${nextStep}`;
  }
  if (limitation) return limitation;
  if (isHealthScoreUnavailable(record)) return "We couldn't verify enough usable pages to calculate a reliable score. These findings describe the evidence collected, not a complete site assessment.";
  if (record?.score_is_provisional === true) return "Scan coverage was limited, so this score is provisional. Fix what's below, then scan again for a fuller picture.";
  return "";
}

function websiteKeyOf(record) {
  const key = cleanString(record?.website_key);
  if (key) return key;
  return safeHostname(record?.website_url) || "";
}

export function normalizeRecommendation(item = {}, scanRecord = {}) {
  const legacyBlocked429 = shouldUseLegacyRateLimitPresentation(scanRecord, item);
  const evidence = legacyBlocked429 ? extractRecommendationEvidence(item, scanRecord) : {};
  const priority = legacyBlocked429 ? blockedPriority(item, evidence) : normalizePriority(item.priority);
  const category = String(item.category || "other").toLowerCase();
  const rawAffectedPages = unique(firstArray([item.affected_pages, item.pages, item.page_urls]).map(String));
  const fallbackPage = item.page_url || item.url || rawAffectedPages[0] || "";
  const combinedPages = unique([...rawAffectedPages, ...(fallbackPage ? [String(fallbackPage)] : [])]);
  const affectedPages = normalizeAffectedPageList(combinedPages);
  const bucket = legacyBlocked429 ? "needs_developer" : getIssueBucket(item);
  const customerCategory = legacyBlocked429 ? "Scan coverage" : item.customer_category || CATEGORY_LABELS[category] || humanize(category || "Website improvement");
  const title = legacyBlocked429 ? build429Title(evidence) : cleanString(item.issue_title || item.title || item.name) || buildSpecificTitle(item);
  const explanation = legacyBlocked429 ? build429Explanation(evidence) : cleanString(item.plain_english_explanation || item.plain_english_summary || item.explanation || item.description || item.summary || item.recommendation) || buildSpecificExplanation(item);
  const whyItMatters = legacyBlocked429 ? build429Why(evidence) : cleanString(item.why_it_matters || item.impact || item.reason) || buildSpecificWhy(item);
  const recommendation = legacyBlocked429 ? build429Recommendation(evidence) : cleanString(item.simple_next_step || item.recommended_value || item.recommendation || item.suggested_fix || item.ai_recommendation) || "Review the affected page and make the recommended update.";
  const needsHelp = bucket === "needs_developer";

  return {
    id: item.id || item.fix_id || stableId(`${fallbackPage}|${category}|${title}`),
    original: item,
    // Preserve the sealed Stage-3 presentation fields through this legacy
    // wrapper. Their row-level validators still decide whether to display them.
    stage3_priority_factors: item.stage3_priority_factors,
    stage3_counts: item.stage3_counts,
    rule: cleanString(item.rule || item.issue_type),
    category,
    priority,
    bucket,
    customerCategory,
    title,
    explanation,
    whyItMatters,
    recommendation,
    affectedPages,
    sourcePages: normalizeAffectedPageList(firstArray([item.source_pages, item.evidence?.source_pages])),
    pageCount: Math.max(Number(item.affected_page_count || item.page_count || 0), affectedPages.length),
    ...(item.affected_page_count_is_lower_bound === true ? { affected_page_count_is_lower_bound: true } : {}),
    excludedEvidenceCount: Math.max(0, combinedPages.length - affectedPages.length),
    websiteUrl: cleanString(scanRecord?.website_url || scanRecord?.raw?.scanner?.website_url),
    templateFamily: cleanString(item.page_template_family),
    currentValue: legacyBlocked429 ? "HTTP 429 — crawler was rate-limited or blocked" : cleanString(item.current_value || item.current || item.detected_value),
    pageType: legacyBlocked429 && evidence.scopeRelationship === "sibling_sous_dossier" ? "Related site section" : cleanString(item.page_type || item.page_value_label || item.business_importance),
    defectClass: legacyBlocked429 ? "Rate-limit / crawler access" : cleanString(item.primary_defect_class || item.meta_regeneration_gate),
    pageValueLabel: legacyBlocked429 ? evidence.businessValueLabel : cleanString(item.page_value_label),
    businessImportance: legacyBlocked429 ? evidence.businessImportance : cleanString(item.business_importance),
    metaGate: cleanString(item.meta_regeneration_gate),
    scopeRelationship: legacyBlocked429 ? evidence.scopeRelationship : cleanString(item.scope_relationship),
    pageScope: cleanString(item.page_scope),
    evidenceStatus: cleanString(item.evidence_status || item.verification_state),
    metadataStateCounts: normalizeMetadataStateCounts(item.metadata_state_counts),
    combinedRules: firstArray([item.combined_rules]).map(String),
    groupingExplanation: cleanString(item.grouping_explanation),
    needsHelp,
    estimatedTime: cleanString(item.estimated_time || item.time_estimate),
    confidenceScore: Number(item.confidence_score || 0),
    generalSteps: legacyBlocked429 ? build429Steps(evidence) : buildGeneralSteps(item, recommendation, needsHelp),
  };
}

const META_DESCRIPTION_GAP_RULES = new Set(["missing_meta_description", "empty_meta_description", "malformed_meta_description", "meta_description_unusable"]);
const META_DESCRIPTION_STATE_BY_RULE = {
  missing_meta_description: "missing",
  empty_meta_description: "empty",
  malformed_meta_description: "malformed",
};

function hasVersionedRepairContract(item = {}) {
  const persisted = item?.original && typeof item.original === "object" ? item.original : item;
  return Boolean(
    cleanString(persisted?.repair_contract_version || persisted?.repairContractVersion)
      || cleanString(persisted?.repair_snapshot_contract_version || persisted?.repairSnapshotContractVersion),
  );
}

function hasExplicitSharedRepairConfirmation(item = {}) {
  const persisted = item?.original && typeof item.original === "object" ? item.original : item;
  const context = persisted?.priority_context || persisted?.priorityContext || {};
  return persisted?.shared_repair_confirmed === true
    || persisted?.sharedRepairConfirmed === true
    || context?.shared_repair_confirmed === true;
}

function normalizeMetadataStateCounts(value = {}) {
  const input = value && typeof value === "object" ? value : {};
  return {
    missing: Math.max(0, Number(input.missing || 0)),
    empty: Math.max(0, Number(input.empty || input.present_empty || 0)),
    malformed: Math.max(0, Number(input.malformed || 0)),
  };
}

function metadataStateCountsForRecommendation(item = {}) {
  const existing = normalizeMetadataStateCounts(item.metadataStateCounts);
  if (existing.missing + existing.empty + existing.malformed > 0) return existing;
  const state = META_DESCRIPTION_STATE_BY_RULE[String(item.rule || "").toLowerCase()];
  if (!state) return existing;
  const count = Math.max(Number(item.pageCount || 0), item.affectedPages?.length || 0, 1);
  return { ...existing, [state]: count };
}

function addMetadataStateCounts(left = {}, right = {}) {
  const a = normalizeMetadataStateCounts(left);
  const b = normalizeMetadataStateCounts(right);
  return { missing: a.missing + b.missing, empty: a.empty + b.empty, malformed: a.malformed + b.malformed };
}

function metadataStateCountTotal(value = {}) {
  const counts = normalizeMetadataStateCounts(value);
  return counts.missing + counts.empty + counts.malformed;
}

function strongestPriority(left, right) {
  const rank = { critical: 4, high: 3, medium: 2, low: 1 };
  const a = normalizePriority(left);
  const b = normalizePriority(right);
  return (rank[b] || 0) > (rank[a] || 0) ? b : a;
}

function metaDescriptionFamilyLabel(family) {
  return String(family || "template").replace(/^activity_detail$/, "activity/detail").replace(/_/g, " ");
}

function metaDescriptionCopy(family) {
  const label = metaDescriptionFamilyLabel(family);
  return {
    title: `Add usable meta descriptions to ${label} pages`,
    explanation: "Some pages are missing the meta-description tag, while others output a blank or invalid value. Because these pages use the same page pattern, fix the shared template rather than editing every URL one by one.",
    why: "Meta descriptions often appear beneath page titles in search results. When one is missing or blank, search engines must create their own snippet from page content. That snippet may be less specific or persuasive, giving the site less control over how each page is presented and potentially reducing qualified clicks. Fixing the shared template improves many pages at once.",
    recommendation: "Repair the shared metadata template so every affected page outputs exactly one non-empty, page-specific, plain-text meta description, with a reliable fallback when the dedicated SEO field is blank.",
    grouping: `All affected URLs use the ${label} page pattern. One template correction may resolve the problem across the entire group.`,
  };
}

function mergeMetaDescriptionRecommendations(items = []) {
  const output = [];
  const groups = new Map();
  for (const item of items) {
    // Versioned repair snapshots already carry server-owned identity, grouping,
    // and canonical order. Legacy meta-description synthesis must never re-key
    // or merge those rows before the repair-contract gate sees them.
    if (hasVersionedRepairContract(item) || !META_DESCRIPTION_GAP_RULES.has(String(item.rule || "").toLowerCase())) {
      output.push(item);
      continue;
    }
    const family = item.templateFamily || "template";
    const key = `meta_description_unusable|${family}`;
    const copy = metaDescriptionCopy(family);
    const found = groups.get(key);
    if (!found) {
      const counts = metadataStateCountsForRecommendation(item);
      const merged = {
        ...item,
        id: stableId(key),
        rule: "meta_description_unusable",
        title: copy.title,
        explanation: copy.explanation,
        whyItMatters: copy.why,
        recommendation: copy.recommendation,
        groupingExplanation: copy.grouping,
        metadataStateCounts: counts,
        combinedRules: unique([...(item.combinedRules || []), item.rule].filter(Boolean)),
        pageCount: Math.max(item.affectedPages.length, metadataStateCountTotal(counts)),
      };
      groups.set(key, { index: output.length, item: merged });
      output.push(merged);
      continue;
    }
    const merged = found.item;
    merged.affectedPages = unique([...merged.affectedPages, ...item.affectedPages]);
    merged.sourcePages = unique([...merged.sourcePages, ...item.sourcePages]);
    merged.priority = strongestPriority(merged.priority, item.priority);
    merged.metadataStateCounts = addMetadataStateCounts(merged.metadataStateCounts, metadataStateCountsForRecommendation(item));
    merged.combinedRules = unique([...merged.combinedRules, ...(item.combinedRules || []), item.rule].filter(Boolean));
    merged.pageCount = Math.max(merged.affectedPages.length, metadataStateCountTotal(merged.metadataStateCounts));
    merged.needsHelp = merged.needsHelp || item.needsHelp;
    output[found.index] = merged;
  }
  return output;
}

function extractRecommendationEvidence(item = {}, scanRecord = {}) {
  const affectedPages = firstArray([item.affected_pages, item.pages, item.page_urls]);
  const pageUrl = item.page_url || item.url || affectedPages[0] || "";
  const allPages = unique([...affectedPages, ...(pageUrl ? [pageUrl] : [])].map(String));
  const scanUrl = scanRecord?.website_url || scanRecord?.raw?.scanner?.website_url || scanRecord?.debug?.website_url || "";
  const scopeRelationship = classifyScopeRelationship({ scanUrl, pageUrl, affectedPages: allPages });
  const path = firstPath(allPages);
  const statusCode = getFirstNumber([item.status_code, item.current_status_code, item.http_status, item.evidence?.status_code]);
  const sourcePages = firstArray([item.source_pages, item.evidence?.source_pages]);
  const affectedCount = allPages.length;
  const businessValueLabel = scopeRelationship === "sibling_sous_dossier"
    ? "Related section on the same parent domain"
    : isEnergyPath(path) || isImportantBusinessPath(path)
      ? "Potentially important path"
      : "Standard page";
  const businessImportance = scopeRelationship === "sibling_sous_dossier"
    ? "same_parent_sibling_sous_dossier"
    : isEnergyPath(path) || isImportantBusinessPath(path)
      ? "potentially_important"
      : "standard";
  return { affectedPages: allPages, scanUrl, pageUrl, path, statusCode, sourcePages, affectedCount, scopeRelationship, businessValueLabel, businessImportance };
}

function isBlocked429(item = {}) {
  return isRateLimitFinding(item);
}

function build429Title(evidence) {
  if (evidence.scopeRelationship === "sibling_sous_dossier") return "Check rate limiting on a related site section";
  if (evidence.affectedCount > 1) return "Check pages blocked by rate limiting";
  return "Check this HTTP 429 scan block";
}

function build429Explanation(evidence) {
  if (evidence.scopeRelationship === "sibling_sous_dossier") {
    return "The scanner hit HTTP 429 on a path under the same parent domain but outside the selected site section. This usually means a shared server, CDN, firewall, or bot-protection layer rate-limited the crawler.";
  }
  return "The page returned HTTP 429 during the scan. That usually means the server, CDN, firewall, or bot-protection layer rate-limited the crawler. Verify whether normal users and legitimate search crawlers can load it before treating it as a confirmed broken customer page.";
}

function build429Why(evidence) {
  if (evidence.scopeRelationship === "sibling_sous_dossier") {
    return "This is useful same-parent-domain access evidence, but it should not be described as part of the selected customer journey unless the crawl scope or source-page evidence proves it belongs there.";
  }
  return "Rate limiting can hide pages from crawlers if configured too aggressively. But a 429 is not the same as a confirmed broken page, so the next step is to verify crawler and user access rather than rewrite the page.";
}

function build429Recommendation(evidence) {
  if (evidence.scopeRelationship === "sibling_sous_dossier") {
    return "Ask your web person to review rate-limit and bot-protection rules for the parent domain and confirm whether this related site section should be part of the selected scan scope.";
  }
  return "Ask your web person to check server, CDN, firewall, and bot-protection logs for this URL and confirm whether Googlebot and normal users can access it.";
}

function build429Steps(evidence) {
  const base = [
    "Send the affected URL or URL group to your web person.",
    "Check server, CDN, firewall, and bot-protection logs for HTTP 429 responses.",
    "Confirm whether Googlebot and normal users can load the page without being rate-limited.",
  ];
  if (evidence.scopeRelationship === "sibling_sous_dossier") {
    return [
      ...base,
      "Confirm whether this related site section should be included in the current scan scope or treated as parent-domain evidence only.",
      "Adjust rate-limit rules only if legitimate crawlers or users are being blocked.",
    ];
  }
  return [...base, "Adjust rate-limit rules if legitimate crawlers are blocked, then run FixList again."];
}

function blockedPriority(item, evidence) {
  const original = normalizePriority(item.priority);
  if (evidence.affectedCount >= 3) return original === "low" ? "medium" : original;
  if (evidence.scopeRelationship === "sibling_sous_dossier") return original === "critical" || original === "high" ? "medium" : original;
  if (evidence.businessImportance === "potentially_important") return original === "low" ? "medium" : original;
  return original === "critical" || original === "high" ? "medium" : original;
}

function classifyScopeRelationship({ scanUrl, pageUrl, affectedPages }) {
  const scanHost = safeHostname(scanUrl);
  const pageHost = safeHostname(pageUrl || affectedPages?.[0] || "") || scanHost;
  const scanRoot = rootDomain(scanHost);
  const pageRoot = rootDomain(pageHost);
  const pathText = [pageUrl, ...(affectedPages || [])].join(" ").toLowerCase();
  const scanText = String(scanUrl || "").toLowerCase();
  const sameParent = scanRoot && pageRoot && scanRoot === pageRoot;

  if (sameParent && isEnergyPath(scanText) && isCreditPath(pathText) && !isEnergyPath(pathText)) return "sibling_sous_dossier";
  if (sameParent && scanHost && pageHost && scanHost !== pageHost) return "same_parent_domain";
  return "";
}

function isEnergyPath(value) {
  const text = String(value || "").toLowerCase();
  return ENERGY_PATH_HINTS.some((hint) => text.includes(hint));
}

function isCreditPath(value) {
  const text = String(value || "").toLowerCase();
  return CREDIT_PATH_HINTS.some((hint) => text.includes(hint));
}

function isImportantBusinessPath(value) {
  const text = String(value || "").toLowerCase();
  return /devis|quote|simulation|simulateur|calcul|calculator|comparateur|pricing|tarif|contact|checkout|booking|reservation|product|produit|collection|category|fournisseur/.test(text);
}

function firstPath(values) {
  const value = Array.isArray(values) ? values.find(Boolean) : values;
  try {
    if (/^https?:\/\//i.test(String(value || ""))) return new URL(value).pathname || "/";
  } catch {}
  return String(value || "");
}

function buildSpecificTitle(item = {}) {
  const category = String(item.category || "").toLowerCase();
  const rule = String(item.rule || "").toLowerCase();
  if (rule.includes("long_title") || category === "meta_title") return "Improve this page's Google title";
  if (rule.includes("description") || category === "meta_description") return "Improve this page's Google description";
  if (rule.includes("schema") || category === "schema") return "Add business details for Google";
  if (rule.includes("canonical") || category === "canonical") return "Confirm the official version of this page";
  if (rule.includes("image_alt")) return "Add helpful image descriptions";
  if (rule.includes("h1") || category === "thin_content") return "Clarify the page content";
  return "Review this recommendation";
}

function buildSpecificExplanation(item = {}) {
  const current = cleanString(item.current_value || item.current);
  const page = firstArray([item.affected_pages])[0] || item.page_url || "this page";
  const category = String(item.category || "").toLowerCase();
  if (category === "meta_title") return current ? `The current Google title is: “${clampText(current, 160)}”. It may be too long or unclear for the page shown below.` : "This page's Google title needs a clearer, shorter version.";
  if (category === "meta_description") return current ? `The current Google description is: “${clampText(current, 180)}”. It may be too long, missing, or not clear enough for search results.` : "This page needs a clearer Google result description.";
  if (category === "schema") return `The page ${page} is missing structured business details that help Google understand the organization, service, product, or FAQ content.`;
  if (category === "canonical") return `The page ${page} does not clearly declare its official URL, which can cause duplicate-page confusion.`;
  return "FixList found this issue in the scan evidence for the affected page below.";
}

function buildSpecificWhy(item = {}) {
  const pageType = cleanString(item.page_type || item.page_value_label || item.business_importance);
  const category = String(item.category || "").toLowerCase();
  if (category === "meta_title") return pageType ? `This matters because this is a ${humanize(pageType)}. The Google title should make the page topic and offer clear before people click.` : "A better title can improve clarity in Google results and help visitors choose the right page.";
  if (category === "meta_description") return pageType ? `This matters because this is a ${humanize(pageType)}. The description should explain the value of the page and set the right expectation before the click.` : "A better description can improve how useful and trustworthy the result looks in Google.";
  if (category === "schema") return "Structured data can help Google understand who the business is, what it offers, and whether the page is trustworthy.";
  if (category === "canonical") return "Canonical settings help Google know which URL should get credit instead of splitting signals across duplicate versions.";
  return "Fixing this can improve how visitors and search engines understand the page.";
}

function buildGeneralSteps(item = {}, recommendation, needsHelp) {
  const existing = firstArray([item.what_to_do_steps, item.what_to_do, item.fix_steps, item.general_steps, item.next_steps, item.steps, item.action_steps]);
  if (existing.length > 0) return existing.map(String).slice(0, 6);
  if (needsHelp) return ["Share this item and its affected-URL export with your web person.", "Ask them to apply the rule-specific change across every affected URL.", "Publish the fix and run FixList again."];

  const category = String(item.category || "").toLowerCase();
  if (category === "meta_title") return ["Open the affected page in your CMS.", "Write a shorter title that names the specific page, service, product, or tool.", "Put the most important phrase near the beginning and keep the brand at the end.", "Publish and run FixList again."];
  if (category === "meta_description") return ["Open the affected page's SEO settings.", "Write one concise description that says what the visitor can do on this page.", "Mention the main benefit or next step, not generic marketing copy.", "Publish and run FixList again."];
  if (category === "schema") return ["Choose the right schema type for the page, such as Organization, LocalBusiness, Product, FAQ, or Breadcrumb.", "Add the schema through your CMS, SEO plugin, theme, or developer.", "Validate the page with a structured data checker."];
  if (category === "canonical") return ["Open the affected page or template.", "Set the canonical URL to the clean official version of the page.", "Check that duplicate, filter, and tracking URLs point back to the official version."];
  return ["Open the affected page or shared template.", recommendation, "Publish the change and run FixList again."];
}

function getCmsSteps(cms, recommendation) {
  if (isBlocked429(recommendation.original)) {
    return [
      "Do not edit page copy first. This is a server, CDN, firewall, or bot-protection check.",
      "Use Copy all or Download CSV under Affected URLs and send the complete list to your web person.",
      "Ask them to check access logs for HTTP 429 or challenge responses on those URLs.",
      "Confirm whether Googlebot and normal users can access the pages, adjust rules only when legitimate access is blocked, then rescan.",
    ];
  }

  const specificSteps = getRuleSpecificSteps(recommendation);
  if (specificSteps.length > 0) return [getCmsOpeningStep(cms, recommendation), ...specificSteps].slice(0, 6);

  const existing = Array.isArray(recommendation.generalSteps) ? recommendation.generalSteps.filter(Boolean) : [];
  if (existing.length > 0) return [getCmsOpeningStep(cms, recommendation), ...existing].slice(0, 6);
  return [getCmsOpeningStep(cms, recommendation), recommendation.recommendation, "Publish the update and run FixList again to verify the issue is gone."];
}

function getRuleSpecificSteps(recommendation) {
  const rule = String(recommendation.rule || recommendation.original?.rule || "").toLowerCase();
  const category = String(recommendation.category || recommendation.original?.category || "").toLowerCase();

  if (rule === "internal_link_redirect") return [
    "Use Copy all or Download CSV under Affected URLs so none of the flagged links are missed.",
    "Search your CMS, navigation, templates, and codebase for each old URL and replace it with the final destination URL shown by the redirect evidence.",
    "Publish the changes, clear any site or CDN cache, and test a representative URL from each affected page family.",
    "Run FixList again; the internal-link redirect count should fall to zero.",
  ];
  if (rule === "sitemap_redirect") return [
    "Export the complete affected-URL list below.",
    "Replace every redirecting sitemap entry with the final 200-status canonical URL; do not leave the old URL in the XML sitemap.",
    "Regenerate the sitemap, open it directly to confirm the old URLs are gone, and resubmit it in Google Search Console.",
    "Run FixList again to verify no sitemap entries redirect.",
  ];
  if (rule === "sitemap_canonicalized_url") return [
    "Export the affected URLs below and identify the canonical destination for each one.",
    "Remove each non-preferred URL from the sitemap and add only its final self-canonical, indexable URL.",
    "Regenerate and resubmit the sitemap, then verify a sample in page source and Google Search Console.",
    "Run FixList again to confirm the conflict is resolved.",
  ];
  if (rule === "sitemap_indexability_conflict") return [
    "Export the full affected-URL list below.",
    "For each URL, choose one outcome: remove it from the sitemap if it should stay noindexed or blocked, or make it crawlable and indexable if it should rank.",
    "Regenerate the sitemap and confirm it contains only preferred, indexable URLs.",
    "Run FixList again to verify the sitemap and indexability settings agree.",
  ];
  if (rule === "redirect_chain") return [
    "Export the complete URL list and inspect the redirect path for each affected URL.",
    "Change the first redirect, internal links, and sitemap entries to point directly to the final destination, removing intermediate hops.",
    "Clear caches and verify each affected URL reaches the final page in no more than one redirect.",
    "Run FixList again to confirm the chains are gone.",
  ];
  if (rule === "redirect_destination_noindex") return [
    "Export every affected URL and review the destination page for each redirect.",
    "If the destination should rank, remove its noindex directive. If it should not rank, redirect to a relevant indexable page or remove the source link or sitemap entry.",
    "Verify the final destination returns 200, is crawlable, and has the intended indexability setting.",
    "Run FixList again to confirm the conflicting redirects are resolved.",
  ];
  if (/redirect_destination_(?:failed|blocked)/.test(rule)) return [
    "Export the full affected-URL list and test each redirect destination directly.",
    "Restore the intended destination or update the redirect to the closest relevant live, crawlable page.",
    "Update internal links and sitemap entries so they also point directly to the working destination.",
    "Run FixList again after deployment to verify every destination is available.",
  ];
  if (/broken|404|410/.test(rule) || category === "404_error") return [
    "Export the affected URLs and decide whether each page should be restored, redirected, or removed.",
    "Restore pages that should exist; otherwise add a 301 redirect to the closest relevant live page.",
    "Update or remove every internal link and sitemap entry that still references the broken URL.",
    "Test the URLs directly, then run FixList again.",
  ];
  if (/canonical/.test(rule) || category === "canonical") return [
    "Use the URL list below to identify whether this is one shared-template problem or a small number of page-specific settings.",
    "Add or correct one self-referencing canonical tag per public page using its clean final URL.",
    "Inspect rendered page source on representative URLs from every affected family and confirm exactly one correct canonical is present.",
    "Publish and run FixList again.",
  ];
  if (/missing_meta_description|empty_meta_description|malformed_meta_description|meta_description_unusable/.test(rule) || category === "meta_description") return [
    "Use the status breakdown and URL export below to confirm which page groups are missing the tag, outputting an empty value, or using invalid markup.",
    "In the shared <head> metadata template, identify the source field used for each page's description, such as a dedicated SEO field, activity summary, category, or database value.",
    "Output exactly one non-empty, page-specific, plain-text meta description. When the dedicated SEO field is blank, build a reliable fallback from the page title or activity name, category, location, and main benefit.",
    "Strip HTML, placeholder text, line breaks, and repeated whitespace, and make sure the description appears in the initial server-rendered page source.",
    "Check a representative URL from each reported status, publish the change, and run FixList again.",
  ];
  if (/title/.test(rule) || category === "meta_title") return [
    "Export the affected URLs and group pages that share the same title template.",
    "Update the page field or shared title template so each indexable page has a specific title describing its topic or offer.",
    "Check representative page source from each family and confirm the title is unique, clear, and not cut off.",
    "Publish and run FixList again.",
  ];
  if (/image_alt|missing_alt|alt_text/.test(rule) || category === "image_alt_text" || category === "alt_text") return [
    "Export the affected URLs and open one representative page from each page family.",
    "Update the CMS image field or shared image component so meaningful images receive short, specific alt text; keep decorative images empty.",
    "Verify several affected pages in rendered HTML to confirm the template change applied consistently.",
    "Publish and run FixList again.",
  ];
  if (/missing_h1|multiple_h1/.test(rule) || category === "thin_content") return [
    "Open a representative affected page and locate the shared heading field or template.",
    rule.includes("multiple") ? "Keep the main page title as the only H1 and change supporting headings to H2 or H3 without changing their visual style." : "Add one clear H1 that describes the page's main topic; keep supporting sections as H2 or H3.",
    "Check representative pages from every affected family, publish the change, and run FixList again.",
  ];
  if (/schema/.test(rule) || category === "schema") return [
    "Choose the schema type that matches the page, such as Organization, LocalBusiness, Product, FAQ, or BreadcrumbList.",
    "Implement it in the shared template, CMS plugin, or page settings using values that are visible and accurate on the page.",
    "Validate representative affected URLs with a structured-data testing tool, fix errors, then publish and rescan.",
  ];
  return [];
}

function getCmsOpeningStep(cms, recommendation) {
  const repeated = Number(recommendation.pageCount || 0) > 1 || ["family", "cross_cutting", "sitewide"].includes(recommendation.pageScope);
  const label = CMS_OPTIONS.find((option) => option.value === cms)?.label || "your website editor";
  if (recommendation.needsHelp) return `Open ${label} with your web person and ${repeated ? "locate the shared template, navigation, sitemap, or routing rule behind this group" : "locate the setting or code responsible for this URL"}.`;
  return `Open ${label} and ${repeated ? "locate the shared template or collection used by these pages" : "open the affected page's SEO or content settings"}.`;
}

function buildEvidenceItems(recommendation) {
  const items = [];
  const metadataBreakdown = formatMetadataStateBreakdown(recommendation.metadataStateCounts);
  if (metadataBreakdown) items.push({ label: "Description status", value: metadataBreakdown });
  if (recommendation.pageScope) items.push({ label: "Scope", value: humanize(recommendation.pageScope) });
  else if (recommendation.scopeRelationship) items.push({
    label: "Scope",
    value: customerScopeRelationshipLabel(recommendation.scopeRelationship),
  });
  if (recommendation.evidenceStatus) items.push({ label: "Evidence", value: humanize(recommendation.evidenceStatus) });
  if (recommendation.pageType) items.push({ label: "Page type", value: humanize(recommendation.pageType) });
  if (recommendation.pageValueLabel) items.push({ label: "Business value", value: recommendation.pageValueLabel });
  if (recommendation.defectClass) items.push({ label: "Issue type", value: humanize(recommendation.defectClass) });
  if (recommendation.metaGate) items.push({ label: "Meta gate", value: humanize(recommendation.metaGate) });
  if (recommendation.currentValue) items.push({ label: "Current value", value: clampText(recommendation.currentValue, 180) });
  return items.slice(0, 6);
}

function formatMetadataStateBreakdown(value = {}) {
  const counts = normalizeMetadataStateCounts(value);
  return [
    counts.missing > 0 ? `${counts.missing} missing` : "",
    counts.empty > 0 ? `${counts.empty} empty` : "",
    counts.malformed > 0 ? `${counts.malformed} malformed` : "",
  ].filter(Boolean).join(" · ");
}

// Converts a durable {run, fixList, fixItems} bundle into the flat record
// shape this page reads from.
export function normalizeDurableScanBundle(bundle = {}) {
  const run = bundle.run || {};
  const fixList = bundle.fixList || {};
  return {
    ...run,
    id: run.id || bundle.scan_id || "",
    scan_id: run.scan_id || run.id || bundle.scan_id || "",
    fix_list_id: fixList.id || run.fix_list_id || "",
    customer_access: bundle.access || "locked",
    authority_verified: bundle.authority_verified === true,
    result_integrity_verified: bundle.result_integrity_verified === true,
    is_authoritative: fixList.is_authoritative === true,
    health_score: run.health_score ?? fixList.health_score ?? null,
    health_grade: run.health_grade || fixList.health_grade || "",
    total_fixes: Math.max(0, Number(fixList.total_fixes || 0)),
    scan_status: run.scan_status || fixList.scan_status || "",
    score_is_provisional: run.score_is_provisional === true || fixList.score_is_provisional === true,
    no_high_confidence_findings: run.no_high_confidence_findings === true || fixList.no_high_confidence_findings === true,
    created_at: run.completed_at || run.created_date || run.queued_at || "",
    recommendations: Array.isArray(bundle.fixItems) ? bundle.fixItems : [],
    top_fix_ids: Array.isArray(bundle.top_fix_ids) ? bundle.top_fix_ids : run.top_fix_ids,
  };
}

function getRecommendations(record) {
  return firstArray([record?.recommendations, record?.fixes, record?.findings, record?.cleaned_fixes, record?.raw_fixes, record?.issues]);
}

function getPages(record) {
  return firstArray([record?.crawled_pages, record?.pages, record?.scanned_pages, record?.raw?.scanner?.pages_preview]);
}



function isHealthScoreUnavailable(record) {
  const status = cleanString(
    record?.health_score_status
      || record?.website_health_report?.health_score_status
      || record?.scan_summary?.health_score_status,
  );
  if (status === "insufficient_evidence") return true;
  return record?.health_score === null && record?.seo_score === null;
}

function getHealthScore(record) {
  if (isHealthScoreUnavailable(record)) return null;
  const candidates = [
    record?.health_score,
    record?.seo_score,
    record?.website_health_report?.health_score,
    record?.scan_summary?.health_score,
    record?.scan_summary?.score,
  ];
  const raw = candidates.find((value) => value !== null && value !== undefined && value !== "");
  const score = Number(raw);
  return Number.isFinite(score) ? Math.round(score) : null;
}

function getPagesScanned(record, pages) {
  const count = Number(record?.pages_crawled || record?.pages_scanned || record?.pages_checked || record?.scan_summary?.pages_scanned || record?.technical_audit_summary?.pages_crawled || pages.length || 0);
  return Number.isFinite(count) ? count : 0;
}

function getPagesFound(record) {
  const count = Number(record?.pages_found || record?.scan_summary?.pages_found || record?.technical_audit_summary?.pages_found || 0);
  return Number.isFinite(count) ? count : 0;
}

function isNoHighConfidenceFindings(record, recommendations = []) {
  const scanStatus = String(record?.scan_status || "");
  if (["incomplete_evidence", "inconclusive_insufficient_evidence", "blocked_or_incomplete"].includes(scanStatus)) return false;
  return record?.no_high_confidence_findings === true
    || record?.review_confidence_state === "no_high_confidence_findings"
    || scanStatus === "complete_no_high_confidence_findings"
    || recommendations.length === 0;
}

function getNextBestStep(record, noHighConfidenceFindings) {
  return cleanString(record?.website_health_report?.next_best_step || record?.next_best_step)
    || (noHighConfidenceFindings ? "No high-confidence issues were found in the scanned sample — consider a deeper crawl or manual review of money pages." : "");
}

function getBestSummary(record, pagesScanned, pagesFound, recommendations = []) {
  const issueCount = recommendations.length;
  if (isHealthScoreUnavailable(record)) {
    return `FixList could not check enough usable pages to calculate a reliable score. It kept ${issueCount || 0} item${issueCount === 1 ? "" : "s"} for you to review.`;
  }
  // The summary must count the same canonical action bands the customer sees.
  // Raw scanner severity is evidence context, not the work-queue order.
  const fixFirstCount = recommendations.filter((item) => priorityBucket(item) === "fix_first").length;
  const groupedCount = recommendations.filter(hasExplicitSharedRepairConfirmation).length;
  const pagesLabel = (count, qualifier = "") => `${formatCount(count)}${qualifier ? ` ${qualifier}` : ""} ${Number(count) === 1 ? "page" : "pages"}`;
  const coverage = pagesFound > 0
    ? `FixList found ${pagesLabel(pagesFound)} and checked ${pagesLabel(pagesScanned, "representative")}.`
    : `FixList checked ${pagesLabel(pagesScanned, "representative")}.`;
  const priorities = fixFirstCount > 0
    ? ` It found ${issueCount} improvement${issueCount === 1 ? "" : "s"}; ${fixFirstCount} ${fixFirstCount === 1 ? "is" : "are"} in Fix first.`
    : ` It found ${issueCount} improvement${issueCount === 1 ? "" : "s"} to work through.`;
  const grouping = groupedCount > 0 ? " Several affect shared page patterns, so one change can improve many pages at once." : "";
  return `${coverage}${priorities}${grouping}`;
}


function getIssueBucket(item = {}) {
  const owner = String(item.who_can_do_this || item.owner || "").toLowerCase();
  const status = String(item.status || "").toLowerCase();
  const difficulty = String(item.difficulty || "").toLowerCase();
  const text = `${item.rule || ""} ${item.category || ""} ${item.title || ""} ${item.issue_title || ""} ${item.recommended_value || ""} ${item.why_it_matters || ""}`.toLowerCase();
  if (owner === "you_or_your_web_person") return "needs_approval";
  if (owner.includes("web") || owner.includes("developer") || difficulty === "developer" || status === "needs_developer") return "needs_developer";
  if (/429|server[_ -]?error|firewall|bot protection|cloudflare|rate.limit|crawlable html|javascript|rendering|route.boundary|routing|checkout|login|dashboard/.test(text)) return "needs_developer";
  if (status === "auto_fixed" || item.can_auto_fix) return "auto_fixed";
  return "needs_approval";
}

function normalizePriority(value) {
  const priority = String(value || "").toLowerCase();
  if (["critical", "high", "medium", "low"].includes(priority)) return priority;
  return "medium";
}



function formatPageLabel(page) {
  try {
    const url = new URL(page);
    return url.hostname;
  } catch {
    return String(page || "Page").replace(/^https?:\/\//, "");
  }
}

function formatPagePath(page) {
  try {
    const url = new URL(page);
    return `${url.pathname}${url.search}` || "/";
  } catch {
    return String(page || "");
  }
}

function isFullUrl(value) {
  return /^https?:\/\//i.test(String(value || ""));
}

function normalizeCmsValue(value) {
  const normalized = String(value || "custom").toLowerCase();
  return CMS_OPTIONS.some((item) => item.value === normalized) ? normalized : "custom";
}

function firstArray(values) {
  for (const value of values || []) {
    if (Array.isArray(value) && value.length > 0) return value;
  }
  return [];
}

function unique(values) {
  return Array.from(new Set((values || []).filter((value) => value !== undefined && value !== null && String(value).trim() !== "")));
}

function customerOwnerLabel(value, requiresDeveloper = false) {
  const owner = cleanString(value).toLowerCase();
  if (owner === "you_or_your_web_person") return "You or your web person";
  if (owner === "your_web_person" || owner.includes("developer") || owner === "web_person") return "Web developer";
  if (owner === "you" || owner === "owner") return "You";
  if (cleanString(value)) return cleanString(value);
  return requiresDeveloper === true ? "Web developer" : "You";
}

function cleanString(value) {
  return typeof value === "string" && value.trim() ? value.trim() : "";
}

function clampText(value, max) {
  const text = String(value || "").trim();
  return text.length <= max ? text : `${text.slice(0, Math.max(0, max - 1)).trim()}…`;
}

function getFirstNumber(values) {
  for (const value of values || []) {
    const number = Number(value);
    if (Number.isFinite(number) && number >= 0) return number;
  }
  return 0;
}

function humanize(value) {
  return String(value || "").replace(/[_-]+/g, " ").replace(/\s+/g, " ").trim().replace(/^\w/, (char) => char.toUpperCase());
}

function safeHostname(value) {
  try {
    return new URL(String(value || "")).hostname.toLowerCase();
  } catch {
    return "";
  }
}

function rootDomain(hostname) {
  const host = String(hostname || "").replace(/^www\./, "").toLowerCase();
  const parts = host.split(".").filter(Boolean);
  if (parts.length <= 2) return host;
  return parts.slice(-2).join(".");
}

function stableId(input) {
  let hash = 0;
  const value = String(input || "");
  for (let i = 0; i < value.length; i += 1) {
    hash = (hash << 5) - hash + value.charCodeAt(i);
    hash |= 0;
  }
  return `finding_${Math.abs(hash)}`;
}

function formatCount(value) {
  const number = Number(value || 0);
  return Number.isFinite(number) ? number.toLocaleString() : "0";
}

function formatDate(value) {
  try {
    return new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" }).format(new Date(value));
  } catch {
    return "Recent";
  }
}
