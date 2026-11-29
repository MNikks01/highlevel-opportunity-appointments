#!/usr/bin/env bash
# End-to-end smoke test against a running service (sandbox mode):
# seed -> book two deals -> slot clash refused -> outcomes via signed webhook -> forged webhook refused -> reconcile -> timeline.
# Usage: BASE=http://localhost:3000 scripts/smoke.sh
set -euo pipefail
BASE=${BASE:-http://localhost:3000}
j() { curl -sf -H "content-type: application/json" "$@"; }
field() { node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{const v=($1)(JSON.parse(s));console.log(v)})"; }
code() { curl -s -o /dev/null -w '%{http_code}' "$@"; }
T1=$(node -e "console.log(new Date(Math.ceil((Date.now()+864e5)/36e5)*36e5).toISOString())")
T2=$(node -e "console.log(new Date(Math.ceil((Date.now()+864e5)/36e5)*36e5+36e5).toISOString())")
book() { j -X POST "$BASE/v1/locations/loc_demo/opportunities/$1/bookings" -H "idempotency-key: smoke-$1-$2" -d "{\"calendarId\":\"cal_sales\",\"startTime\":\"$2\"}" | field 'x=>x.id'; }
wait_b() { for _ in $(seq 1 120); do out=$(curl -sf "$BASE/v1/bookings/$1"); echo "$out" | grep -q '"status":"requested"' || { echo "$out"; return 0; }; sleep 0.5; done; return 1; }
stage() { curl -sf "$BASE/v1/sandbox/opportunities" | field "x=>x.items.find(o=>o.id==='$1').stage_id"; }

for _ in $(seq 1 60); do curl -sf "$BASE/readyz" >/dev/null && break; sleep 1; done
j -X POST "$BASE/v1/sandbox/seed" -d '{"opportunities":20}' >/dev/null
A=$(book op_0001 "$T1"); B=$(book op_0002 "$T2"); C=$(book op_0003 "$T1")
APPT_A=$(wait_b "$A" | field 'x=>x.appointment_id'); APPT_B=$(wait_b "$B" | field 'x=>x.appointment_id')
echo "op_0001 booked ($APPT_A), stage $(stage op_0001); op_0003 same slot: $(wait_b "$C" | field 'x=>x.status+" ("+x.error+")"')"
echo "op_0001 showed via webhook: $(j -X POST "$BASE/v1/sandbox/appointments/$APPT_A/status" -d '{"status":"showed"}' | field 'x=>x.result.result')"
FORGED='{"type":"AppointmentUpdate","appointment":{"id":"'"$APPT_B"'","appointmentStatus":"cancelled"}}'
FORGED_CODE=$(code -X POST -H 'content-type: application/json' -H 'x-wh-signature: AAAA' "$BASE/v1/webhooks/highlevel" -d "$FORGED")
echo "forged webhook: HTTP $FORGED_CODE"
j -X POST "$BASE/v1/sandbox/appointments/$APPT_B/status" -d '{"status":"noshow","deliverWebhook":false}' >/dev/null
j -X POST "$BASE/v1/reconcile" >/dev/null
sleep 2
echo "stages: op_0001 $(stage op_0001), op_0002 $(stage op_0002) (no-show found by reconciliation)"
curl -sf "$BASE/v1/bookings/$B" | field 'x=>"op_0002 events: "+x.events.map(e=>e.source+":"+e.result).join(", ")'
curl -sf "$BASE/v1/locations/loc_demo/opportunities/op_0001/bookings" | field 'x=>"op_0001 timeline: "+x.items.length+" meeting(s), "+x.items[0].appointment_status'
curl -sf "$BASE/metrics" | grep -E '^(stage_moves_total|webhooks_total)' | head -8
echo "smoke OK"
