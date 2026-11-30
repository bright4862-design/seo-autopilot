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


@pytest.mark.parametrize("fault", [
    "healthy", "describe_failure", "secret_failure", "empty_key", "malformed",
    "wrong_identity", "wrong_audience", "preallocated", "mktemp_failure",
    "chmod_failure",
])
def test_real_operator_preparation_cannot_cache_failed_initialization(tmp_path, fault):
    """Exercise the real preparation helper under conditional errexit."""
    metadata = {
        "status": {"url": "https://fixture.invalid"},
        "spec": {"template": {"spec": {"containers": [{"env": [
            {"name": "ADMISSION_OPERATOR_SERVICE_ACCOUNT", "value": "fixture-sa"},
            {"name": "ADMISSION_OPERATOR_AUDIENCE", "value": "fixture-audience"},
            {"name": "ADMISSION_OPERATOR_SIGNING_KEY", "valueFrom": {
                "secretKeyRef": {"name": "fixture-key", "key": "1"},
            }},
        ]}]}}},
    }
    (tmp_path / "metadata.json").write_text(json.dumps(metadata))
    (tmp_path / "calls").touch()
    source = OPERATOR.read_text(encoding="utf-8")
    helper = source[source.index("prepare_operator_client() {"):
                    source.index("write_barrier_payload() {")]
    harness = "set -euo pipefail\n" + helper + r"""
OPERATOR_TMP=""
OPERATOR_CLIENT_READY=0
FIXTURE="$1"
FAULT="$2"
ADMISSION_COORDINATOR_SERVICE=fixture
GCP_REGION=fixture
GCP_PROJECT=fixture
GCP_OPERATOR_SERVICE_ACCOUNT=fixture-sa
FIXLIST_OPERATOR_TOKEN_AUDIENCE=fixture-audience
if [[ "$FAULT" == wrong_identity ]]; then GCP_OPERATOR_SERVICE_ACCOUNT=wrong; fi
if [[ "$FAULT" == wrong_audience ]]; then FIXLIST_OPERATOR_TOKEN_AUDIENCE=wrong; fi
if [[ "$FAULT" == preallocated ]]; then
  OPERATOR_TMP="$FIXTURE/route-temp"; mkdir "$OPERATOR_TMP"
fi
# All files stay within pytest's temporary directory; even a broken helper
# cannot write to the root filesystem when the mocked mktemp fails.
mktemp() {
  if [[ "$FAULT" == mktemp_failure ]]; then return 17; fi
  command mktemp -d "$FIXTURE/client.XXXXXX"
}
chmod() {
  if [[ "$FAULT" == chmod_failure && "$1" == 600 ]]; then return 19; fi
  command chmod "$@"
}
gcloud() {
  case "$1" in
    run)
      printf 'describe\n' >> "$FIXTURE/calls"
      if [[ "$FAULT" == malformed ]]; then printf '{'; return 0; fi
      cat "$FIXTURE/metadata.json"
      if [[ "$FAULT" == describe_failure ]]; then return 17; fi ;;
    secrets)
      printf 'secret\n' >> "$FIXTURE/calls"
      if [[ "$FAULT" == empty_key ]]; then return 0; fi
      printf 'synthetic-only'
      if [[ "$FAULT" == secret_failure ]]; then return 18; fi ;;
    *) return 99 ;;
  esac
}
# A broken mktemp must not let the old helper proceed to absolute paths.
# The only valid path before invoking any preparation command is nonempty.
for attempt in 1 2; do
  if prepare_operator_client; then printf 'ready\n'; else printf 'refused\n'; fi
done
"""
    # Avoid exercising an unpatched helper's empty-path redirection outside
    # the fixture: the failed mktemp emits a fixture path as well as exit 17.
    harness = harness.replace(
        'then return 17; fi\n  command mktemp',
        'then printf "%s\\n" "$FIXTURE"; return 17; fi\n  command mktemp',
    )
    proc = subprocess.run(["bash", "-c", harness, "fixture", str(tmp_path), fault],
                          capture_output=True, text=True, timeout=10)
    assert proc.returncode == 0, proc.stdout + proc.stderr
    calls = (tmp_path / "calls").read_text().splitlines()
    if fault == "healthy":
        assert proc.stdout.splitlines() == ["ready", "ready"]
        assert calls == ["describe", "secret"]
    else:
        assert proc.stdout.splitlines() == ["refused", "refused"]
        if fault in {"preallocated", "mktemp_failure"}:
            assert calls == []
        elif fault in {"describe_failure", "malformed", "wrong_identity", "wrong_audience"}:
            assert calls == ["describe"]
        else:
            assert calls == ["describe", "secret"]


@pytest.mark.parametrize("direction", ["pause", "resume"])
@pytest.mark.parametrize("fault", ["healthy", "mutation", "describe", "post_mutation_describe", "wrong_state"])
@pytest.mark.parametrize("target", ["main", "drain", "scheduler"])
def test_cutover_cloud_controls_require_successful_command_and_state(tmp_path, direction, fault, target):
    """Real cutover and queue/scheduler helpers; only cloud and barrier are stubbed."""
    source = OPERATOR.read_text(encoding="utf-8")
    helpers = source[source.index("queue_state() {"):
                     source.index("verify_zero_admission_obligations() {")]
    harness = "set -euo pipefail\n" + helpers + r"""
FIXTURE="$1"; DIRECTION="$2"; FAULT="$3"; TARGET="$4"
GCP_REGION=fixture; GCP_PROJECT=fixture
CLOUD_TASKS_QUEUE=main; CLOUD_TASKS_DRAIN_QUEUE=drain
STANDARD150_RECONCILER_JOB=scheduler
SOURCE_SHA=fixture; BARRIER_EXPECTED_GENERATION=7
BARRIER_GENERATION=7; BARRIER_MODE=closed; BARRIER_SNAPSHOT_ID=fixture
ADMISSION_BARRIER_CLOSE_PATH=/fixture
require_exact_main_owner_source() { :; }
require_confirmation() { :; }
require_barrier_inputs() { :; }
call_barrier_operator() { printf 'barrier:%s\n' "$1"; }
parse_barrier_response() { :; }
wait_for_barrier_drain() { :; }
require_closed_drained_barrier() { :; }
for name in main drain scheduler; do
  state=RUNNING; [[ "$name" != scheduler ]] || state=ENABLED
  [[ "$DIRECTION" != resume ]] || state=PAUSED
  printf '%s' "$state" > "$FIXTURE/$name"
done
gcloud() {
  local action="$3" name="$4" state
  printf '%s:%s\n' "$action" "$name" >> "$FIXTURE/calls"
  case "$action" in
    pause|resume)
      state=PAUSED
      if [[ "$action" == resume ]]; then
        state=RUNNING; [[ "$name" != scheduler ]] || state=ENABLED
      fi
      printf '%s' "$state" > "$FIXTURE/$name"
      if [[ "$name" == "$TARGET" && "$FAULT" == mutation && "$action" == "$DIRECTION" ]]; then return 17; fi
      ;;
    describe)
      state="$(cat "$FIXTURE/$name")"
      if [[ "$name" == "$TARGET" && "$FAULT" == wrong_state ]]; then printf UNKNOWN; return 0; fi
      printf '%s' "$state"
      if [[ "$name" == "$TARGET" ]]; then
        if [[ "$FAULT" == describe ]]; then return 18; fi
        if [[ "$FAULT" == post_mutation_describe ]] &&
          { [[ "$DIRECTION" == pause && "$state" == PAUSED ]] ||
            [[ "$DIRECTION" == resume && "$state" != PAUSED ]]; }; then return 18; fi
      fi
      ;;
    *) return 99 ;;
  esac
  return 0
}
cutover_"$DIRECTION"
"""
    proc = subprocess.run(["bash", "-c", harness, "fixture", str(tmp_path), direction, fault, target],
                          capture_output=True, text=True, timeout=10)
    calls = (tmp_path / "calls").read_text().splitlines()
    marker = ("STANDARD150_CUTOVER_PAUSED" if direction == "pause"
              else "STANDARD150_DRAIN_PLANE_RESUMED_CLAIMS_CLOSED")
    if fault == "healthy":
        assert proc.returncode == 0, proc.stdout + proc.stderr
        assert marker in proc.stdout
        order = ["main", "drain", "scheduler"] if direction == "pause" else ["scheduler", "drain", "main"]
        assert [x for x in calls if x.startswith(direction + ":")] == [f"{direction}:{name}" for name in order]
    else:
        assert proc.returncode != 0, proc.stdout + proc.stderr
        assert marker not in proc.stdout
        if direction == "pause" and fault in {"describe", "wrong_state"}:
            # Failed initial read: do not close the barrier or mutate any controls.
            assert "barrier:close" not in proc.stdout
            assert all(x.startswith("describe:") for x in calls)
        else:
            # Actual emergency helper drives all controls to PAUSED in fixed order.
            assert calls[-3:] == ["pause:main", "pause:drain", "pause:scheduler"]
            assert all((tmp_path / name).read_text() == "PAUSED" for name in ("main", "drain", "scheduler"))
