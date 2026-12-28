# OCI A1 capacity retry — sanitized example

This is a **review draft**, not a deployed service or a zero-cost guarantee. The Tokyo profile is intentionally fixed to the case studied: `VM.Standard.A1.Flex`, 2 OCPU, 12 GB memory, 200 GB boot volume, a pre-existing private subnet, no public or IPv6 address. Always confirm eligibility, home region, account type, aggregate usage, quota, pricing, network costs, and IAM restrictions for your own account. Never create a paid fallback shape automatically.

The example is derived from a successful real experiment but all resource names, addresses and authorization deadlines have been removed. No account ID, signed URL, private or public key, or actual provisioning identity is included. The private-key-looking literal in the tests is a non-key fixture accepted by the mock config parser only; no signer is invoked by those tests.

## Files

- `worker.mjs`: single-file Worker + Durable Object with explicit disabled/credential-check/launch states.
- `worker.test.mjs`: 24 no-network mock state-machine tests. The test harness transforms only the static checked-in example for Node's mock client, replacing its Cloudflare-specific import; it does not evaluate untrusted source. Signing and transport require separate Worker runtime tests.
- `wrangler.jsonc`: illustrative disabled config. No cron, no public route, no preview URL. **Do not deploy or arm this example as part of reading or reviewing the article.**

## Configuration boundary

The executable defaults do not contact OCI. A separately authorized, human-reviewed configuration is required even for read-only preflight. Real secret values must be set solely in Cloudflare by the authorized operator, never in this repository, an agent environment, local `.env`, an issue, an artifact or a screenshot.

| Configuration                                                                                                                                            | Purpose                                                                                                                                                                                                    |
| -------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ARMED=false`, `MODE=off`                                                                                                                                | Safe default: no external request. An explicitly authorized `MODE=check` can inspect configuration and inventory, not launch.                                                                              |
| `OCI_TENANCY_ID`, `OCI_USER_ID`, `OCI_COMPARTMENT_ID`, `OCI_QUOTA_ID`, `OCI_SUBNET_ID`, `OCI_IMAGE_ID`, `OCI_VCN_ID`                                     | Operator-verified OCI OCIDs, no values supplied.                                                                                                                                                           |
| `OCI_INSTANCE_NAME`, `OCI_COMPARTMENT_NAME`, `OCI_QUOTA_NAME`, `OCI_SUBNET_NAME`, `OCI_SUBNET_CIDR`, `OCI_IMAGE_DISPLAY_NAME`, `OCI_AVAILABILITY_DOMAIN` | Exact expected resources in the Tokyo profile. Names and CIDR are checked against signed OCI responses.                                                                                                    |
| `OCI_FINGERPRINT`, `OCI_SSH_PUBLIC_KEY`                                                                                                                  | Correspond to separate OCI signing and SSH identities; operator supplied.                                                                                                                                  |
| `OCI_PROVISION_PRIVATE_KEY`                                                                                                                              | A Worker secret, PKCS#8 PEM. Never send it through this example's tooling or the agent.                                                                                                                    |
| `PREFLIGHT_CONFIRMED_AT`, `EXPIRES_AT`, `APPROVAL_EXPIRES_AT`, `PREFLIGHT_CONFIRMED`                                                                     | A finite human-authorized time window, not default dates. The Worker only accepts a run window ≤12 hours and ≤720 actual attempts. The approval expiration must not exceed the external IAM policy expiry. |

The expectation of an empty root/target inventory and exact quota comparison is deliberately restrictive. An existing resource elsewhere in the tenancy, recently changed quota or an incomplete paginated response is reason to stop and verify; scope of the preflight is not a substitute for a whole-tenancy cost audit. Operators must verify all descendant compartments and regions relevant to aggregate usage; the code reads only the intended root/target inventory in Tokyo and requests at most one page, failing if pagination is present. The API launch match does not alone prove final VNIC, disk, or RUNNING state; inspect OCI separately. Any ambiguity, interrupted POST, or unexpected response halts. Never reset a live coordinator or operate concurrent manual retries. No activation is provided by this sample.

## Local mock validation

On a safe isolated development environment with no real account credentials:

```sh
node --check worker.mjs
node --test worker.test.mjs
```

No network or Cloudflare resources are needed by the mocks. The 24 mock tests passed in Node 24. Run the website's `pnpm typecheck` and `pnpm build` before opening its PR. The live experiment's original 24 mock tests passed, but that is not evidence of independent Worker runtime verification for the sanitized version.

To learn about the API and risk boundaries, see:

- https://docs.oracle.com/en-us/iaas/Content/FreeTier/freetier_topic-Always_Free_Resources.htm
- https://docs.oracle.com/en-us/iaas/Content/API/Concepts/usingapi.htm
- https://docs.oracle.com/en-us/iaas/Content/API/Concepts/signingrequests.htm
- https://developers.cloudflare.com/workers/configuration/secrets/
- https://developers.cloudflare.com/workers/configuration/cron-triggers/
