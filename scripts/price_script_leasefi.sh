#!/bin/bash
set -euo pipefail
export LC_ALL=C

# Configure LEASEFI_OPTIONS_RPC_URL, LEASEFI_OPTIONS_REGISTRY and
# LEASEFI_APPROVED_RESOURCES on the provider pod.
# Use a trusted EVM RPC with JSON-RPC batch support. The approved resources
# are provider-supplied JSON in the same shape as Akash's resources array.
# Use the LeaseFi provider image. It supplies AKASH_DSEQ, AKASH_GSEQ,
# AKASH_PROVIDER and AKASH_MANIFEST_HASH before bidding and at manifest upload.

skip_bid() {
  printf 'LeaseFi: %s\n' "$1" >&2
  exit 1
}

[[ -n ${LEASEFI_OPTIONS_RPC_URL:-} && ${LEASEFI_OPTIONS_REGISTRY:-} =~ ^0x[0-9a-fA-F]{40}$ ]] ||
  skip_bid 'configure LEASEFI_OPTIONS_RPC_URL and LEASEFI_OPTIONS_REGISTRY'
mode=${LEASEFI_SLOT_MODE:-bid}
case $mode in
  bid|manifest|window|recover) ;;
  *) skip_bid 'invalid LeaseFi script mode' ;;
esac
[[ ${AKASH_OWNER:-} =~ ^akash1[0-9a-z]{38}$ && ${AKASH_PROVIDER:-} =~ ^akash1[0-9a-z]{38}$ &&
  ${AKASH_CHAIN_ID:-} =~ ^[a-zA-Z0-9._-]{1,31}$ && ${AKASH_DSEQ:-} =~ ^[1-9][0-9]{0,19}$ &&
  ${AKASH_GSEQ:-} =~ ^[1-9][0-9]{0,9}$ ]] ||
  skip_bid 'missing order identity from the patched Akash provider'
[[ $mode == recover || ${AKASH_MANIFEST_HASH:-} =~ ^[0-9a-f]{64}$ ]] ||
  skip_bid 'missing manifest hash from the patched Akash provider'

if [[ $mode == bid ]]; then
  [[ -n ${LEASEFI_APPROVED_RESOURCES:-} && ${AKASH_DENOM:-} == uact ]] ||
    skip_bid 'configure LEASEFI_APPROVED_RESOURCES and use uact'
  request=$(jq -ces --argjson approved "$LEASEFI_APPROVED_RESOURCES" '
  def ordered_resources: map(.storage |= sort) | sort;
  select(length == 1) | .[0]
  | select(.price.denom == "uact")
  | select(.price.amount | type == "string" and test("^[0-9]+([.][0-9]{1,18})?$"))
  | select(.resources | type == "array" and length > 0)
  | select([.resources[] | (.gpu.units // 0) * .count] | add == 1)
  | select(($approved | type == "array") and
      ((.resources | ordered_resources) == ($approved | ordered_resources)))
  | {cap: .price.amount, precision: (.price_precision // 6), resources: .resources}
  | select(.precision | type == "number" and . >= 0 and . <= 18 and . == floor)
  ') || skip_bid 'invalid price or resources differ from provider approval'
fi

rpc() {
  curl --fail --silent --show-error --proto '=http,https' \
    --connect-timeout 0.8 --max-time 0.8 -H 'Content-Type: application/json' \
    --data "$1" -- "$LEASEFI_OPTIONS_RPC_URL"
}

rpc_result() {
  jq -er --argjson id "$1" '
    if type == "array" then .[] else . end
    | select(.id == $id and .error == null)
    | .result | select(type == "string" and test("^0x[0-9a-fA-F]+$"))
  ' <<<"$2"
}

eth_call() {
  printf '{"jsonrpc":"2.0","id":%s,"method":"eth_call","params":[{"to":"%s","data":"0x%s"},"%s"]}' \
    "$1" "$2" "$3" "$block"
}

uint256_decimal() {
  local hex
  hex=$(printf '%s' "$1" | tr '[:lower:]' '[:upper:]')
  printf 'ibase=16\n%s\n' "$hex" | bc | tr -d '\\\n'
}

abi_uint() {
  local hex
  hex=$(printf 'obase=16\n%s\n' "$1" | bc)
  printf '%064s' "$hex" | tr ' ' '0' | tr '[:upper:]' '[:lower:]'
}

ascii_hex() {
  printf '%s' "$1" | od -An -v -tx1 | tr -d '[:space:]'
}

network_word=$(printf '%-64s' "$(ascii_hex "$AKASH_CHAIN_ID")" | tr ' ' '0')
tenant_hex=$(ascii_hex "$AKASH_OWNER")
provider_hex=$(ascii_hex "$AKASH_PROVIDER")
tenant_words="$(abi_uint 44)$(printf '%-128s' "$tenant_hex" | tr ' ' '0')"
dseq_word=$(abi_uint "$AKASH_DSEQ")
gseq_word=$(abi_uint "$AKASH_GSEQ")
[[ ${dseq_word:0:48} =~ ^0{48}$ && ${gseq_word:0:56} =~ ^0{56}$ ]] ||
  skip_bid 'deployment sequence is outside the Akash integer range'

head=$(rpc '{"jsonrpc":"2.0","id":1,"method":"eth_blockNumber","params":[]}') ||
  skip_bid 'could not reach the EVM RPC'
block=$(rpc_result 1 "$head") || skip_bid 'could not pin the EVM block'

# ComputeOptionRegistry.claimForDeployment(bytes32,string,uint64,uint32).
# The tenant string starts after the four ABI head words.
lookup="4034d95e$network_word$(abi_uint 128)$dseq_word$gseq_word$tenant_words"
lookup_response=$(rpc "$(eth_call 2 "$LEASEFI_OPTIONS_REGISTRY" "$lookup")") ||
  skip_bid 'could not look up the deployment binding'
claim_id=$(rpc_result 2 "$lookup_response") || skip_bid 'deployment lookup failed'
# Exit 3 lets the provider distinguish an unbound legacy lease from an RPC error.
if [[ $claim_id =~ ^0x0{64}$ && $mode == recover ]]; then
  exit 3
fi
[[ $claim_id =~ ^0x[0-9a-f]{64}$ && ! $claim_id =~ ^0x0{64}$ ]] ||
  skip_bid 'this Akash deployment group has no bound claim'
claim_word=${claim_id:2}

# ComputeOptionRegistry.claimMarket(uint256)
market_response=$(rpc "$(eth_call 8 "$LEASEFI_OPTIONS_REGISTRY" "b02b88d2$claim_word")") ||
  skip_bid 'could not query the option registry'
market_word=$(rpc_result 8 "$market_response") || skip_bid 'claim lookup failed'
[[ $market_word =~ ^0x0{24}[0-9a-fA-F]{40}$ && ! $market_word =~ ^0x0{64}$ ]] ||
  skip_bid 'claim has no option market in this registry'
market="0x${market_word:26}"

# ComputeOption.marketVersion(), claims, deliveryConfirmed and deploymentBindings.
batch="$(eth_call 3 "$market" 13ffcb4a),$(eth_call 4 "$market" "a888c2cd$claim_word"),$(eth_call 5 "$market" "580788ad$claim_word"),$(eth_call 7 "$market" "dc5cd89b$claim_word")"
if [[ $mode == bid ]]; then
  # gpuModel() and gpuVramGb()
  batch+=",$(eth_call 9 "$market" eba10f22),$(eth_call 10 "$market" c198db6c)"
fi
state=$(rpc "[$batch]") || skip_bid 'could not read the option claim'
version=$(rpc_result 3 "$state") || skip_bid 'could not read the market version'
[[ $version =~ ^0x[0-9a-fA-F]{64}$ ]] &&
  [[ $(uint256_decimal "${version:2}") == 12 ]] ||
  skip_bid 'the option market does not use the supported claim ABI'
if [[ $mode != recover ]]; then
  confirmed=$(rpc_result 5 "$state") || skip_bid 'could not check delivery confirmation'
  [[ $confirmed =~ ^0x0{64}$ ]] || skip_bid 'delivery is already confirmed or the claim state is invalid'
fi
binding=$(rpc_result 7 "$state") || skip_bid 'could not read the claim binding'
[[ $binding =~ ^0x$network_word$dseq_word$gseq_word[0-9a-f]{64}$ ]] ||
  skip_bid 'order identity differs from the on-chain binding'
[[ $mode == recover || ${binding:194:64} == "$AKASH_MANIFEST_HASH" ]] ||
  skip_bid 'manifest hash differs from the on-chain binding'

claim=$(rpc_result 4 "$state") || skip_bid 'could not read the on-chain claim'
claim=${claim:2}
# The claim getter returns eight ABI head words followed by two 44-byte Akash strings.
# Both strings occupy three words including the length and right padding.
[[ ${#claim} == 896 && ${claim:320:64} =~ ^0{61}100$ &&
  ${claim:384:64} =~ ^0{61}160$ && ${claim:512:64} =~ ^0{62}2[cC]$ &&
  ${claim:704:64} =~ ^0{62}2[cC]$ ]] || skip_bid 'invalid on-chain claim data'
if [[ $mode == recover && $(tr '[:upper:]' '[:lower:]' <<<"${claim:768:88}") != "$provider_hex" ]]; then
  exit 3
fi
[[ $(tr '[:upper:]' '[:lower:]' <<<"${claim:576:88}") == "$tenant_hex" &&
  $(tr '[:upper:]' '[:lower:]' <<<"${claim:768:88}") == "$provider_hex" ]] ||
  skip_bid 'Akash tenant or provider does not match the on-chain claim'

# ComputeOption.slotStart(uint256) and slotEnd(uint256), using the claim's token ID.
slot_calls="$(eth_call 11 "$market" "6971f3ba${claim:128:64}"),$(eth_call 6 "$market" "c6120e6c${claim:128:64}")"
slot_response=$(rpc "[$slot_calls]") || skip_bid 'could not read the delivery window'
slot_start=$(rpc_result 11 "$slot_response") || skip_bid 'could not read the slot start'
slot_end=$(rpc_result 6 "$slot_response") || skip_bid 'could not read the slot end'
[[ $slot_start =~ ^0x[0-9a-fA-F]{64}$ && $slot_end =~ ^0x[0-9a-fA-F]{64}$ ]] ||
  skip_bid 'invalid delivery window'
slot_start=$(uint256_decimal "${slot_start:2}")
slot_end=$(uint256_decimal "${slot_end:2}")
[[ $(printf '%s > 0 && %s > %s\n' "$slot_start" "$slot_end" "$slot_start" | bc) == 1 ]] ||
  skip_bid 'invalid delivery window'

if [[ $mode == bid || $mode == manifest ]]; then
  now=$(date +%s)
  [[ $(printf '%s >= %s && %s < %s\n' "$now" "$slot_start" "$now" "$slot_end" | bc) == 1 ]] ||
    skip_bid 'outside the delivery window'
fi
if [[ $mode != bid ]]; then
  printf '%s %s\n' "$slot_start" "$slot_end"
  exit 0
fi

rate_scaled=$(uint256_decimal "${claim:448:64}")
[[ $rate_scaled =~ ^[1-9][0-9]*$ ]] || skip_bid 'the claim has no positive Akash rate'

# gpuModel() returns one ABI string. The supported NVIDIA desktop names fit
# in two data words. Decode and translate the display name to Akash's model key.
model_data=$(rpc_result 9 "$state") || skip_bid 'could not read the GPU model'
[[ ${#model_data} -ge 194 && ${model_data:2:64} =~ ^0{62}20$ &&
  ${model_data:66:64} =~ ^0{62}[0-9a-fA-F]{2}$ ]] || skip_bid 'invalid GPU model data'
model_length=$(uint256_decimal "${model_data:66:64}")
(( model_length > 0 && model_length <= 64 && ${#model_data} == 130 + ((model_length + 31) / 32) * 64 )) ||
  skip_bid 'invalid GPU model length'
model_hex=${model_data:130:model_length*2}
model_name=$(printf '%b' "$(sed 's/../\\x&/g' <<<"$model_hex")")
desktop_model='^NVIDIA GeForce RTX ([0-9]+) Desktop$'
[[ $model_name =~ $desktop_model ]] || skip_bid 'the option GPU model has no supported Akash mapping'
gpu_model="rtx${BASH_REMATCH[1]}"
vram_data=$(rpc_result 10 "$state") || skip_bid 'could not read the GPU VRAM'
[[ $vram_data =~ ^0x0{60}[0-9a-fA-F]{4}$ && ! $vram_data =~ ^0x0{64}$ ]] ||
  skip_bid 'invalid GPU VRAM data'
gpu_ram="$(uint256_decimal "${vram_data:2}")Gi"
jq -e --arg model "$gpu_model" --arg ram "$gpu_ram" '
  all(.resources[];
      (.gpu.units // 0) == 0 or
      (.gpu.attributes.vendor.nvidia.model == $model and
       .gpu.attributes.vendor.nvidia.ram == $ram))
' <<<"$request" >/dev/null || skip_bid 'GPU model or VRAM differs from the on-chain option'

# The EVM claim stores uact/block scaled by 1,000,000. Convert as text to
# preserve all six fractional digits without floating-point rounding.
padded="000000$rate_scaled"
whole=${padded:0:${#rate_scaled}}
whole=${whole#"${whole%%[!0]*}"}
fraction=${padded: -6}
while [[ $fraction == *0 ]]; do
  fraction=${fraction%0}
done
rate="${whole:-0}${fraction:+.$fraction}"

precision=$(jq -r '.precision' <<<"$request")
[[ ${#fraction} -le $precision ]] || skip_bid 'Akash precision cannot represent the claim rate'

cap=$(jq -r '.cap' <<<"$request")
[[ $(printf '%s >= %s\n' "$cap" "$rate" | bc) == 1 ]] || skip_bid 'cap is below the claim rate'
printf '%s\n' "$rate"
