# Tenant command groups

`cop` manages tenant deployments. Docker/K3s installation, provider Helm releases,
Linux firewall and service networking, and `/etc/hosts` remain in
[the lab setup guide](Akash%20local%20network%20deployment%20setup.md).
These commands use the pinned Akash SDK directly, not an installed `provider-services` binary.
The guide's `sandbox-2` is a public sandbox chain with a locally hosted provider.

## Install the CLI

From the repository root, build and link the CLI before using the commands below:

```sh
npm ci
npm run build
npm link
cop --help
```

After updating the source, run `npm run build` again.

## Configuration and diagnostics

```sh
cop config show
cop config set akash.network sandbox-2
cop config set akash.rpc https://rpc.sandbox-2.aksh.pw:443
cop config set akash.grpc https://grpc.sandbox-2.aksh.pw:443
cop config set akash.walletFile /absolute/path/to/wallet.json
cop doctor
cop provider status akash1_PROVIDER_ADDRESS
```

Configuration precedence: command flags, environment variables, saved configuration,
then sandbox defaults. `--network` is the expected chain ID, not a label that switches
endpoints automatically. Set all three of network/RPC/gRPC when changing networks.
Tenant commands verify RPC and gRPC chain identity before submission. No mainnet
transactions are needed to test this workflow.

The `akash` section holds `network`, `rpc`, `grpc`, `gasPrice`, `walletFile`,
`provider`, and `providerCa`. The `evm` section holds `rpc` and `optionsRegistry`.
Both sections live in one `config.json`, and `cop config show` prints its
effective values in the same shape. Existing flat files continue working and
are converted the next time you run `config set`.

`akash.provider` is the default for `provider status`; deployment bid selection is explicit.
Environment overrides: `COP_NETWORK`, `COP_RPC_URL`, `COP_GRPC_URL`,
`COP_GAS_PRICE`, `COP_WALLET_FILE`, `COP_PROVIDER`, `COP_PROVIDER_CA`.
Existing wallet commands and bridge sending also respect the saved wallet path.
Bridge `--environment` still selects Skip's networks independently of tenant configuration.

Configuration, transaction records, certificates, and deployment records live under
`$XDG_CONFIG_HOME/cop` (default `~/.config/cop`). Override the storage directory
with `COP_CONFIG_DIR`. Use `COP_WALLET_FILE` or `--wallet-file` for a wallet stored elsewhere.
Do not store passwords or private keys with `config set`.

When upgrading from LeaseFi, rerun `npm link` from the project root and update shell
scripts to use `cop`. If the `cop` directory does not exist, the CLI uses an existing
`leasefi` directory in the same location, including its default wallet. Existing
`LEASEFI_*` environment variables still work. When both prefixes are set, `COP_*`
takes precedence.

## List compute option claims from Anvil

Set the EVM RPC and the deployed compute options registry address, then pass the
public wallet address you want to inspect.

```sh
cop config set evm.rpc http://127.0.0.1:8545
cop config set evm.optionsRegistry "$REGISTRY_ADDRESS"
cop claim list "$EVM_WALLET_ADDRESS"
```

Override the saved values with `COP_OPTIONS_RPC_URL` and
`COP_OPTIONS_REGISTRY`, or with `--evm-rpc` and `--registry`. The command
uses public RPC reads, so it needs no private key, wallet file, or wallet
password. These settings are separate from the Akash and bridge connections.

The output is a JSON object keyed by registry-wide claim ID. Each value includes
the option market address (`market`), its `tokenId`, the USDC `strike` in
base units, and the delivery window (`slotStart` and `slotEnd` in Unix
seconds). It includes `deliveryConfirmed`, the EVM exerciser and provider, and
both Akash addresses. The provider’s Akash address comes from the mint position
assigned at exercise. `akashRateUactPerBlock` is a decimal string such as
`"1666.666666"`, or `null` for older contracts without a stored rate.
`akashRateScaled` is the raw on-chain integer when available.
The command includes claims where the wallet is the exerciser or assigned provider.
Integer values are decimal strings to preserve their full precision. A wallet
with no claims returns `{}`.

Register a local lease using the tenant or provider's public EVM address and
claim ID. Registration requires no wallet file or password.

```sh
cop claim register "$EVM_WALLET_ADDRESS" 1
```

The command returns `leaseId`, the local record, and its path in the profile's `claims/`
directory. It uses the same read-only lookup as `claim list`, then selects the
requested claim from the results and saves it locally. Registration is scoped
to the chain, registry, claim ID, EVM wallet, and role. COP infers
`tenant` from the claim's EVM exerciser and `provider` from the assigned EVM
provider. If the wallet matches both, run `claim register` with `--role tenant`
or `--role provider` to create the corresponding lease. A duplicate registration
prints the existing lease ID in the error.

List the leases saved in the current COP profile, then open a checklist using
a `leaseId` from the JSON output. `lease status` also checks live Akash
connectivity for pending leases.

```sh
cop lease list
cop lease status "$LEASE_ID"
```

The nested `claim` contains the fields returned by the on-chain claim getter.
The market address, claim ID, exercise transaction, roles, delivery window,
confirmation status, and formatted Akash rate are fields on the lease record.
A saved lease can exist before its Akash deployment is created. Pass a deployment sequence to
`lease list "$DSEQ"` to query its active leases on Akash.
`lease status` prints the claim fields alongside the delivery window and checklist.

### Bind a deployment to a claim

Markets with version 12 use an immutable EVM binding. After exercise and before
the delivery hour starts, register the tenant lease and prepare its binding:

```sh
cop lease prepare "$LEASE_ID" --sdl gpu.yaml
```

The SDL must have one placement group requesting exactly one GPU across all
replicas. COP reads the model and VRAM from the option contract. For the
current options, request an NVIDIA RTX 5090 with `ram: 32Gi`. Choose `uact` pricing with a cap at least
as high as the claim rate. COP verifies the EVM chain and checks the claim’s market against the registry.
Preparation saves the plan and the absolute SDL path in the active profile.
Review the printed chain, market, claim, Akash network, DSEQ, group and manifest
hash. Running prepare again before binding replaces the plan and can generate
a new DSEQ. Use `--dseq` to specify one.

Supply the exerciser's EVM key through `COP_EVM_PRIVATE_KEY` in the signing
process environment. The CLI uses the options RPC (`evm.rpc` or
`COP_OPTIONS_RPC_URL`) and signs locally. The account needs native gas funds.
Do not paste the key into commands or the SDL.

```sh
cop lease bind "$LEASE_ID"
cop lease status "$LEASE_ID" --sdl gpu.yaml
```

Binding rechecks the saved plan against the SDL and claim, prompts for
confirmation, simulates the transaction, then submits it and verifies the
stored binding. Use `--yes` for non-interactive submission of a reviewed plan.
A confirmed binding is permanent. A matching retry returns `already-bound`
without another transaction. Keep the same SDL for deployment. No Akash
lease is created by the binding transaction.

Use the LeaseFi provider image from the
[provider fork](https://github.com/TomasH60/provider-compute-options-protocol).
The fork’s [publish workflow](https://github.com/TomasH60/provider-compute-options-protocol/actions/workflows/leasefi-image.yaml)
builds the image and publishes it to GitHub Container Registry when a matching
release tag is pushed. If the package is private, configure registry pull
credentials for the provider cluster.

From the CLI repository root, install the patched image and the pricing
script using the provider's existing Helm values:

```sh
helm upgrade --install akash-provider akash/provider --namespace akash-services \
  --version 19.0.2 --values "$HOME/akash-lab/provider.yaml" \
  --set-string image.repository=ghcr.io/tomash60/provider-compute-options-protocol \
  --set-string image.tag=0.16.2-leasefi.2 \
  --set-string bidpricescript="$(openssl base64 -A -in scripts/price_script_leasefi.sh)"

kubectl --namespace akash-services set env statefulset/akash-provider --containers=provider \
  LEASEFI_OPTIONS_RPC_URL="$EVM_RPC_URL" \
  LEASEFI_OPTIONS_REGISTRY="$REGISTRY_ADDRESS" \
  LEASEFI_APPROVED_RESOURCES="$(jq -c . approved-resources.json)"
kubectl --namespace akash-services rollout status statefulset/akash-provider
```

`approved-resources.json` contains the provider-approved resource array in
the Akash v0.16.2 pricing input format. Here is an example for one replica
with one CPU, 1 GiB RAM, 1 GiB ephemeral storage, and one endpoint:

```json
[
  {
    "cpu": 1000,
    "memory": 1073741824,
    "gpu": {
      "units": 1,
      "attributes": { "vendor": { "nvidia": { "model": "rtx5090", "ram": "32Gi" } } }
    },
    "storage": [{ "class": "ephemeral", "size": 1073741824 }],
    "count": 1,
    "endpoint_quantity": 1,
    "ip_lease_quantity": 0
  }
]
```

The provider's existing `AKASH_CHAIN_ID` must match the network in the binding.
Use an EVM RPC URL reachable from the provider pod.

The patched provider supplies its actual order identity and Akash's on-chain
manifest hash when pricing. The script resolves the claim with the EVM
registry and reads the option's GPU model and VRAM on-chain. It declines
unbound orders or mismatched hashes, wallets, resources, or caps. Before accepting a manifest, the provider checks its actual hash
against the same EVM binding. Existing v11 markets and claims need a fresh v12
registry deployment and newly exercised claims to use this flow.

The patched provider holds bids until the claim's start time without reserving
cluster resources while it waits. It only accepts the manifest during the slot.
For a bound lease, the tenant checklist also waits until the start before
submitting the deployment or resuming it.

At the claim's end time the provider requests Kubernetes teardown and submits
the Akash transaction to close the lease. It retries failed close transactions
and checks for active leases on restart. Manifest admission saves the deadline
under the provider's persistent `AKASH_HOME` so a restarted provider can tear
down an expired workload even if the EVM RPC is unavailable. Use synchronized
clocks on the provider and tenant hosts.

LeaseFi bids omit the Akash reclamation grace period so the provider can close
at the scheduled end. If the provider is offline at that time, enforcement
resumes when it restarts. Kubernetes teardown takes time and billing ends when
the Akash close commits.

The checklist uses `[✓]` for completed checks, `[✗]` for failed checks, and `[ ]`
for pending steps.
Run the status command for a pending tenant lease on the tenant PC. It follows
the COP tenant setup and deployment guides in order, from the wallet and
provider connection through the certificate, workload and funds, deployment,
leases, and workload readiness. Each failed check links to its guide section.
Later checks stay blocked after a failure or a step that still needs action.

The configured wallet must unlock with `COP_WALLET_PASSWORD` and match the
claim's `akashTenantAddress`. Use `akash.walletFile` or `COP_WALLET_FILE` to
select that wallet. The SDL defaults to `ssh.yaml` in the current directory.
After the prerequisites pass, the interactive checklist offers to create the
deployment with the live minimum deposit, accept bids from the claim's provider,
and upload the manifest. The prompt defaults to No. Non-interactive runs only
inspect status.

```sh
cop lease status "$LEASE_ID" --sdl ssh.yaml
```

After confirmation, COP saves the deployment sequence and SDL path for the
lease. Run `lease status` again to inspect or resume it. Use `--dseq "$DSEQ"` when
you want to inspect a deployment you created separately. The deployment workflow
waits up to five minutes per bid or readiness check.

Both roles show the runtime status and the claim's scheduled delivery window.
`Running` means every group has an active lease from the claim provider and its
workloads are ready. When historical block data is available, COP shows the
time the last of those leases became active. The scheduled end comes from the
claim. For bound leases, the patched provider starts teardown at that scheduled
end.

Run the status command for a pending provider lease on the provider PC. It
checks Steps 1–7 of the [local provider setup guide](Akash%20local%20network%20deployment%20setup.md)
in order. A failure links to its guide section and blocks later checks until
the next run. Step 7 verifies local TCP listeners. Test access from the tenant
machine to confirm that it can reach the provider over the LAN.
For live runtime status, pass the tenant's deployment sequence. COP verifies
the claim's tenant and provider on Akash and checks workload readiness in the
provider's Kubernetes cluster.

```sh
cop lease status "$PROVIDER_LEASE_ID" --dseq "$DSEQ"
```

Use the `leaseId` printed by `claim register`. Existing registrations keep
their IDs. If an older registration's wallet matched both roles, COP treats
it as a tenant lease and allows a separate provider registration.

Remove a saved lease from the current profile using its local ID.

```sh
cop lease remove "$LEASE_ID"
```

This works offline and deletes the local record. The on-chain claim can be
registered again.

## Wallet, funding, and certificates

Reuse `wallet create`, `wallet import`, and `wallet address`. The CLI password is
separate from MetaMask's password and the source EVM private key.

```sh
cop wallet balance
# A public address can be inspected without unlocking a wallet:
cop wallet balance akash1_ADDRESS
cop fund mint-act 5000000uakt --yes
cop wallet balance
cop cert create --yes
cop cert status
```

Get sandbox AKT through the faucet in the lab guide. `mint-act` burns the explicit
AKT amount, checks BME availability, and leaves balance for fees; the actual fee is
estimated before signing. Mint settlement can be asynchronous: verify ACT arrived
before depositing it. This command does not bridge assets or fund a wallet from a faucet.

`cert create` stores a private client certificate file with mode 0600 before publishing
it. Retrying reuses that certificate and skips publication if already valid on-chain.
Keep this file private. This implementation uses the guide's mTLS authentication;
the SDK recommends JWT for new clients, which can be added as another adapter later.
Certificate rotation/revocation is not yet exposed.

## SDL and manual deployment

The following values are examples: use the live minimum deposit from `doctor` and
review the SDL's pricing cap. All mutation commands require `--yes`.

```sh
cop deployment init web.yaml
# Edit image, resources, placement attributes, and pricing before deployment.
cop deployment validate web.yaml

export DSEQ="$(date +%s)"
cop deployment create web.yaml --dseq "$DSEQ" --deposit 500000uact --yes
cop deployment bids "$DSEQ"
cop lease create "$DSEQ" --provider akash1_PROVIDER_ADDRESS --gseq 1 --oseq 1 --bseq 1 --yes
cop lease list "$DSEQ"
cop deployment manifest send web.yaml "$DSEQ" --provider akash1_PROVIDER_ADDRESS --yes
cop deployment status "$DSEQ" --workload --provider akash1_PROVIDER_ADDRESS
cop deployment logs "$DSEQ" --provider akash1_PROVIDER_ADDRESS --follow
cop deployment close "$DSEQ" --yes
```

Use the actual group/order/bid sequences printed by `deployment bids`; the example
values are not assumed by the CLI. An ambiguous bid or lease selection fails rather
than choosing arbitrarily. The same SDL must be used for creation and manifest
upload; its manifest hash is checked against the chain.

`deployment status` shows chain state and active leases. `--workload` adds provider
readiness and forwarded endpoints. It requires the local published certificate.
The current command output is structured JSON; token amounts remain in exact base
units, avoiding floating-point conversions.

The web template is optional. For SSH, use your guide's SSH SDL and an existing SSH key:

```sh
cop deployment ssh "$DSEQ" --service ssh --user akash \
  --identity "$HOME/.ssh/akash_lab_ed25519" --port 2222
```

SSH uses the provider's advertised external TCP port and the system SSH client.
`--host provider.akash.test` can override the advertised host after lab networking
has been configured. The command does not create SSH keys or change host/firewall rules.

## Combined deployment and resume

After funding and certificate publication, an explicit provider can be used for the
full workflow. The SDL's pricing caps bound the bids you have authorized.

```sh
cop deployment deploy web.yaml --dseq "$DSEQ" \
  --deposit 500000uact --provider akash1_PROVIDER_ADDRESS --yes
```

The command creates the deployment, waits for that provider's bid for each group,
creates leases, sends the manifest, and waits for all requested replicas. Waits
print progress and default to 300 seconds per stage; override with `--timeout`.
A timeout leaves the deployment open and potentially accruing charges.

After an interruption, inspect chain state first:

```sh
cop deployment status "$DSEQ"
cop deployment deploy web.yaml --dseq "$DSEQ" \
  --provider akash1_PROVIDER_ADDRESS --resume --yes
```

Resume requires the deployment already to exist, be active, and match the SDL. It
reuses active leases, rejects conflicting providers, and resends the matching manifest.
It never creates another deployment. It does not automatically repeat transactions
whose inclusion is unknown. If a transaction timed out before its result was returned,
check the saved transaction hash on the selected chain before resuming.

Creation reserves a local record before broadcasting and refuses a second create
with that owner/chain/DSEQ. If pre-broadcast creation failed, inspect the transaction
records and chain before using a new DSEQ. Closing does not erase recovery records.
Transaction journals save the signed transaction hash **before** broadcast, but never
save signed transaction bytes, wallet passwords, or recovery phrases.

## Provider authentication and validation limits

Provider URLs come from the selected chain's registry. HTTPS validates the provider
against its valid on-chain certificate. For a separately managed CA, configure
`providerCa` with a local PEM CA file; hostname verification then applies normally.
There is no insecure TLS bypass. Client certificates stay in private local files.

Automated tests cover command discovery, configuration precedence, SDK message
construction, signed-hash journaling, wrong-network rejection, duplicate creation,
ambiguous bids, manifest consistency, and resume behavior. They do not establish
live sandbox end-to-end compatibility. Verify an actual deployment against your
provider before treating this as a production deployment client.

API references used for implementation:

- Pinned local package: `@akashnetwork/chain-sdk@1.0.0-alpha.45` declarations and README.
- [Provider v0.16.2 REST routes](https://github.com/akash-network/provider/blob/v0.16.2/gateway/rest/router.go)
- [Provider v0.16.2 query parameters](https://github.com/akash-network/provider/blob/v0.16.2/gateway/rest/middleware.go)

## Related official Akash documentation

- [Install provider-services and prepare a wallet](https://akash.network/docs/developers/deployment/cli/installation-guide/)
- [CLI commands: certificates, deployments, bids, leases, and manifests](https://akash.network/docs/developers/deployment/cli/commands-reference/)
- [SDL syntax: services, exposed ports, resources, and placement](https://akash.network/docs/developers/deployment/akash-sdl/syntax-reference/)
