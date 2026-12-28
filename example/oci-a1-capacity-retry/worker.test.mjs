import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

// Exercise the exact Worker source without importing Cloudflare-specific runtime
// classes, using synthetic non-credential fixtures and no network calls.
const source = await readFile(new URL("./worker.mjs", import.meta.url), "utf8");
const pure = source
  .replace('import { DurableObject } from "cloudflare:workers";', "")
  .replace("export class A1RetryCoordinator", "class A1RetryCoordinator")
  .replace("export default worker;", "");
const { Retrier, launchBody, quotaStatements, configFrom, nextBackoff } =
  new Function(
    "DurableObject",
    pure +
      "\nreturn { Retrier, launchBody, quotaStatements, configFrom, nextBackoff };"
  )(class {});

const timestamp = Date.UTC(2025, 0, 1);
const id = (kind) => `ocid1.${kind}.oc1..${"x".repeat(20)}`;
const env = {
  ARMED: "true",
  MODE: "launch",
  OCI_TENANCY_ID: id("tenancy"),
  OCI_USER_ID: id("user"),
  OCI_COMPARTMENT_ID: id("compartment"),
  OCI_QUOTA_ID: id("quota"),
  OCI_SUBNET_ID: id("subnet"),
  OCI_IMAGE_ID: id("image"),
  OCI_VCN_ID: id("vcn"),
  OCI_FINGERPRINT: "ab:".repeat(15) + "ab",
  OCI_AVAILABILITY_DOMAIN: "ABC:AP-TOKYO-1-AD-1",
  OCI_SSH_PUBLIC_KEY: "ssh-rsa AAAA",
  OCI_PROVISION_PRIVATE_KEY:
    "-----BEGIN PRIVATE KEY-----mock-test-only-----END PRIVATE KEY-----",
  OCI_INSTANCE_NAME: "example",
  OCI_QUOTA_NAME: "example-quota",
  OCI_COMPARTMENT_NAME: "example",
  OCI_SUBNET_NAME: "example-net",
  OCI_SUBNET_CIDR: "192.0.2.0/24",
  OCI_IMAGE_DISPLAY_NAME: "Canonical-Ubuntu-24.04-Minimal-aarch64-placeholder",
  PREFLIGHT_CONFIRMED_AT: new Date(timestamp - 1000).toISOString(),
  EXPIRES_AT: new Date(timestamp + 3600000).toISOString(),
  APPROVAL_EXPIRES_AT: new Date(timestamp + 3600000).toISOString(),
  PREFLIGHT_CONFIRMED: "PAYG:root+target-empty:quota-verified:guard-ready",
};
const c = configFrom(env, timestamp);
const match = {
  ...launchBody(c),
  id: id("instance"),
  lifecycleState: "PROVISIONING",
  shapeConfig: { ocpus: 2, memoryInGBs: 12 },
};
const ok = (data) => ({ status: 200, data });
const baseClient = {
  quota: async () =>
    ok({
      id: c.quota,
      name: c.quotaName,
      statements: quotaStatements(c.compartmentName),
    }),
  instances: async () => ok([]),
  bootVolumes: async () => ok([]),
  volumes: async () => ok([]),
  subnet: async () =>
    ok({
      id: c.subnet,
      compartmentId: c.compartment,
      vcnId: c.vcn,
      displayName: c.subnetName,
      cidrBlock: c.subnetCidr,
      lifecycleState: "AVAILABLE",
      prohibitPublicIpOnVnic: true,
    }),
  image: async () =>
    ok({
      id: c.image,
      lifecycleState: "AVAILABLE",
      operatingSystem: "Canonical Ubuntu",
      operatingSystemVersion: "24.04 Minimal aarch64",
      displayName: c.imageName,
    }),
};
function harness(custom = {}, initial) {
  let state = initial;
  let n = 0;
  let now = timestamp;
  const client = {
    ...baseClient,
    launch: async () => ({ status: 200, data: match }),
    ...custom,
  };
  const launch = client.launch;
  client.launch = async (...args) => {
    n++;
    return launch(...args);
  };
  const store = {
    get: () => state,
    put: (_, v) => {
      state = v;
    },
  };
  const retrier = new Retrier(store, {
    now: () => now,
    uuid: () => "test-only-retry-token",
    clientFactory: async () => client,
  });
  return {
    retrier,
    attempts: () => n,
    state: () => state,
    setNow: (v) => {
      now = v;
    },
  };
}

const matrix = [
  ["disarmed", null, {}, "disarmed", 0],
  [
    "check-only",
    { ARMED: "false", MODE: "check" },
    {},
    "preflight_pass_check_only",
    0,
  ],
  [
    "incorrect quota",
    {},
    {
      quota: async () => ok({ id: c.quota, name: c.quotaName, statements: [] }),
    },
    "halted_quota_changed",
    0,
  ],
  [
    "subnet drift",
    {},
    { subnet: async () => ok({}) },
    "halted_subnet_unverified",
    0,
  ],
  [
    "image drift",
    {},
    { image: async () => ok({}) },
    "halted_image_unverified",
    0,
  ],
  [
    "pagination",
    {},
    { instances: async () => ({ ...ok([]), nextPage: "opaque" }) },
    "halted_preflight_response_unverified",
    0,
  ],
  [
    "existing match",
    {},
    { instances: async () => ok([match]) },
    "existing_instance_verify",
    0,
  ],
  [
    "nonmatching existing",
    {},
    { instances: async () => ok([{ lifecycleState: "RUNNING" }]) },
    "halted_unexpected_instance",
    0,
  ],
  [
    "existing storage",
    {},
    { volumes: async () => ok([{}]) },
    "halted_storage_already_exists",
    0,
  ],
  [
    "missing approval",
    { PREFLIGHT_CONFIRMED: "" },
    {},
    "halted_configuration",
    0,
  ],
  ["wrong mode", { MODE: "check" }, {}, "halted_configuration", 0],
  [
    "invalid expiry",
    { APPROVAL_EXPIRES_AT: "" },
    {},
    "halted_configuration",
    0,
  ],
  [
    "expired",
    { EXPIRES_AT: new Date(timestamp - 1).toISOString() },
    {},
    "expired",
    0,
  ],
  [
    "capacity",
    {},
    {
      launch: async () => ({
        status: 500,
        data: { code: "InternalError", message: "Out of host capacity" },
      }),
    },
    "capacity_unavailable",
    1,
  ],
  [
    "generic 500",
    {},
    {
      launch: async () => ({
        status: 500,
        data: { code: "InternalError", message: "generic" },
      }),
    },
    "halted_unexpected_response",
    1,
  ],
  [
    "authentication failure",
    {},
    { launch: async () => ({ status: 401 }) },
    "halted_unexpected_response",
    1,
  ],
  [
    "ambiguous POST",
    {},
    {
      launch: async () => {
        throw Error("timeout");
      },
    },
    "halted_ambiguous_launch",
    1,
  ],
  [
    "rate limit",
    {},
    { launch: async () => ({ status: 429, retryAfter: "300" }) },
    "launch_rate_limit",
    1,
  ],
  [
    "preflight rate limit",
    {},
    { quota: async () => ({ status: 429, retryAfter: "300" }) },
    "preflight_rate_limit",
    0,
  ],
  ["created", {}, {}, "instance_created_verify", 1],
];
for (const [name, overrides, custom, event, desired] of matrix) {
  test(name, async () => {
    const h = harness(custom);
    const actual = await h.retrier.tick(
      overrides === null ? {} : { ...env, ...overrides }
    );
    assert.equal(actual.event, event);
    assert.equal(h.attempts(), desired);
  });
}
test("capacity retry waits at least 60 seconds", async () => {
  const h = harness({
    launch: async () => ({
      status: 500,
      data: { code: "InternalError", message: "Out of host capacity" },
    }),
  });
  assert.equal((await h.retrier.tick(env)).event, "capacity_unavailable");
  h.setNow(timestamp + 59_999);
  assert.equal((await h.retrier.tick(env)).event, "waiting");
  assert.equal(h.attempts(), 1);
  h.setNow(timestamp + 60_000);
  assert.equal((await h.retrier.tick(env)).event, "capacity_unavailable");
  assert.equal(h.attempts(), 2);
});
test("success is terminal", async () => {
  const h = harness();
  assert.equal((await h.retrier.tick(env)).event, "instance_created_verify");
  assert.equal((await h.retrier.tick(env)).event, "terminal_success");
  assert.equal(h.attempts(), 1);
});
test("interrupted launch halts", async () => {
  const h = harness(
    {},
    { phase: "launching", attempts: 1, rateLimits: 0, nextAt: 0 }
  );
  assert.equal((await h.retrier.tick(env)).event, "halted_interrupted");
  assert.equal(h.attempts(), 0);
});
test("429 Retry-After is a lower bound", () => {
  assert.equal(nextBackoff(1, "300", timestamp), timestamp + 300_000);
});
