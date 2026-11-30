import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import ts from "typescript";
import { buildLimitedResultSnapshot, verifyLimitedResultProof } from "../../base44/functions/getCustomerScanResultV9/limitedResultIntegrity.js";

import { topFixIds as authorityTopFixIds } from "../../base44/functions/persistDurableScanAuthorityV9/firstFixes.js";

const packageUrl = new URL("../../base44/functions/persistLimitedScanResultV9/", import.meta.url);
const modulePaths = [
  "./scanLimits.js", "./workerEnvelope.js", "./workerRuntime.js", "./generatedReleaseContract.js",
  "./generatedBuildId.js", "./completionTimestamp.js", "./limitedResultIntegrity.js",
];
const modules = Object.fromEntries(await Promise.all(modulePaths.map(async (path) => [
  path, await import(new URL(path, packageUrl)),
])));
const source = readFileSync(new URL("entry.ts", packageUrl), "utf8");
const compiled = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;
const load = new Function("exports", "require", "Deno", "fetch", compiled);
// Independently execute the current customer reader, not the writer's proof helper.
const readerUrl = new URL("../../base44/functions/getCustomerScanResultV9/", import.meta.url);
const readerPaths = [
  "./comparisonReader.js", "./comparisonGateway.js", "./limitedResultIntegrity.js",
  "./projection.js", "./generatedReleaseContract.js", "./generatedBuildId.js",
  "./releaseCompatibility.js", "./customerPreviewSeal.js",
];
const readerModules = Object.fromEntries(await Promise.all(readerPaths.map(async path => [
  path, await import(new URL(path, readerUrl)),
])));
const readerCompiled = ts.transpileModule(readFileSync(new URL("entry.ts", readerUrl), "utf8"), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;
const loadReader = new Function("exports", "require", "Deno", readerCompiled);

const key = "limited-completion-test-key";
const startedAt = "2025-11-11T12:00:00.000Z";
const readyAt = "2025-11-11T12:03:47.521Z";
const identity = {
  scan_id: "scan_limited", project_id: "project_limited", owner_user_id: "owner_limited",
  request_id: "request_limited", attempt_count: 1, normalized_domain: "example.test",
};
const contract = { scan_mode: "standard_500", page_cap: 500, pipeline_mode: "staged" };
const robots = { respect_robots_txt: true, owner_attested_robots_override: false };

async function envelope(completedAt, scanFields = {}, reviewFields = {}) {
  const signed = {
    version: "durable_standard150_limited_v1",
    identity,
    scan: {
      ...contract, ...robots, submitted_url: "https://example.test/",
      pages_crawled: 50, pages_found: 500, worker_peak_memory_bytes: 100_000_000,
      scan_coverage: { urls_attempted: 50, usable_html_pages: 50, unique_retained_destinations: 50 },
      ...(completedAt ? { result_ready_at: completedAt } : {}),
      ...scanFields,
    },
    review: {
      coverage_state: "limited_coverage", scan_status: "limited",
      score_is_provisional: true, release_gate_eligible: false,
      coverage_authority_evidence: { coverage_authority_evidence_version: "fixture", assessment: "limited" },
      classification_integrity: {
        version: modules["./generatedReleaseContract.js"].RELEASE_COMPONENT_VERSIONS.acceptance_evidence_version,
        state: "limited_coverage", verdict: "limited_coverage", classifier_version: "fixture",
        evidence_sufficiency: "limited", usable_pages: 50, complete_small_site_inventory: false,
      },
      ...reviewFields,
    },
  };
  return {
    ...signed,
    proof: await modules["./workerEnvelope.js"].createAuthoritySeal(signed, key),
  };
}

function writerFixture(scanOverrides = {}, coordinator = null) {
  let run = {
    id: identity.scan_id, owner_user_id: identity.owner_user_id, project_id: identity.project_id,
    request_id: identity.request_id, attempt_count: 1, status: "reviewing", started_at: startedAt,
    ...contract, ...robots, ...scanOverrides,
  };
  let fixList;
  const fixItems = [];
  let writes = 0;
  const entities = {
    ScanRun: {
      get: async (id) => id === run.id ? structuredClone(run) : null,
      update: async (id, fields) => {
        assert.equal(id, run.id);
        writes++;
        run = { ...run, ...structuredClone(fields) };
      },
    },
    FixList: {
      filter: async () => fixList ? [structuredClone(fixList)] : [],
      get: async (id) => id === fixList?.id ? structuredClone(fixList) : null,
      create: async (fields) => {
        writes++;
        fixList = { ...structuredClone(fields), id: "list_limited" };
        return structuredClone(fixList);
      },
      update: async (id, fields) => {
        assert.equal(id, fixList.id);
        writes++;
        Object.assign(fixList, structuredClone(fields));
      },
    },
    FixItem: {
      filter: async () => structuredClone(fixItems),
      create: async fields => {
        writes++;
        fixItems.push({ ...structuredClone(fields), id: `item_${fixItems.length}` });
      },
    },
  };
  const dependencies = {
    ...modules,
    "npm:@base44/sdk@0.8.40": { createClientFromRequest: () => ({ asServiceRole: { entities } }) },
    "base44:runtime": { secrets: { get: (name) => {
      if (name === "SCAN_EVIDENCE_SIGNING_KEY") return key;
      assert.ok(coordinator);
      return { SCAN_ADMISSION_COORDINATOR_URL: "https://coordinator.example", BETA_SCAN_ADMISSION_ENABLED: "true" }[name];
    } } },
  };
  let handler;
  load({}, (name) => {
    assert.ok(Object.hasOwn(dependencies, name), `Unexpected dependency: ${name}`);
    return dependencies[name];
  }, { serve: (callback) => { handler = callback; } }, coordinator || (() => {
    assert.fail("The writer fixture must not make network requests");
  }));

  return {
    get writes() { return writes; },
    get run() { return structuredClone(run); },
    alterRun(fields) { Object.assign(run, fields); },
    alterList(fields) { Object.assign(fixList, fields); },
    alterItem(fields, fixId = fixItems[0]?.fix_id) { Object.assign(fixItems.find(item => item.fix_id === fixId), fields); },
    async reopen({ caller = identity.owner_user_id, paid = true } = {}) {
      const email = "fixture@example.test";
      const access = {
        id: "access_fixture", owner_user_id: identity.owner_user_id, user_email: email,
        access_status: "active", has_full_access: true, plan_id: "standard150_lifetime",
        grant_source: "manual_grant", app_id: "6a498732ec779dfaaeab0e53", granted_at: startedAt,
      };
      const readerDependencies = {
        ...readerModules,
        "npm:@base44/sdk@0.8.41": { createClientFromRequest: () => ({
          auth: { me: async () => ({ id: caller, email }) },
          asServiceRole: { entities: {
            ...entities,
            BusinessProject: { get: async id => id === identity.project_id
              ? { id, owner_user_id: identity.owner_user_id, website_url: "https://example.test/" } : null },
            Access: { filter: async query => paid && Object.entries(query).every(([k, v]) => access[k] === v)
              ? [structuredClone(access)] : [] },
          } },
        }) },
        "base44:runtime": { secrets: { get: name => name === "SCAN_EVIDENCE_SIGNING_KEY" ? key : "" } },
      };
      let reader;
      loadReader({}, name => {
        assert.ok(Object.hasOwn(readerDependencies, name), `Unexpected reader dependency: ${name}`);
        return readerDependencies[name];
      }, { serve: callback => { reader = callback; }, env: { get: () => "" } });
      const response = await reader(new Request("https://base44.example/functions/getCustomerScanResultV9", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "get", scan_id: identity.scan_id }),
      }));
      return { status: response.status, body: await response.json() };
    },
    async post(body) {
      const response = await handler(new Request("https://base44.example/functions/persistLimitedScanResultV9", {
        method: "POST",
        headers: { "X-FixList-Worker": "scan_job_worker_v1_cloud_tasks" },
        body: JSON.stringify(body),
      }));
      return { status: response.status, body: await response.json() };
    },
  };
}

test("V9 limited writer persists the signed ready time and replays the same proof", async () => {
  const fixture = writerFixture();
  const input = await envelope(readyAt);
  const tampered = await fixture.post({ ...input, scan: { ...input.scan, result_ready_at: startedAt } });
  assert.equal(tampered.status, 409);
  assert.equal(tampered.body.error_code, "worker_envelope_invalid");
  assert.equal(fixture.writes, 0);

  const first = await fixture.post(input);
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.equal(first.body.resultIntegrityVerified, true);
  const run = first.body.scanRun;
  assert.equal(run.status, "limited");
  assert.equal(run.completed_at, readyAt);
  assert.equal(run.staged_writer_request_proof, input.proof);
  assert.equal(run.result_integrity_sealed_at, readyAt);
  const signedSnapshot = buildLimitedResultSnapshot({
    identity, scan: run, review: run, now: readyAt, version: run.result_integrity_version,
  });
  assert.equal(await verifyLimitedResultProof(signedSnapshot, key, run.result_integrity_proof), true);
  assert.equal(await verifyLimitedResultProof({ ...signedSnapshot, sealed_at: startedAt }, key, run.result_integrity_proof), false);

  const writes = fixture.writes;
  const replay = await fixture.post(input);
  assert.equal(replay.status, 200, JSON.stringify(replay.body));
  assert.equal(replay.body.replayed, true);
  assert.equal(replay.body.fixListId, first.body.fixListId);
  assert.equal(replay.body.scanRun.result_integrity_proof, run.result_integrity_proof);
  assert.equal(replay.body.scanRun.completed_at, readyAt);
  assert.equal(fixture.writes, writes);
  const newRequest = await envelope(readyAt, { synthetic_request_marker: true });
  const conflict = await fixture.post(newRequest);
  assert.equal(conflict.status, 409);
  assert.equal(conflict.body.error_code, "limited_result_immutable");
  assert.equal(fixture.writes, writes);
});

test("a valid but different signed limited completion cannot overwrite its settled report", async () => {
  const fixture = writerFixture();
  const original = await envelope(readyAt);
  const first = await fixture.post(original);
  assert.equal(first.status, 200);
  const writes = fixture.writes;
  const different = await envelope(readyAt, { pages_found: 501 });
  const response = await fixture.post(different);
  assert.equal(response.status, 409);
  assert.equal(response.body.error_code, "limited_result_immutable");
  assert.deepEqual(fixture.run, first.body.scanRun);
  assert.equal(fixture.writes, writes);
});

test("terminal limited replay checks the saved list and item content before acknowledging", async () => {
  for (const damage of [
    fixture => fixture.alterList({ owner_user_id: "another_owner" }),
    fixture => fixture.alterList({ health_score: 100 }),
    fixture => fixture.alterItem({ issue_title: "changed" }),
  ]) {
    const document = await envelope(readyAt, {}, {
      recommendations: [{ fix_id: "fixture_fix", issue_title: "Fix a page title" }],
    });
    const fixture = writerFixture();
    assert.equal((await fixture.post(document)).status, 200);
    const writes = fixture.writes;
    assert.equal((await fixture.post(document)).body.replayed, true);
    damage(fixture);
    const response = await fixture.post(document);
    assert.equal(response.status, 409);
    assert.equal(response.body.error_code, "limited_result_invalid");
    assert.equal(fixture.writes, writes);
  }
});

test("a terminal limited replay must still belong to the stored account, project, request and attempt", async () => {
  const input = await envelope(readyAt);
  for (const overrides of [
    { owner_user_id: "other_owner" }, { project_id: "other_project" }, { request_id: "other_request" },
    { attempt_count: 2 }, { status: "cancelled" }, { status: "failed" },
  ]) {
    const fixture = writerFixture();
    assert.equal((await fixture.post(input)).status, 200);
    fixture.alterRun(overrides);
    const writes = fixture.writes;
    const result = await fixture.post(input);
    assert.equal(result.status, 409);
    assert.equal(fixture.writes, writes);
  }
});

test("both the initial limited save and terminal replay wait for confirmed admission release", async () => {
  let coordinatorAvailable = false;
  let releaseCalls = 0;
  const fixture = writerFixture({
    admission_access_id: "fixture_access", admission_release_state: "pending",
    admission_barrier_generation: 3, admission_claim_sequence: 4, idempotency_key: identity.request_id,
  }, async (url) => {
    assert.equal(url, "https://coordinator.example/release");
    releaseCalls++;
    return coordinatorAvailable
      ? Response.json({ success: true, outcome: "released", scan_id: identity.scan_id,
        request_id: identity.request_id, barrier_generation: 3, claim_sequence: 4 })
      : Response.json({}, { status: 503 });
  });
  const input = await envelope(readyAt);
  for (let i = 0; i < 2; i++) {
    const response = await fixture.post(input);
    assert.equal(response.status, 503);
    assert.equal(response.body.error_code, "admission_release_pending");
    assert.equal(fixture.run.status, "limited");
    assert.equal(fixture.run.admission_release_state, "pending");
  }
  coordinatorAvailable = true;
  const replay = await fixture.post(input);
  assert.equal(replay.body.replayed, true);
  assert.equal(replay.body.scanRun.admission_release_state, "released");
  const writes = fixture.writes;
  assert.equal((await fixture.post(input)).body.replayed, true);
  assert.equal(releaseCalls, 3);
  assert.equal(fixture.writes, writes);
});

test("historical V9 limited replay preserves the earlier seal and completion time", async () => {
  const previousCompletion = "2025-11-11T12:02:31.100Z";
  const fixture = writerFixture({ completed_at: previousCompletion });
  const first = await fixture.post(await envelope());
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.equal(first.body.scanRun.result_integrity_sealed_at, startedAt);
  assert.equal(first.body.scanRun.completed_at, previousCompletion);

  fixture.alterRun({ staged_writer_request_proof: null });
  const writes = fixture.writes;
  const replay = await fixture.post(await envelope(readyAt));
  assert.equal(replay.status, 200, JSON.stringify(replay.body));
  assert.equal(replay.body.replayed, true);
  assert.equal(replay.body.scanRun.result_integrity_proof, first.body.scanRun.result_integrity_proof);
  assert.equal(replay.body.scanRun.result_integrity_sealed_at, startedAt);
  assert.equal(replay.body.scanRun.completed_at, previousCompletion);
  assert.equal(fixture.writes, writes);
});

test("V9 limited persistence seals the unconfirmed target cooldown with the saved report", async () => {
  const publication = {
    state: "unconfirmed",
    reason: "publication_unavailable",
    observation: {
      status_code: 429,
      target_origin: "https://example.test:443",
      observed_at: Date.parse(startedAt) / 1000,
      retry_after_seconds: 3600,
    },
  };
  const fixture = writerFixture();
  const input = await envelope(readyAt, { crawl_timing: { target_cooldown_publication: publication } });
  const first = await fixture.post(input);
  assert.equal(first.status, 200, JSON.stringify(first.body));
  const run = first.body.scanRun;
  assert.equal(run.status, "limited");
  assert.deepEqual(run.crawl_timing?.target_cooldown_publication, publication);

  const args = { identity, scan: run, review: run, now: readyAt, version: run.result_integrity_version };
  const snapshot = buildLimitedResultSnapshot(args);
  assert.equal(await verifyLimitedResultProof(snapshot, key, run.result_integrity_proof), true);
  const tamperedRun = { ...run, crawl_timing: { target_cooldown_publication: { ...publication, state: "acknowledged" } } };
  const tamperedSnapshot = buildLimitedResultSnapshot({ ...args, scan: tamperedRun });
  assert.equal(await verifyLimitedResultProof(tamperedSnapshot, key, run.result_integrity_proof), false);

  const replay = await fixture.post(input);
  assert.equal(replay.body.replayed, true);
  assert.equal(replay.body.scanRun.result_integrity_proof, run.result_integrity_proof);
});

test("saved limited shortlists keep a confirmed non-scoring locale shortcut out of immediate repairs", async () => {
  const scope = { scan_mode: "standard_150", page_cap: 150 };
  const origin = "https://example.test/";
  const end = "https://www.example.test/fr/";
  const optional = {
    fix_id: "locale-entry", rule: "redirect_chain", priority: "low", evidence_status: "confirmed",
    issue_title: "Optional shortcut to the language homepage", page_url: origin, affected_pages: [origin],
    action_priority: "review", evidence_class: "opportunity", non_scoring: true, score_impact: 0,
    redirect_fetch_evidence: { requested_url: origin, final_url: end, final_status: 200,
      classification: "redirect_to_usable_page", html_parse_ok: true, noindex: false,
      redirect_chain: [origin, "https://www.example.test/", end] },
  };
  const urgent = { fix_id: "broken-page", rule: "404_error", priority: "high", evidence_status: "confirmed",
    issue_title: "Repair the broken page", action_priority: "fix_first" };
  const realChain = { ...optional, non_scoring: false, score_impact: 4, action_priority: "important" };
  for (const [fixes, expected] of [
    [[optional], []], [[optional, urgent], [urgent.fix_id]], [[realChain], [realChain.fix_id]],
  ]) {
    const fixture = writerFixture({ ...scope, website_url: origin, normalized_domain: identity.normalized_domain });
    const input = await envelope(readyAt, { ...scope, pages_found: 150 }, { recommendations: fixes });
    assert.equal((await fixture.post(input)).status, 200);
    const report = await fixture.reopen();
    assert.equal(report.status, 200);
    assert.equal(report.body.result_integrity_verified, true);
    assert.deepEqual(report.body.top_fix_ids, expected);
    assert.equal(report.body.fixItems.length, fixes.length);
    const redirect = report.body.fixItems.find(fix => fix.fix_id === optional.fix_id);
    assert.equal(redirect.raw_finding.non_scoring, fixes[0].non_scoring);
    assert.deepEqual(authorityTopFixIds(fixes), expected);
    fixture.alterItem({ action_priority: "fix_first", evidence_class: "confirmed_problem", who_can_do_this: "owner" }, redirect.fix_id);
    const extraFields = await fixture.reopen();
    assert.equal(extraFields.body.result_integrity_verified, true);
    assert.deepEqual(extraFields.body.top_fix_ids, expected);
    fixture.alterItem({ raw_finding: { ...redirect.raw_finding, non_scoring: !fixes[0].non_scoring } }, redirect.fix_id);
    const tampered = await fixture.reopen();
    assert.notEqual(tampered.body.result_integrity_verified, true);
  }
});

test("historical V1 through V4 limited proofs do not trust later optional redirect fields", async () => {
  const { createLimitedResultProof, limitedRowsFromSnapshot, ...versions } = modules["./limitedResultIntegrity.js"];
  const { buildCustomerProjection } = readerModules["./projection.js"];
  const fix = { fix_id: "plain-chain", rule: "redirect_chain", priority: "low", evidence_status: "confirmed",
    issue_title: "Optional shortcut to the language homepage", page_url: "https://example.test/" };
  const injected = { non_scoring: true, redirect_fetch_evidence: { classification: "redirect_to_usable_page", final_status: 200 } };
  const data = await envelope(readyAt, {}, { recommendations: [fix] });
  for (const version of [versions.LIMITED_RESULT_INTEGRITY_VERSION_V1, versions.LIMITED_RESULT_INTEGRITY_VERSION_V2,
    versions.LIMITED_RESULT_INTEGRITY_VERSION_V3, versions.LIMITED_RESULT_INTEGRITY_VERSION_V4]) {
    const args = { identity, scan: data.scan, review: data.review, now: readyAt, version };
    const original = buildLimitedResultSnapshot(args);
    const proof = await createLimitedResultProof(original, key);
    const replay = buildLimitedResultSnapshot({ ...args, review: { ...data.review,
      recommendations: [{ ...fix, action_priority: "review", raw_finding: injected }] } });
    assert.deepEqual(replay, original);
    assert.equal(await verifyLimitedResultProof(replay, key, proof), true);
    const rows = limitedRowsFromSnapshot(replay, { fixListId: "historical-list", proof });
    const projected = buildCustomerProjection({ run: rows.scanRun, fixList: rows.fixList,
      fixItems: rows.fixItems.map(item => ({ ...item, raw_finding: injected, action_priority: "review" })),
      fullAccess: true, resultIntegrityVerified: true, authorityVerified: false });
    assert.equal(projected.fixItems[0].raw_finding.non_scoring, undefined);
    assert.deepEqual(projected.top_fix_ids, [fix.fix_id]);
  }
});

test("Standard 150 limited replay reopens through the independent customer handler without exposing private proof", async () => {
  const scope = { scan_mode: "standard_150", page_cap: 150 };
  const fixture = writerFixture({
    ...scope, website_url: "https://example.test/", normalized_domain: identity.normalized_domain,
  });
  const input = await envelope(readyAt, { ...scope, pages_found: 150 }, {
    recommendations: [{ fix_id: "fixture_fix", issue_title: "Fix a page title" }],
  });
  // Discard the first acknowledgement: durable rows, not a cached writer reply,
  // are the source of truth for the replay and the separate authenticated reader.
  assert.equal((await fixture.post(input)).status, 200);
  const writes = fixture.writes;
  const replay = await fixture.post(input);
  assert.equal(replay.status, 200, JSON.stringify(replay.body));
  assert.equal(replay.body.replayed, true);
  assert.equal(fixture.writes, writes);

  const reopened = await fixture.reopen();
  assert.equal(reopened.status, 200, JSON.stringify(reopened.body));
  assert.equal(reopened.body.result_integrity_verified, true);
  assert.equal(reopened.body.authority_verified, false);
  assert.equal(reopened.body.fix_list_id, replay.body.fixListId);
  assert.equal(reopened.body.run.page_cap, 150);
  assert.equal(reopened.body.fixItems.length, 1);
  assert.equal(reopened.body.fixItems[0].issue_title, "Fix a page title");

  const unpaid = await fixture.reopen({ paid: false });
  assert.equal(unpaid.status, 200);
  assert.equal(unpaid.body.result_integrity_verified, false);
  assert.deepEqual(unpaid.body.fixItems, []);
  const foreign = await fixture.reopen({ caller: "another_owner" });
  assert.equal(foreign.status, 404);
  for (const result of [reopened, unpaid, foreign]) {
    const serialized = JSON.stringify(result.body);
    assert.equal(serialized.includes("staged_writer_request_proof"), false);
    assert.equal(serialized.includes(input.proof), false);
  }

  fixture.alterItem({ issue_title: "changed after signing" });
  const tampered = await fixture.reopen();
  assert.equal(tampered.status, 409);
  assert.equal(tampered.body.error_code, "limited_result_invalid");
  assert.equal(fixture.writes, writes);
});

test("Standard 150 physical limited writer binds fresh runtime receipts to the same released and readable report", async () => {
  const scope = { scan_mode: "standard_150", page_cap: 150 };
  let releaseCalls = 0;
  const fixture = writerFixture({
    ...scope, website_url: "https://example.test/", normalized_domain: identity.normalized_domain,
    admission_access_id: "fixture_access", admission_release_state: "pending",
    admission_barrier_generation: 3, admission_claim_sequence: 4, idempotency_key: identity.request_id,
  }, async url => {
    assert.equal(url, "https://coordinator.example/release");
    releaseCalls++;
    return Response.json({ success: true, outcome: "released", scan_id: identity.scan_id,
      request_id: identity.request_id, barrier_generation: 3, claim_sequence: 4 });
  });
  const input = await envelope(readyAt, { ...scope, pages_found: 150 }, {
    recommendations: [{ fix_id: "fixture_fix", issue_title: "Fix a page title" }],
  });
  const { createAuthoritySeal, verifyAuthoritySeal } = modules["./workerEnvelope.js"];
  const build = modules["./generatedBuildId.js"].FUNCTION_BUILD_ID;
  const activation = "persistLimitedScanResultV9-staged-runtime-20261111-v4";
  const release = modules["./generatedReleaseContract.js"].RELEASE_FINGERPRINT;
  async function packet(nonce, overrides = {}) {
    const runtime_request = {
      protocol: "fixlist_worker_runtime_v1", function_name: "persistLimitedScanResultV9",
      action: "invoke", nonce: nonce.repeat(32), issued_at: Math.floor(Date.now() / 1000),
      expected_build_id: build, expected_runtime_activation_id: activation, payload: input,
      ...overrides,
    };
    return { runtime_request, runtime_proof: await createAuthoritySeal(runtime_request, key) };
  }
  async function checkReceipt(response, request, status) {
    assert.equal(response.status, status, JSON.stringify(response.body));
    const { receipt, proof } = response.body._worker_runtime;
    assert.equal(await verifyAuthoritySeal(receipt, key, proof), true);
    assert.deepEqual(receipt, {
      protocol: "fixlist_worker_runtime_v1", function_name: "persistLimitedScanResultV9",
      action: "invoke", nonce: request.runtime_request.nonce, build_id: build,
      runtime_activation_id: activation, release_fingerprint: release, http_status: status,
    });
  }

  // The wrong physical identity must fail before reaching the writer or coordinator.
  const wrongBuild = await packet("0", { expected_build_id: "f".repeat(64) });
  const rejected = await fixture.post(wrongBuild);
  await checkReceipt(rejected, wrongBuild, 503);
  assert.equal(rejected.body.error_code, "worker_runtime_identity_mismatch");
  assert.equal(fixture.writes, 0);
  assert.equal(releaseCalls, 0);

  // Simulate the transport discarding the original receipt after the real writer commits.
  const first = await packet("1");
  const discarded = await fixture.post(first);
  await checkReceipt(discarded, first, 200);
  assert.equal(fixture.run.admission_release_state, "released");
  assert.equal(fixture.run.staged_writer_request_proof, input.proof);
  const writes = fixture.writes;
  const second = await packet("2");
  assert.deepEqual(first.runtime_request.payload, second.runtime_request.payload);
  const recovered = await fixture.post(second);
  await checkReceipt(recovered, second, 200);
  assert.notEqual(discarded.body._worker_runtime.receipt.nonce, recovered.body._worker_runtime.receipt.nonce);
  assert.equal(recovered.body.replayed, true);
  assert.equal(recovered.body.fixListId, discarded.body.fixListId);
  assert.equal(recovered.body.scanRun.result_integrity_proof, discarded.body.scanRun.result_integrity_proof);
  assert.equal(fixture.writes, writes);
  assert.equal(releaseCalls, 1);

  const customer = await fixture.reopen();
  assert.equal(customer.status, 200, JSON.stringify(customer.body));
  assert.equal(customer.body.result_integrity_verified, true);
  assert.equal(customer.body.authority_verified, false);
  assert.equal(customer.body.fix_list_id, recovered.body.fixListId);
  assert.equal(customer.body.run.page_cap, 150);
  assert.equal(customer.body.fixItems[0].issue_title, "Fix a page title");
  assert.equal(JSON.stringify(customer.body).includes(input.proof), false);
  assert.equal(JSON.stringify(customer.body).includes("staged_writer_request_proof"), false);
  assert.equal(fixture.writes, writes);
});
