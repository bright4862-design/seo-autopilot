"""Incident #378: signed admission barrier snapshot must bind the reported envelope.

Hermetic: the Python verifier is extracted from the actual Cloud Operator shell
source. No GCP, Base44, production key, network request or scanner is involved.
"""
import hashlib
import hmac
import json
from pathlib import Path
import re
import subprocess
import sys

import pytest

ROOT = Path(__file__).resolve().parents[1]
OPERATOR = ROOT / "scripts" / "fixlist-cloud-operator.sh"
LABEL = "fixlist-admission-drain-snapshot-v1"


def embedded_response_parser():
    source = OPERATOR.read_text(encoding="utf-8")
    match = re.search(
        r"mapfile -t _barrier_values < <\(python3 -[\s\S]*?<<'PY'\n([\s\S]*?)\nPY",
        source,
    )
    assert match, "Expected to run the real response-verifier Python here-doc"
    return match.group(1)


def signed_snapshot(*, mode="closed", generation=7, drained=True):
    snapshot = {
        "version": "admission_drain_snapshot_v1",
        "snapshot_id": "snap-verified",
        "barrier": {"mode": mode, "generation": generation},
        "counts": {
            "total_obligations": 0,
            "claimed_active": 0,
            "claimed_expired": 0,
            "bound": 0,
            "live_reconciliation": 0,
        },
        "drain_ready": drained,
    }
    return snapshot


def run_parser(tmp_path, *, signed_mode="closed", signed_generation=7,
               reported_mode="closed", reported_generation=7,
               drop_signed_barrier=False, corrupt_proof=False):
    key = b"synthetic-only-never-a-live-credential"
    key_path = tmp_path / "dummy-key"
    key_path.write_bytes(key)
    unsigned = signed_snapshot(mode=signed_mode, generation=signed_generation)
    if drop_signed_barrier:
        unsigned.pop("barrier")
    derived = hmac.new(key, LABEL.encode(), hashlib.sha256).digest()
    canonical = json.dumps(unsigned, sort_keys=True, separators=(",", ":"),
                           ensure_ascii=False).encode("utf-8")
    proof = hmac.new(derived, canonical, hashlib.sha256).hexdigest()
    if corrupt_proof:
        proof = "0" * 64 if proof != "0" * 64 else "1" * 64
    envelope = {
        "success": True,
        "operation": "status",
        "barrier": {"mode": reported_mode, "generation": reported_generation},
        "drain_snapshot": {**unsigned, "proof": proof},
    }
    response_path = tmp_path / "response.json"
    response_path.write_text(json.dumps(envelope), encoding="utf-8")
    return subprocess.run(
        [sys.executable, "-c", embedded_response_parser(),
         str(response_path), "status", str(key_path), LABEL,
         # Current main's additional scoped-pilot arguments are inert for status.
         "", "", "", "", "0", "0", "", "{}", "", "0", "0"],
        capture_output=True, text=True, timeout=5,
    )


def test_matching_synthetically_signed_barrier_envelope_passes(tmp_path):
    proc = run_parser(tmp_path)
    assert proc.returncode == 0, proc.stderr
    assert proc.stdout.splitlines()[:4] == [
        "closed", "7", "snap-verified", "true"
    ]


@pytest.mark.parametrize("case", [
    {"signed_mode": "open", "reported_mode": "closed"},
    {"signed_mode": "closed", "reported_mode": "open"},
    {"signed_mode": "acceptance_only", "reported_mode": "closed"},
    {"signed_generation": 6, "reported_generation": 7},
    {"signed_generation": 8, "reported_generation": 7},
    {"drop_signed_barrier": True},
    {"corrupt_proof": True},
    {"signed_generation": True, "reported_generation": 1},
    {"signed_generation": 1, "reported_generation": True},
])
def test_signed_snapshot_cannot_authorize_conflicting_envelope(tmp_path, case):
    proc = run_parser(tmp_path, **case)
    expected_error = ("Drain snapshot signature mismatch" if case.get("corrupt_proof")
                      else "Barrier envelope disagrees with signed drain snapshot")
    if type(case.get("reported_generation")) is bool:
        expected_error = "Invalid barrier generation"
    assert proc.returncode != 0, (
        "A valid HMAC for a different barrier state must not authorize the "
        f"outer mode/generation: {case!r}, stdout={proc.stdout!r}"
    )
    assert proc.stderr.strip() == expected_error, proc.stderr


@pytest.mark.parametrize("fault", [
    "healthy", "http_failure", "invalid_proof", "transport_exit_after_200",
    "missing_body_after_200", "bound_claim",
])
def test_real_cutover_post_pause_requires_fresh_signed_status(tmp_path, fault):
    """Run the actual cutover function, HTTP wrapper and signed parser offline."""
    key = b"synthetic-only-never-a-live-credential"
    (tmp_path / "operator-key").write_bytes(key)
    derived = hmac.new(key, LABEL.encode(), hashlib.sha256).digest()

    def write_response(name, operation="status", corrupt=False, bound=False):
        unsigned = signed_snapshot(drained=not bound)
        if bound:
            unsigned["counts"]["bound"] = 1
            unsigned["counts"]["total_obligations"] = 1
        canonical = json.dumps(unsigned, sort_keys=True, separators=(",", ":"),
                               ensure_ascii=False).encode("utf-8")
        proof = hmac.new(derived, canonical, hashlib.sha256).hexdigest()
        if corrupt:
            proof = "0" * 64 if proof != "0" * 64 else "1" * 64
        (tmp_path / name).write_text(json.dumps({
            "success": True, "operation": operation,
            "barrier": {"mode": "closed", "generation": 7},
            "drain_snapshot": {**unsigned, "proof": proof},
        }))

    write_response("close.json", operation="close")
    write_response("healthy.json")
    write_response("invalid.json", corrupt=True)
    write_response("bound.json", bound=True)
    source = OPERATOR.read_text(encoding="utf-8")
    # Include the real write, transport, parser, drain, and post-pause functions.
    # No top-level initialization or dispatch: all cloud controls are stubs.
    helpers = source[source.index("write_barrier_payload() {"):
                     source.index("cutover_resume() {")]
    harness = "set -euo pipefail\n" + helpers + r"""
OPERATOR_TMP="$1"
FAULT="$2"
COORDINATOR_OPERATOR_URL=https://fixture.invalid
ADMISSION_BARRIER_CLOSE_PATH=/ops/barrier/close
ADMISSION_BARRIER_STATUS_PATH=/ops/barrier/status
ADMISSION_OPERATOR_DERIVATION_LABEL=fixlist-admission-operator-v1
ADMISSION_DRAIN_SNAPSHOT_DERIVATION_LABEL=fixlist-admission-drain-snapshot-v1
FIXLIST_OPERATOR_ID_TOKEN=synthetic-token
BARRIER_EXPECTED_GENERATION=6
BARRIER_EXPECTED_PRIOR_MODE=open
CUTOVER_REASON=fixture
CHANGE_TICKET=fixture-378
SOURCE_SHA=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
ACCEPTANCE_COHORT_ID=""
ACCEPTANCE_LAUNCHER_BUILD_ID=""
ACCEPTANCE_OWNER_USER_IDS=""
ACCEPTANCE_EXPIRES_AT=""
LEGACY_ACCESS_SHA256=""
LEGACY_ACCESS_PREFLIGHT=""
ACCEPTANCE_RELEASE_ID=""
ACCEPTANCE_TOTAL_CLAIM_BUDGET=""
ACCEPTANCE_PER_OWNER_CLAIM_BUDGET=""
ADMISSION_DRAIN_TIMEOUT_SECONDS=5
ADMISSION_DRAIN_POLL_SECONDS=1
CLOUD_TASKS_QUEUE=main
CLOUD_TASKS_DRAIN_QUEUE=drain
STANDARD150_RECONCILER_JOB=scheduler
printf 0 > "$OPERATOR_TMP/status-count"
require_exact_main_owner_source() { :; }
require_confirmation() { :; }
require_barrier_inputs() { :; }
require_drain_plane_live() { :; }
prepare_operator_client() { :; }
pause_queue_checked() { printf 'pause:%s\n' "$1"; }
pause_scheduler_checked() { printf 'pause:scheduler\n'; }
emergency_pause_all() { printf 'compensation\n'; }
gcloud() { echo 'Unexpected cloud call' >&2; exit 99; }
curl() {
    local output="" url="" n
    while (($#)); do
        case "$1" in
            --output) output="$2"; shift 2 ;;
            https://fixture.invalid/*) url="$1"; shift ;;
            *) shift ;;
        esac
    done
    [[ -n "$output" && -n "$url" ]] || return 99
    if [[ "$url" == */close ]]; then
        cp "$OPERATOR_TMP/close.json" "$output"
        printf 200
        return 0
    fi
    [[ "$url" == */status ]] || return 99
    n="$(cat "$OPERATOR_TMP/status-count")"
    printf '%s' "$((n+1))" > "$OPERATOR_TMP/status-count"
    if [[ "$n" == 0 ]]; then
        cp "$OPERATOR_TMP/healthy.json" "$output"
        printf 200
        return 0
    fi
    case "$FAULT" in
        healthy) cp "$OPERATOR_TMP/healthy.json" "$output"; printf 200 ;;
        http_failure) printf 503 ;;
        invalid_proof) cp "$OPERATOR_TMP/invalid.json" "$output"; printf 200 ;;
        transport_exit_after_200)
            cp "$OPERATOR_TMP/healthy.json" "$output"; printf 200; return 18 ;;
        missing_body_after_200) printf 200 ;;
        bound_claim) cp "$OPERATOR_TMP/bound.json" "$output"; printf 200 ;;
        *) return 99 ;;
    esac
}
cutover_pause
"""
    proc = subprocess.run(["bash", "-c", harness, "fixture", str(tmp_path), fault],
                          capture_output=True, text=True, timeout=15)
    assert (tmp_path / "status-count").read_text() == "2", proc.stdout + proc.stderr
    assert "ADMISSION_DRAIN_VERIFIED generation=7" in proc.stdout
    assert [line for line in proc.stdout.splitlines() if line.startswith("pause:")] == [
        "pause:main", "pause:drain", "pause:scheduler"
    ]
    if fault == "healthy":
        assert proc.returncode == 0, proc.stderr
        assert "STANDARD150_CUTOVER_PAUSED generation=7" in proc.stdout
        assert "compensation" not in proc.stdout
    else:
        assert proc.returncode != 0, proc.stdout + proc.stderr
        assert "STANDARD150_CUTOVER_PAUSED" not in proc.stdout
        assert proc.stdout.splitlines().count("compensation") == 1
        assert "Post-pause barrier verification failed" in proc.stderr
