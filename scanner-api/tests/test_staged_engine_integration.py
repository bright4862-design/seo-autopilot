"""Exercise the real extracted engine through durable three- and ten-batch chains."""
import json
import subprocess
import sys
import time
from collections import Counter
from datetime import datetime, timezone
from pathlib import Path
from urllib.parse import urlsplit
from xml.etree import ElementTree

import pytest

from app import scanner
from app import scan_job
from app.main import apply_post_crawl_transforms
from app.scan_limits import scan_page_limit
from app.staged_scan import STAGE_LEASE_SECONDS, StageDependencies, StageRetry, StagedScanRuntime
from app.workspace import MemoryWorkspace, WorkspaceUnavailable
from scripts.export_staged_500_fixture import export_fixture
from tests import fixtures as fx


EXPORTER = Path(__file__).resolve().parents[1] / "scripts" / "export_staged_500_fixture.py"



def assert_python_envelope_crosses_v9_runtime(envelope, function_name):
    """Use a real fixture-generated packet, not JS-signed synthetic evidence."""
    root = Path(__file__).resolve().parents[2]
    package = root / "base44" / "functions" / function_name
    build_id = (package / "generatedBuildId.js").read_text().split('FUNCTION_BUILD_ID = "')[1].split('"')[0]
    activation = (package / "entry.ts").read_text().split('BASE44_RUNTIME_ACTIVATION_ID = "')[1].split('"')[0]
    key = "integration-test-key"
    identity = {
        "function_name": function_name, "build_id": build_id,
        "runtime_activation_id": activation,
        "release_fingerprint": json.loads((root / "data/beta-crawler-revision.json").read_text())["fingerprint"],
    }

    def packet(action, payload, nonce):
        request = {
            "protocol": "fixlist_worker_runtime_v1", "function_name": function_name,
            "action": action, "nonce": nonce, "issued_at": int(time.time()),
            "expected_build_id": build_id, "expected_runtime_activation_id": activation,
            "payload": payload,
        }
        return {"runtime_request": request, "runtime_proof": scan_job.create_authority_seal(request, key)}

    baseline = packet("identity", None, "1" * 32)
    valid = packet("invoke", envelope, "2" * 32)
    tampered = packet("invoke", envelope, "3" * 32)
    tampered["runtime_proof"] = "0" * 64
    script = """
      import assert from 'node:assert/strict';
      import {readFileSync} from 'node:fs';
      const {identity, packets, key} = JSON.parse(readFileSync(0, 'utf8'));
      const packagePath = './base44/functions/' + identity.function_name;
      const {handleWorkerRuntime} = await import(packagePath + '/workerRuntime.js');
      const {createAuthoritySeal, verifyAuthoritySeal} = await import(packagePath +
        (identity.function_name === 'persistLimitedScanResultV9' ? '/workerEnvelope.js' : '/authoritySeal.js'));
      let callbacks = 0;
      const results = [];
      for (const packet of packets) {
        const response = await handleWorkerRuntime(packet, identity, key,
          {verify: verifyAuthoritySeal, sign: createAuthoritySeal}, async body => {
            callbacks++;
            const {proof, ...document} = body;
            assert.equal(await verifyAuthoritySeal(document, key, proof), true, 'Python inner HMAC mismatch');
            return Response.json({success: true});
          });
        results.push({status: response.status, body: await response.json(), callbacks});
      }
      console.log(JSON.stringify(results));
    """
    checked = subprocess.run(
        ["node", "--input-type=module", "-e", script],
        input=json.dumps({"identity": identity, "packets": [baseline, tampered, valid], "key": key}),
        text=True, capture_output=True, cwd=root, timeout=30,
    )
    assert checked.returncode == 0, checked.stderr
    results = json.loads(checked.stdout)
    assert [(row["status"], row["callbacks"]) for row in results] == [(200, 0), (403, 0), (200, 1)], [
        (row["status"], row["callbacks"], row["body"].get("error_code")) for row in results
    ]
    for index, original in ((0, baseline), (2, valid)):
        receipt = results[index]["body"]["_worker_runtime"]
        assert receipt["proof"] == scan_job.create_authority_seal(receipt["receipt"], key)
        assert receipt["receipt"] == {
            **identity, "protocol": "fixlist_worker_runtime_v1",
            "action": original["runtime_request"]["action"], "nonce": original["runtime_request"]["nonce"],
            "http_status": 200,
        }


def assert_complete_writer_recovers_preview_commit(envelope, scan):
    """Physical writer and independent reader with a genuine Python-signed packet."""
    root = Path(__file__).resolve().parents[2]
    name = "persistDurableScanAuthorityV9"
    package = root / "base44" / "functions" / name
    build = (package / "generatedBuildId.js").read_text().split('FUNCTION_BUILD_ID = "')[1].split('"')[0]
    activation = (package / "entry.ts").read_text().split('BASE44_RUNTIME_ACTIVATION_ID = "')[1].split('"')[0]
    key = "integration-test-key"
    packets = []
    for nonce in ("4" * 32, "5" * 32, "6" * 32):
        request = {
            "protocol": "fixlist_worker_runtime_v1", "function_name": name,
            "action": "invoke", "nonce": nonce, "issued_at": int(time.time()),
            "expected_build_id": build, "expected_runtime_activation_id": activation,
            "payload": envelope,
        }
        packets.append({"runtime_request": request, "runtime_proof": scan_job.create_authority_seal(request, key)})
    script = r"""
      import assert from 'node:assert/strict';
      import {readFileSync} from 'node:fs';
      import {pathToFileURL} from 'node:url';
      import {resolve} from 'node:path';
      import ts from 'typescript';
      const {scan, packets, key} = JSON.parse(readFileSync(0,'utf8'));
      const input = packets[0].runtime_request.payload, identity = input.identity;
      const clone = structuredClone;
      let run = {...scan,status:'reviewing',normalized_domain:identity.normalized_domain,
        admission_access_id:'fixture_access',admission_release_state:'pending'};
      const project = {id:identity.project_id,owner_user_id:identity.owner_user_id,website_url:scan.website_url};
      let writes=0, previewWrites=0, releaseCalls=0;
      const matches = (row,query) => Object.entries(query).every(([k,v])=>row[k]===v);
      function table(prefix) {
        const rows=new Map(); let count=0;
        return {
          get:async id=>clone(rows.get(id)??null),
          filter:async query=>clone([...rows.values()].filter(row=>matches(row,query))),
          create:async fields=>{writes++;const row={...clone(fields),id:prefix+(++count)};rows.set(row.id,row);return clone(row);},
          update:async(id,fields)=>{assert.ok(rows.has(id));writes++;Object.assign(rows.get(id),clone(fields));return clone(rows.get(id));},
          delete:async id=>{assert.ok(rows.delete(id));writes++;},
        };
      }
      const entities={
        ScanRun:{get:async id=>id===run.id?clone(run):null,
          update:async(id,fields)=>{
            assert.equal(id,run.id);writes++;Object.assign(run,clone(fields));
            if(Object.hasOwn(fields,'customer_preview_proof') && ++previewWrites===1)
              throw new Error('synthetic lost preview update response');
            return clone(run);
          }},
        BusinessProject:{get:async id=>id===project.id?clone(project):null},
        FixList:table('list_'),FixItem:table('item_'),
      };
      const email='fixture@example.test';
      const access={id:'fixture_access',owner_user_id:identity.owner_user_id,user_email:email,
        access_status:'active',has_full_access:true,plan_id:'standard150_lifetime',
        grant_source:'manual_grant',app_id:'6a498732ec779dfaaeab0e53',granted_at:scan.started_at};
      const secret=name=>({SCAN_EVIDENCE_SIGNING_KEY:key,
        SCAN_ADMISSION_COORDINATOR_URL:'https://coordinator.example',BETA_SCAN_ADMISSION_ENABLED:'true'})[name]??'';
      // No real outbound request: only the exact synthetic release endpoint is permitted.
      globalThis.fetch=async(url,opts)=>{
        assert.equal(url,'https://coordinator.example/release');
        const payload=JSON.parse(opts.body);
        assert.equal(payload.scan_id,identity.scan_id);
        assert.equal(payload.owner_user_id,identity.owner_user_id);
        assert.equal(payload.terminal_status,'complete');
        releaseCalls++;
        return Response.json({success:true,outcome:'released',scan_id:identity.scan_id,
          request_id:identity.request_id,barrier_generation:scan.admission_barrier_generation,
          claim_sequence:scan.admission_claim_sequence});
      };
      async function load(name,sdk){
        const dir=pathToFileURL(resolve('base44/functions',name)+'/');
        const source=readFileSync(new URL('entry.ts',dir),'utf8');
        const paths=[...new Set([...source.matchAll(/from\s+["'](\.\/[^"']+)["']/g)].map(m=>m[1]))];
        const modules=Object.fromEntries(await Promise.all(paths.map(async path=>[path,await import(new URL(path,dir))])));
        const compiled=ts.transpileModule(source,{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText;
        let handler;
        new Function('exports','require','Deno',compiled)({},name=>{
          if(name.startsWith('npm:@base44/sdk@'))return {createClientFromRequest:sdk};
          if(name==='base44:runtime')return {secrets:{get:secret}};
          assert.ok(Object.hasOwn(modules,name),name);return modules[name];
        },{serve:callback=>{handler=callback;},env:{get:()=>''}});
        assert.equal(typeof handler,'function');return handler;
      }
      const writer=await load('persistDurableScanAuthorityV9',()=>({asServiceRole:{entities}}));
      async function call(handler,name,body){
        const response=await handler(new Request('https://base44.example/functions/'+name,{
          method:'POST',headers:{'content-type':'application/json','X-FixList-Worker':'scan_job_worker_v1_cloud_tasks'},
          body:JSON.stringify(body)}));
        return {status:response.status,body:await response.json()};
      }
      const write=packet=>call(writer,'persistDurableScanAuthorityV9',packet);
      const first=await write(packets[0]);
      assert.equal(first.status,500,JSON.stringify(first.body));
      assert.equal(first.body.error_code,'durable_authority_failed');
      assert.equal(run.status,'complete');
      assert.equal(run.staged_writer_request_proof,input.proof);
      assert.match(run.customer_preview_proof,/^[0-9a-f]{64}$/);
      assert.equal(run.admission_release_state,'pending');
      assert.equal(releaseCalls,0);assert.equal(previewWrites,1);
      const original=clone(run), lists=await entities.FixList.filter({}), items=await entities.FixItem.filter({});
      assert.equal(lists.length,1);assert.equal(items.length,lists[0].total_fixes);
      const recovered=await write(packets[1]);
      assert.equal(recovered.status,200,JSON.stringify(recovered.body));
      assert.equal(recovered.body.replayed,true);
      assert.equal(recovered.body.fixListId,original.fix_list_id);
      assert.equal(run.admission_release_state,'released');
      for(const field of ['authority_proof','customer_preview_proof','customer_preview_payload'])
        assert.equal(run[field],original[field]);
      assert.equal(previewWrites,1);assert.equal(releaseCalls,1);
      assert.deepEqual(await entities.FixList.filter({}),lists);
      assert.deepEqual(await entities.FixItem.filter({}),items);
      const after=writes, repeated=await write(packets[2]);
      assert.equal(repeated.status,200,JSON.stringify(repeated.body));
      assert.equal(repeated.body.replayed,true);assert.equal(releaseCalls,1);assert.equal(writes,after);
      async function reopen(paid,caller=identity.owner_user_id){
        const reader=await load('getCustomerScanResultV9',()=>({
          auth:{me:async()=>({id:caller,email})},
          asServiceRole:{entities:{...entities,Access:{filter:async query=>paid&&matches(access,query)?[clone(access)]:[]}}},
        }));
        return call(reader,'getCustomerScanResultV9',{action:'get',scan_id:identity.scan_id});
      }
      const full=await reopen(true), preview=await reopen(false);
      for(const customer of [full,preview]){
        assert.equal(customer.status,200,JSON.stringify(customer.body));
        assert.equal(customer.body.authority_verified,true);
        assert.equal(customer.body.fix_list_id,original.fix_list_id);
        assert.equal(JSON.stringify(customer.body).includes(input.proof),false);
        assert.equal(JSON.stringify(customer.body).includes('staged_writer_request_proof'),false);
      }
      assert.equal(full.body.access,'full');assert.equal(full.body.run.page_cap,150);
      assert.equal(full.body.fixItems.length,items.length);
      assert.equal(preview.body.access,'preview');assert.ok(preview.body.fixItems.length<=2);
      assert.equal((await reopen(true,'foreign_owner')).status,404);
      // A real full-authority HMAC is not a valid preview HMAC, despite
      // having the same key and shape. Neither read path may mutate storage.
      assert.notEqual(original.authority_proof,original.customer_preview_proof);
      run.customer_preview_proof=original.authority_proof;
      const wrongDomain=await reopen(false);
      assert.equal(wrongDomain.status,409,JSON.stringify(wrongDomain.body));
      assert.equal(wrongDomain.body.error_code,'result_preview_invalid');
      const paidWhilePreviewInvalid=await reopen(true);
      assert.equal(paidWhilePreviewInvalid.status,200);
      assert.deepEqual(paidWhilePreviewInvalid.body,full.body);
      run.customer_preview_proof=original.customer_preview_proof;
      const restoredPreview=await reopen(false);
      assert.equal(restoredPreview.status,200);
      assert.deepEqual(restoredPreview.body,preview.body);
      assert.equal(writes,after);
      console.log(JSON.stringify([first,recovered,repeated].map(row=>({status:row.status,receipt:row.body._worker_runtime}))));
    """
    checked = subprocess.run(
        ["node", "--input-type=module", "-e", script],
        input=json.dumps({"scan": scan, "packets": packets, "key": key}),
        text=True, capture_output=True, cwd=root, timeout=60,
    )
    assert checked.returncode == 0, checked.stderr
    results = json.loads(checked.stdout)
    assert [row["status"] for row in results] == [500, 200, 200]
    for packet, result in zip(packets, results, strict=True):
        receipt = result["receipt"]
        assert receipt["proof"] == scan_job.create_authority_seal(receipt["receipt"], key)
        assert receipt["receipt"] == {
            "protocol": "fixlist_worker_runtime_v1", "function_name": name,
            "action": "invoke", "nonce": packet["runtime_request"]["nonce"],
            "build_id": build, "runtime_activation_id": activation,
            "release_fingerprint": json.loads((root / "data/beta-crawler-revision.json").read_text())["fingerprint"],
            "http_status": result["status"],
        }


@pytest.mark.asyncio
async def test_rate_limited_stage_finalizes_saved_evidence_without_more_requests(mock_network, monkeypatch):
    origin = "https://staged-throttle.example"
    page_urls = [f"{origin}/products/{index}" for index in range(60)]
    routes = {
        f"{origin}/robots.txt": {"body": "User-agent: *\nAllow: /", "content_type": "text/plain"},
        f"{origin}/sitemap.xml": fx._xml(fx._sitemap(page_urls)),
        f"{origin}/": fx._html(fx._page("Home")),
        f"{origin}/late-canonical": fx._html(fx._page("Canonical target")),
    }
    for index, url in enumerate(page_urls):
        canonical = f"{origin}/late-canonical" if index % 2 else f"{origin}/"
        routes[url] = fx._html(fx._page("Shop page", h1="", canonical=canonical, links=[f"{origin}/late-link"]))
    requests = mock_network(routes)
    key = "integration-test-key"
    monkeypatch.setenv("SCAN_EVIDENCE_SIGNING_KEY", key)
    scan = {"id": "scan_throttled", "owner_user_id": "owner_150", "project_id": "project_150",
            "request_id": "request_throttled", "attempt_count": 1, "scan_mode": "standard_150",
            "page_cap": 150, "pipeline_mode": "staged", "website_url": origin + "/",
            "respect_robots_txt": True, "owner_attested_robots_override": False, "status": "queued"}
    job = {**scan, "scan_id": scan["id"]}
    limited_writes = []

    async def read(client, scan_id):
        assert scan_id == scan["id"]
        return dict(scan)

    async def start(client, current):
        scan.update(status="crawling", started_at=datetime.now(timezone.utc).isoformat())

    async def progress(client, current, crawled, planned, batch=None):
        scan.update(pages_crawled=crawled, pages_planned=planned, last_committed_batch=batch)

    async def invoke(client, name, envelope):
        assert name == "persistLimitedScanResultV9"
        assert envelope["proof"] == scan_job.create_authority_seal(
            {key: value for key, value in envelope.items() if key != "proof"}, key)
        assert "staged_rate_limit" in envelope["review"]["coverage_reasons"]
        limited_writes.append(envelope)
        scan["status"] = "limited"
        return {"status_code": 200, "body": {"success": True, "fixListId": "limited-list",
            "resultIntegrityVerified": True}}

    async def fail(*args, **kwargs):
        pytest.fail(f"The staged scan failed instead of saving a limited result: {args[2]}")

    class Dispatcher:
        async def enqueue(self, current_job, stage, batch, *, limited=False, not_before=None):
            return None

    monkeypatch.setattr(scan_job, "read_scan_run", read)
    monkeypatch.setattr(scan_job, "invoke_function", invoke)
    store = MemoryWorkspace()
    runtime = StagedScanRuntime(store, Dispatcher(), StageDependencies(
        read, start, progress, scan_job.complete_authority, apply_post_crawl_transforms, fail,
        scanner.ScanState, scanner.plan_scan, scanner.crawl_batch, scanner.finalize_scan,
    ))
    with scan_page_limit(150), scan_job.worker_function_generation("V9"):
        assert (await runtime.process(None, "plan", job))["stage"] == "batch"
        assert (await runtime.process(None, "batch", job, batch=0))["pages_crawled"] == 50
        for url in page_urls:
            routes[url] = {"status": 429, "body": "Please slow down", "headers": {"Retry-After": "3600"}}
        tail = await runtime.process(None, "batch", job, batch=1)
        assert tail["stage"] == "finalize" and tail["batch"] == 2
        requests_before_finalize = len(requests)
        assert (await runtime.process(None, "finalize", job, batch=2, limited=True))["success"] is True
    assert [request.url.path for request in requests[requests_before_finalize:]] == []
    result = (await store.read(runtime._prefix(job) + "result.json.gz")).value
    assert result["pipeline_limit_reason"] == "rate_limit"
    assert result["coverage_probe_evidence"]["stage2_orchestration_state"] == "not_verified"
    assert result["coverage_probe_evidence"]["stage2_orchestration_reason"] == "crawl_rate_limited"
    assert any(row["purpose"] == "internal_link" and row["state"] == "not_verified"
               and row["reason"] == "crawl_rate_limited" for row in result["coverage_probe_evidence"]["observations"])
    assert result["canonical_target_evidence"]["targets_fetched"] == 0
    canonicals = {page["canonical_target_url"]: page for page in result["pages"] if page.get("canonical_target_url")}
    assert canonicals[f"{origin}/"]["canonical_target_evidence_source"] == "crawl"
    assert canonicals[f"{origin}/late-canonical"]["canonical_target_checked"] is False
    assert canonicals[f"{origin}/late-canonical"]["canonical_target_evidence_source"] == "rate_limit"
    assert result["findings"]
    assert scan["status"] == "limited" and len(limited_writes) == 1
    assert_python_envelope_crosses_v9_runtime(limited_writes[0], "persistLimitedScanResultV9")


def test_exporter_writes_deterministic_static_site_and_refuses_replacement(tmp_path):
    origin = "https://staged-engine.example"
    first, second = tmp_path / "first", tmp_path / "second"

    def export(destination, supplied_origin=origin):
        return subprocess.run([sys.executable, EXPORTER, "--origin", supplied_origin, "--output", destination],
                              cwd=tmp_path, capture_output=True, text=True, timeout=10)

    for destination, supplied_origin in ((first, origin), (second, f"{origin}/")):
        result = export(destination, supplied_origin)
        assert result.returncode == 0, result.stderr
    tree = ElementTree.parse(first / "sitemap.xml")
    urls = [loc.text for loc in tree.findall(".//{http://www.sitemaps.org/schemas/sitemap/0.9}loc")]
    assert len(urls) == len(set(urls)) == 640
    assert (first / "robots.txt").read_text() == f"User-agent: *\nAllow: /\nSitemap: {origin}/sitemap.xml\n"
    assert Counter(urlsplit(url).path.split("/")[1] for url in urls) == {
        "solutions": 160, "products": 160, "stores": 160, "insights": 160,
    }
    for url in urls:
        parsed = urlsplit(url)
        assert (parsed.scheme, parsed.netloc) == ("https", "staged-engine.example")
        page_path = parsed.path.removeprefix("/")
        page = (first / page_path).read_text()
        assert f'<link rel="canonical" href="{url}">' in page
        assert page == (second / page_path).read_text()
    files = {item.relative_to(first): item.read_bytes() for item in first.rglob("*") if item.is_file()}
    assert len(files) == 643
    assert files == {item.relative_to(second): item.read_bytes() for item in second.rglob("*") if item.is_file()}
    assert export(first).returncode == 2
    assert files == {item.relative_to(first): item.read_bytes() for item in first.rglob("*") if item.is_file()}
    invalid = tmp_path / "invalid"
    assert export(invalid, origin + "/not-an-origin").returncode == 2
    assert not invalid.exists()
    alias = tmp_path / "alias"
    alias.symlink_to(tmp_path, target_is_directory=True)
    assert export(alias / "invalid").returncode == 2
    assert export(Path("invalid")).returncode == 2
    assert not invalid.exists()


@pytest.mark.asyncio
@pytest.mark.parametrize("page_cap", [150, 500])
async def test_staged_scan_commits_batches_under_signed_contact_grants(mock_network, monkeypatch, tmp_path, page_cap):
    origin = "https://staged-engine.example"
    exported_site = tmp_path / "site"
    export_fixture(origin, exported_site)
    content_types = {".html": "text/html", ".txt": "text/plain", ".xml": "application/xml"}
    routes = {}
    for file in exported_site.rglob("*"):
        if file.is_file():
            relative = file.relative_to(exported_site).as_posix()
            url_path = "" if relative == "index.html" else relative
            routes[f"{origin}/{url_path}"] = {"body": file.read_text(), "content_type": content_types[file.suffix]}
    mock_network(routes)
    monkeypatch.setenv("SCAN_EVIDENCE_SIGNING_KEY", "integration-test-key")
    scan = {"id": "scan_test", "owner_user_id": "owner_test", "project_id": "project_test",
            "request_id": "request_test", "idempotency_key": "request_test", "attempt_count": 1,
            "scan_mode": f"standard_{page_cap}", "page_cap": page_cap, "pipeline_mode": "staged",
            "website_url": origin + "/", "respect_robots_txt": True,
            "admission_target_origin": origin + ":443", "admission_barrier_generation": 4,
            "admission_claim_sequence": 42,
            "owner_attested_robots_override": False, "status": "queued"}
    job = {**scan, "scan_id": scan["id"]}
    pending, completions, progress_values = [], [], []
    acquired, open_grants = [], set()

    async def read(client, scan_id):
        assert scan_id == scan["id"]
        return dict(scan)

    async def start(client, current):
        scan["status"] = "crawling"
        scan["started_at"] = datetime.now(timezone.utc).isoformat(timespec="milliseconds")
        return dict(scan)

    async def progress(client, current, crawled, planned, batch=None):
        assert 0 <= crawled <= planned <= page_cap
        progress_values.append(crawled)
        return await scan_job.mark_scan_progress(client, current, crawled, planned, batch)

    async def invoke(client, name, envelope, **kwargs):
        assert name == "durableScanWorkerControlV9"
        assert envelope["proof"] == scan_job.create_authority_seal(
            {key: value for key, value in envelope.items() if key != "proof"}, "integration-test-key")
        if contact := envelope.get("target_contact"):
            assert contact["scan_id"] == scan["id"]
            assert contact["scan_target_origin"] == contact["target_origin"] == origin + ":443"
            assert contact["barrier_generation"] == 4 and contact["claim_sequence"] == 42
            assert contact["attempt_count"] == 1
            delivery = contact["delivery_id"]
            if envelope["action"] == "acquire_target_contact":
                assert not open_grants
                assert delivery not in acquired
                acquired.append(delivery)
                open_grants.add(delivery)
                return {"status_code": 200, "body": {
                    "success": True, "outcome": "acquired",
                    "seconds_remaining": contact["delivery_cutoff"] - int(time.time()),
                }}
            assert envelope["action"] == "settle_target_contact"
            assert contact["receipt"]["observation"] is None
            open_grants.remove(delivery)
            return {"status_code": 200, "body": {"success": True, "outcome": "settled"}}
        return {"status_code": 200, "body": {"success": True, "scanRun": dict(scan)}}

    monkeypatch.setattr(scan_job, "invoke_function", invoke)

    async def complete(client, current, result, key):
        assert not open_grants
        assert result["pages_crawled"] == len(result["pages"]) == page_cap
        assert len({page["url"] for page in result["pages"]}) == page_cap
        assert result["page_cap"] == page_cap
        assert result["pipeline_limited"] is False
        assert "optional_checks_notice_reason" not in result["crawl_timing"]
        completions.append(result)
        scan["status"] = "complete"
        return {"ok": True, "fix_list_id": "list_test"}

    async def fail(*args, **kwargs):
        pytest.fail("The staged scan failed")

    class Dispatcher:
        async def enqueue(self, current_job, stage, batch, *, limited=False):
            pending.append((stage, current_job, batch, limited))

    store = MemoryWorkspace()
    runtime = StagedScanRuntime(store, Dispatcher(), StageDependencies(
        read, start, progress, complete, apply_post_crawl_transforms, fail,
        scanner.ScanState, scanner.plan_scan, scanner.crawl_batch, scanner.finalize_scan,
        request_target_contact=scan_job.request_target_contact,
    ))
    expected_batches = page_cap // 50
    with scan_page_limit(page_cap):
        await runtime.process(None, "plan", job)
        delivered = []
        while pending:
            stage, task_job, batch, limited = pending.pop(0)
            delivered.append(stage)
            await runtime.process(None, stage, task_job, batch=batch, limited=limited)
        assert delivered.count("batch") == expected_batches
        assert delivered.count("finalize") == 1
        assert progress_values[-1] == page_cap
        assert expected_batches + 1 <= len(acquired) <= expected_batches + 2
        finished_contacts = list(acquired)
        duplicate = await runtime.process(None, "finalize", job, batch=expected_batches)
    assert duplicate["skipped"] == "already_terminal"
    assert acquired == finished_contacts
    assert len(completions) == 1
    # Exercise the real review and the actual V9 persistence/reader seal seam,
    # rather than stopping at a successful crawl or a stubbed completion call.
    result = completions[0]
    (tmp_path / f"scan-{page_cap}.json").write_text(json.dumps(result))
    review = scan_job.run_local_review_isolated(result)
    original_envelope = scan_job.build_completion_envelope(scan, result, review, "integration-test-key")
    with scan_job.worker_function_generation("V9"):
        envelope = scan_job.build_completion_envelope(scan, result, review, "integration-test-key")
    assert len(json.dumps(envelope)) < len(json.dumps(original_envelope))
    assert envelope["scan"]["result_ready_at"] == result["result_ready_at"]
    if page_cap == 150:
        assert_python_envelope_crosses_v9_runtime(envelope, "persistDurableScanAuthorityV9")
        # The raw review/envelope above intentionally bypasses complete_authority.
        # Capture the real finalizer's signed packet, including measured acceptance
        # evidence; do not manufacture telemetry or weaken the writer's gate.
        captured = []

        async def read_reviewing(client, scan_id):
            assert scan_id == scan["id"]
            return {**scan, "status": "reviewing"}

        async def capture_writer(client, function_name, packet, fresh):
            assert function_name == "persistDurableScanAuthorityV8"
            captured.append(packet)
            return {"status_code": 500, "body": {"success": False}}

        with monkeypatch.context() as capture:
            capture.setattr(scan_job, "read_scan_run", read_reviewing)
            capture.setattr(scan_job, "invoke_completion_writer", capture_writer)
            with scan_job.worker_function_generation("V9"):
                outcome = await scan_job.complete_authority(
                    None, {**scan, "status": "reviewing"}, result,
                    "integration-test-key", review=review,
                )
        assert outcome["failure_code"] == "persistence_unavailable", outcome
        assert len(captured) == 1
        measured = captured[0]
        assert measured["scan"]["worker_peak_memory_bytes"] > 0
        assert measured["review"]["classification_integrity"]["state"]
        assert_complete_writer_recovers_preview_commit(measured, scan)
    (tmp_path / f"completion-{page_cap}.json").write_text(json.dumps(envelope))
    script = """
      import assert from 'node:assert/strict';
      import {readFileSync} from 'node:fs';
      import {webcrypto} from 'node:crypto';
      import {buildAuthoritySnapshot, firstFailedAuthorityPredicate} from './base44/functions/persistDurableScanAuthorityV9/authoritySnapshot.js';
      import {stagedCompletionTime} from './base44/functions/persistDurableScanAuthorityV9/completionTimestamp.js';
      import {authorityRowsFromSnapshot} from './base44/functions/persistDurableScanAuthorityV9/authorityRows.js';
      import {authoritySnapshotFromRows, buildCustomerProjection, createAuthoritySeal, verifyAuthoritySeal} from './base44/functions/getCustomerScanResultV9/projection.js';
      const {body, original, scan, expectedCap} = JSON.parse(readFileSync(0, 'utf8'));
      const finishedAt = stagedCompletionTime(scan, body.scan);
      assert.ok(Date.parse(finishedAt) > Date.parse(scan.started_at));
      const options = {scan:body.scan,review:body.review,identity:body.identity,userId:body.identity.owner_user_id,now:finishedAt,identityVersion:'evidence_url_identity_v2_published_route'};
      assert.equal(firstFailedAuthorityPredicate(body.scan,body.review,{identityVersion:options.identityVersion}),'');
      const snapshot = buildAuthoritySnapshot(options);
      assert.deepEqual(snapshot,buildAuthoritySnapshot({...options,scan:original.scan,review:original.review}));
      const rows = authorityRowsFromSnapshot(snapshot,{fixListId:'list_test',ownerUserId:options.userId});
      const restored = authoritySnapshotFromRows({run:{...rows.scanRun,id:body.identity.scan_id,project_id:body.identity.project_id},fixList:{...rows.fixList,id:'list_test'},fixItems:rows.fixItems,userId:options.userId});
      assert.deepEqual(restored,snapshot);
      assert.equal(restored.scan.completed_at, finishedAt);
      assert.equal(restored.sealed_at, finishedAt);
      const proof = await createAuthoritySeal(snapshot,'integration-test-key',webcrypto);
      assert.equal(await verifyAuthoritySeal(restored,'integration-test-key',proof,webcrypto),true);
      assert.equal(snapshot.scan.pages_crawled,expectedCap);
      assert.equal(snapshot.scan.page_cap,expectedCap);
      const timing = {...options.scan.crawl_timing, optional_checks_notice_reason:'site_rate_limited'};
      const notified = buildAuthoritySnapshot({...options, scan:{...options.scan, crawl_timing:timing}});
      assert.equal(notified.scan.health_score, snapshot.scan.health_score);
      assert.deepEqual(notified.recommendations, snapshot.recommendations);
      const notifiedRows = authorityRowsFromSnapshot(notified,{fixListId:'list_test',ownerUserId:options.userId});
      const notifiedRun = {...notifiedRows.scanRun,id:body.identity.scan_id,project_id:body.identity.project_id};
      const notifiedFixList = {...notifiedRows.fixList,id:'list_test'};
      const notifiedReadback = authoritySnapshotFromRows({run:notifiedRun,fixList:notifiedFixList,fixItems:notifiedRows.fixItems,userId:options.userId});
      assert.equal(await verifyAuthoritySeal(notifiedReadback,'integration-test-key',await createAuthoritySeal(notified,'integration-test-key',webcrypto),webcrypto),true);
      const projection = buildCustomerProjection({run:notifiedRun,fixList:notifiedFixList,fixItems:notifiedRows.fixItems,fullAccess:true,authorityVerified:true,verifiedOptionalChecksNoticeReason:notifiedReadback.scan.crawl_timing.optional_checks_notice_reason});
      assert.equal(projection.run.optional_checks_notice_reason,'site_rate_limited');
      assert.equal(projection.run.health_score,snapshot.scan.health_score);
    """
    checked = subprocess.run(["node", "--input-type=module", "-e", script],
                             input=json.dumps({"body": envelope, "original": original_envelope, "scan": scan, "expectedCap": page_cap}), text=True, capture_output=True,
                             cwd=Path(__file__).resolve().parents[2], timeout=30)
    assert checked.returncode == 0, checked.stderr


@pytest.mark.asyncio
async def test_finalize_reentry_saves_one_seal_without_repeating_contact_after_worker_loss(mock_network, monkeypatch):
    origin = "https://interrupted-finalize.example"
    home = origin + "/"
    urls = [f"{origin}/products/{number:03d}" for number in range(153)]
    uncrawled = origin + "/extra-0"
    canonical = origin + "/extra-canonical"
    requests = mock_network({
        home: fx._html(fx._page("Home")),
        origin + "/sitemap.xml": fx._xml(fx._sitemap(urls)),
        uncrawled: {"status": 429, "headers": {"retry-after": "3600"}, "body": "Please slow down"},
        canonical: fx._html(fx._page("Canonical target")),
        **{url: fx._html(fx._page(f"Product {i}", canonical=home if i == 0 else canonical, links=[uncrawled]))
           for i, url in enumerate(urls)},
    })
    signing_key = "offline-resumed-finalization-key"
    monkeypatch.setenv("SCAN_EVIDENCE_SIGNING_KEY", signing_key)
    scan = {"id": "scan_finalize_reentry", "owner_user_id": "owner_150", "project_id": "project_150",
            "request_id": "request_finalize_reentry", "attempt_count": 1,
            "scan_mode": "standard_150", "page_cap": 150, "pipeline_mode": "staged", "website_url": home,
            "respect_robots_txt": True, "owner_attested_robots_override": False, "status": "queued"}
    job = {**scan, "scan_id": scan["id"]}
    now = [1000.0]
    seals = []
    pending = []

    class CrashBeforeResultStore(MemoryWorkspace):
        crash_armed = False

        async def write(self, key, value, *, generation=0):
            if self.crash_armed and (
                key.endswith("/result.json.gz")
                or ("/receipts/" in key and value.get("stage") == "finalize")
                or (key.endswith("/frontier.json") and not value.get("lease_owner"))
            ):
                # The old worker cannot save a result, a receipt, or release its lease.
                raise WorkspaceUnavailable("injected worker loss before durable result")
            return await super().write(key, value, generation=generation)

    class Dispatcher:
        async def enqueue(self, _, stage, batch, **options):
            pending.append((stage, batch, options))

    async def read(client, scan_id):
        assert scan_id == scan["id"]
        return dict(scan)

    async def start(client, current):
        scan.update(status="crawling", started_at=datetime.now(timezone.utc).isoformat())

    async def progress(client, current, crawled, planned, batch=None):
        scan.update(pages_crawled=crawled, pages_planned=planned, last_committed_batch=batch)

    async def invoke(client, name, envelope, **kwargs):
        assert name == "persistDurableScanAuthorityV9"
        assert envelope["identity"]["attempt_count"] == "1"
        assert envelope["scan"]["crawl_timing"]["optional_checks_notice_reason"] == "repeat_requests_avoided"
        assert envelope["proof"] == scan_job.create_authority_seal(
            {key: value for key, value in envelope.items() if key != "proof"}, signing_key,
        )
        seals.append(envelope["proof"])
        scan.update(status="complete", authority_proof=envelope["proof"], fix_list_id="recovered-list")
        return {"status_code": 200, "body": {"success": True, "fixListVerified": True, "scanRun": dict(scan)}}

    async def fail(*args, **kwargs):
        pytest.fail(f"The interrupted finalization failed instead of recovering: {args[2]}")

    monkeypatch.setattr(scan_job, "read_scan_run", read)
    monkeypatch.setattr(scan_job, "invoke_function", invoke)
    store = CrashBeforeResultStore()
    dependencies = StageDependencies(
        read, start, progress, scan_job.complete_authority, apply_post_crawl_transforms, fail,
        scanner.ScanState, scanner.plan_scan, scanner.crawl_batch, scanner.finalize_scan,
    )
    runtime = StagedScanRuntime(store, Dispatcher(), dependencies, clock=lambda: now[0])
    prefix = runtime._prefix(job)
    frontier_key = prefix + "frontier.json"

    with scan_page_limit(150), scan_job.worker_function_generation("V9"):
        await runtime.process(None, "plan", job)
        while pending[0][0] == "batch":
            _, batch, options = pending.pop(0)
            await runtime.process(None, "batch", job, batch=batch, **options)
        _, batch, options = pending.pop(0)
        before = len(requests)

        store.crash_armed = True
        with pytest.raises(StageRetry):
            await runtime.process(None, "finalize", job, batch=batch, **options)
        assert [request.url.path for request in requests[before:]] == ["/extra-0"]
        assert await store.read(prefix + "result.json.gz") is None
        old = await store.read(frontier_key)
        owner = old.value["lease_owner"]
        assert owner and old.value["stage"] == "finalize"
        assert await store.read(prefix + f"receipts/{owner}.started.json.gz") is None
        assert await store.read(prefix + f"receipts/{owner}.finished.json.gz") is None
        assert seals == []

        store.crash_armed = False
        now[0] += STAGE_LEASE_SECONDS + 1
        restarted = StagedScanRuntime(store, Dispatcher(), dependencies, clock=lambda: now[0])
        assert (await restarted.process(None, "finalize", job, batch=batch, **options))["success"] is True
        assert [request.url.path for request in requests[before:]] == ["/extra-0"]
        assert (await restarted.process(None, "finalize", job, batch=batch, **options))["skipped"] == "already_terminal"

    assert scan["status"] == "complete" and len(seals) == 1
    result = (await store.read(prefix + "result.json.gz")).value
    assert result["pipeline_limited"] is False and result["pages_crawled"] == 150
    assert result["crawl_timing"]["optional_checks_notice_reason"] == "repeat_requests_avoided"
    assert result["coverage_probe_evidence"]["stage2_orchestration_reason"] == "finalize_optional_probes_unavailable"
    assert result["canonical_target_evidence"]["targets_fetched"] == 0
    canonicals = {page.get("canonical_target_url"): page for page in result["pages"]}
    assert canonicals[home]["canonical_target_evidence_source"] == "crawl"
    assert canonicals[canonical]["canonical_target_evidence_source"] == "optional_probe_fence"
    assert (await store.read(frontier_key)).value["stage"] == "done"
