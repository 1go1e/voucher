#!/usr/bin/env bash
# audit-emit.sh — send one order-runner event to the voucher Worker (/ingest).
# Usage: audit-emit.sh <kind> [order_id|-] [key=value ...]
#   kind: tick opened ack done failed skip deferred paused
#   keys: source=repo|mcp|local|timer|interactive  open_no=<n>  paused=0|1  batches=<n>  reason=<text>  path=<repo path>
# Never fails the caller: always exits 0. Events are spooled locally and flushed on the next call
# if the Worker can't be reached. Alerts the Worker hands back are forwarded once via $ORDER_AUDIT_ALERT (your own notifier).
# Signing: Ed25519 private key ~/.config/order-audit/key.pem (0600, made on this VM, never leaves it).
set +x
{
VM="${ORDER_AUDIT_VM:-$(hostname -s)}"
URL="${ORDER_AUDIT_URL:-}"   # e.g. https://ledger.example.com/ingest
KEY="${ORDER_AUDIT_KEY:-$HOME/.config/order-audit/key.pem}"
STATE="${ORDER_AUDIT_STATE:-$HOME/.local/state/order-audit}"
ALERT="${ORDER_AUDIT_ALERT:-$HOME/bin/ledger-alert.sh}"
[ -n "$URL" ] || exit 0
mkdir -p "$STATE" && chmod 700 "$STATE"
SPOOL="$STATE/spool.jsonl"; SEEN="$STATE/alerts-seen"; LOG="$STATE/emit.log"
log() { printf '%s %s\n' "$(date -Is)" "$*" >>"$LOG"; }

kind="${1:-}"; order="${2:--}"; shift 2 2>/dev/null || shift $#
case "$kind" in tick|opened|ack|done|failed|skip|deferred|paused) ;; *) log "bad-kind=$kind"; exit 0;; esac
[ "$order" = "-" ] && order=""

args=(--arg kind "$kind" --arg at "$(date +%Y-%m-%dT%H:%M:%S%:z)" --arg order "$order")
extra='{}'
for kv in "$@"; do
  k="${kv%%=*}"; v="${kv#*=}"
  case "$k" in
    source) args+=(--arg source "$v");;
    open_no) [[ "$v" =~ ^[0-9]+$ ]] && args+=(--argjson open_no "$v");;
    paused) [[ "$v" =~ ^[01]$ ]] && args+=(--argjson paused "$v");;
    batches|reason|path|lines|pending) extra=$(jq -c --arg k "$k" --arg v "${v:0:300}" '. + {($k): $v}' <<<"$extra");;
  esac
done
ev=$(jq -cn "${args[@]}" --argjson d "$extra" '
  {kind:$kind, at:$at}
  + (if $order != "" then {order_id:$order} else {} end)
  + (if $ARGS.named.source then {source:$ARGS.named.source} else {} end)
  + (if $ARGS.named.open_no != null then {open_no:$ARGS.named.open_no} else {} end)
  + (if $ARGS.named.paused != null then {paused:($ARGS.named.paused==1)} else {} end)
  + (if ($d|length)>0 then {detail:$d} else {} end)') || { log "jq-fail kind=$kind"; exit 0; }

exec 9>"$STATE/lock"; flock -w 10 9 || { log "lock-timeout"; exit 0; }
printf '%s\n' "$ev" >>"$SPOOL"
# keep the spool bounded (oldest dropped first) so a long outage can't fill the disk
if [ "$(wc -l <"$SPOOL")" -gt 2000 ]; then tail -n 2000 "$SPOOL" >"$SPOOL.tmp" && mv "$SPOOL.tmp" "$SPOOL"; log "spool-trimmed"; fi

[ -r "$KEY" ] || { log "no-key (spooled)"; exit 0; }
while [ -s "$SPOOL" ]; do
  head -n 50 "$SPOOL" >"$STATE/batch.jsonl"
  n=$(wc -l <"$STATE/batch.jsonl")
  body=$(jq -cs '{events: .}' "$STATE/batch.jsonl") || { log "bad-spool"; : >"$SPOOL"; break; }
  ts=$(date +%s)
  printf '%s\n%s\n%s' "$VM" "$ts" "$body" >"$STATE/msg"   # Ed25519 one-shot signing needs a file, not a pipe
  sig=$(openssl pkeyutl -sign -rawin -inkey "$KEY" -in "$STATE/msg" 2>/dev/null | base64 -w0)
  [ -n "$sig" ] || { log "sign-fail"; break; }
  resp=$(curl -sS -m 8 -o - -w '\n%{http_code}' -X POST "$URL" \
    -H 'content-type: application/json' -H "X-Audit-VM: $VM" -H "X-Audit-TS: $ts" -H "X-Audit-Sig: $sig" \
    --data-binary "$body" 2>/dev/null)
  code="${resp##*$'\n'}"; json="${resp%$'\n'*}"
  if [ "$code" != 200 ]; then log "send-fail http=$code spooled=$(wc -l <"$SPOOL")"; break; fi
  tail -n +"$((n + 1))" "$SPOOL" >"$SPOOL.tmp" && mv "$SPOOL.tmp" "$SPOOL"
  log "sent n=$n inserted=$(jq -r '.inserted // 0' <<<"$json") rejected=$(jq -c '.rejected // []' <<<"$json")"
  # forward alerts handed back by the Worker, once per key+count
  while IFS=$'\t' read -r akey arule amsg acount; do
    [ -n "$akey" ] || continue
    grep -qxF -- "$akey#$acount" "$SEEN" 2>/dev/null && continue
    # notifiers often accept only lower-case types ([a-z0-9._-]); mark an alert seen only after it was forwarded,
    # so a failed forward is retried when the Worker hands the alert back again
    atype="audit-$(printf '%s' "$arule" | tr '[:upper:]' '[:lower:]' | tr -c 'a-z0-9._-' '-')"
    if [ ! -x "$ALERT" ]; then log "alert-fwd-fail no-alert-script key=$akey"; continue; fi
    "$ALERT" "$atype" "$amsg" >/dev/null 2>&1; arc=$?
    if [ "$arc" -eq 0 ]; then
      printf '%s#%s\n' "$akey" "$acount" >>"$SEEN"; log "alert $akey type=$atype"
    else
      log "alert-fwd-fail rc=$arc type=$atype key=$akey"
    fi
  done < <(jq -r '.alerts[]? | [.key, .rule, .message, (.count|tostring)] | @tsv' <<<"$json")
done
[ -f "$SEEN" ] && [ "$(wc -l <"$SEEN")" -gt 500 ] && { tail -n 300 "$SEEN" >"$SEEN.tmp" && mv "$SEEN.tmp" "$SEEN"; }
} 2>/dev/null
exit 0
