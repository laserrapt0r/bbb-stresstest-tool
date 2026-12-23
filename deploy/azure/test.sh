#!/bin/bash
# Installs the tool in the new cluster, runs the test and collects the reports.
#   test.sh           the whole test
#   test.sh collect   only saves the results so far
# Environment: WORK (output of plan.mjs), REPORT, KUBECONFIG, REGISTRY_USER, REGISTRY_TOKEN, MAX_MINUTES, LANGUAGE, SELF_TEST
set -euo pipefail
cd "$(dirname "$0")/../.."
NS=bbb-stress
mkdir -p "$REPORT"

diagnose() {
  local code=$?
  if [ "$code" -ne 0 ]; then
    kubectl -n "$NS" get pods -o wide > "$REPORT/pods.txt" 2>&1 || true
    kubectl -n "$NS" get events --sort-by=.lastTimestamp > "$REPORT/events.txt" 2>&1 || true
    kubectl -n "$NS" logs deployment/bbb-stress --tail=1000 > "$REPORT/controller.log" 2>&1 || true
  fi
  [ -z "${FORWARD:-}" ] || kill "$FORWARD" 2>/dev/null || true
  exit "$code"
}
trap diagnose EXIT

# The controller gets no public address. The loop restores a broken connection.
forward() {
  pkill -f "port-forward service/bbb-stress" || true
  ( while true; do kubectl -n "$NS" port-forward service/bbb-stress 8080:8080 >/dev/null 2>&1 || true; sleep 1; done ) &
  FORWARD=$!
}
ADMIN_TOKEN=$(cat "$WORK/admin-token")
export ADMIN_TOKEN CONTROLLER_URL=http://127.0.0.1:8080

if [ "${1:-}" = collect ]; then
  forward
  node deploy/azure/run.mjs --collect "$REPORT"
  exit
fi

kubectl create namespace "$NS" --dry-run=client -o yaml | kubectl apply -f -
kubectl label namespace "$NS" pod-security.kubernetes.io/enforce=restricted --overwrite
# The token of the pipeline is only valid during this job, which is as long as pods start.
kubectl -n "$NS" create secret docker-registry registry --docker-server=ghcr.io \
  --docker-username="$REGISTRY_USER" --docker-password="$REGISTRY_TOKEN" --dry-run=client -o yaml | kubectl apply -f - >/dev/null
helm upgrade --install bbb-stress deploy/helm/bbb-stress-tool -n "$NS" -f "$WORK/values.json" --wait --timeout 10m >/dev/null

forward
node deploy/azure/run.mjs "$WORK/scenario.json" "$REPORT"
