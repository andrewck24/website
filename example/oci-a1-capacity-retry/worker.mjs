import { DurableObject } from "cloudflare:workers";
const REGION = "ap-tokyo-1";
const SHAPE = "VM.Standard.A1.Flex";
function quotaStatements(compartment) {
  return [
    `zero compute-core quotas in compartment ${compartment}`,
    `set compute-core quota standard-a1-core-count to 2 in compartment ${compartment} where request.region = ${REGION}`,
    `set compute-core quota standard-a1-core-regional-count to 2 in compartment ${compartment} where request.region = ${REGION}`,
    `zero compute-memory quotas in compartment ${compartment}`,
    `set compute-memory quota standard-a1-memory-count to 12 in compartment ${compartment} where request.region = ${REGION}`,
    `set compute-memory quota standard-a1-memory-regional-count to 12 in compartment ${compartment} where request.region = ${REGION}`,
    `set block-storage quota total-storage-gb to 200 in compartment ${compartment} where request.region = ${REGION}`,
    `set block-storage quota backup-count to 5 in compartment ${compartment} where request.region = ${REGION}`,
  ];
}
const MINUTE = 60_000;
const MAX_WINDOW = 12 * 60 * MINUTE;
const TERMINAL = new Set(["success", "halted", "expired"]);
const ENCODER = new TextEncoder();

function configFrom(env, now) {
  const checkOnly = env.MODE === "check" && env.ARMED !== "true";
  if (env.ARMED !== "true" && !checkOnly) return null;
  if (env.ARMED === "true" && env.MODE !== "launch")
    throw Error("invalid_config_mode");
  const fields = {
    tenancy: ["OCI_TENANCY_ID", "tenancy"],
    user: ["OCI_USER_ID", "user"],
    compartment: ["OCI_COMPARTMENT_ID", "compartment"],
    quota: ["OCI_QUOTA_ID", "quota"],
    subnet: ["OCI_SUBNET_ID", "subnet"],
    image: ["OCI_IMAGE_ID", "image"],
    vcn: ["OCI_VCN_ID", "vcn"],
  };
  const c = {};
  for (const [k, [varName, type]] of Object.entries(fields)) {
    const value = env[varName];
    if (
      typeof value !== "string" ||
      !new RegExp(
        "^ocid1\\." + type + "\\.oc1\\.[a-z0-9.-]*[a-z0-9]{16,}$"
      ).test(value)
    )
      throw Error("invalid_config_id");
    c[k] = value;
  }
  if (!/^(?:[0-9a-f]{2}:){15}[0-9a-f]{2}$/i.test(env.OCI_FINGERPRINT ?? ""))
    throw Error("invalid_config_fingerprint");
  if (!/^[A-Za-z0-9]+:AP-TOKYO-1-AD-1$/.test(env.OCI_AVAILABILITY_DOMAIN ?? ""))
    throw Error("invalid_config_ad");
  if (
    !/^ssh-rsa [A-Za-z0-9+/]+={0,2}(?: [^\r\n]*)?$/.test(
      env.OCI_SSH_PUBLIC_KEY ?? ""
    )
  )
    throw Error("invalid_config_ssh");
  if (
    !/^-----BEGIN PRIVATE KEY-----[\s\S]+-----END PRIVATE KEY-----\s*$/.test(
      env.OCI_PROVISION_PRIVATE_KEY ?? ""
    )
  )
    throw Error("invalid_config_key");
  const names = {
    instanceName: env.OCI_INSTANCE_NAME,
    compartmentName: env.OCI_COMPARTMENT_NAME,
    quotaName: env.OCI_QUOTA_NAME,
    subnetName: env.OCI_SUBNET_NAME,
  };
  for (const value of Object.values(names)) {
    if (
      typeof value !== "string" ||
      !/^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(value)
    )
      throw Error("invalid_config_name");
  }
  if (
    typeof env.OCI_SUBNET_CIDR !== "string" ||
    !/^\d{1,3}(?:\.\d{1,3}){3}\/\d{1,2}$/.test(env.OCI_SUBNET_CIDR)
  )
    throw Error("invalid_config_cidr");
  if (
    typeof env.OCI_IMAGE_DISPLAY_NAME !== "string" ||
    !/^Canonical-Ubuntu-24\.04-Minimal-aarch64-[A-Za-z0-9.-]+$/.test(
      env.OCI_IMAGE_DISPLAY_NAME
    )
  )
    throw Error("invalid_config_image");
  const approvalEnd = Date.parse(env.APPROVAL_EXPIRES_AT);
  const since = Date.parse(env.PREFLIGHT_CONFIRMED_AT);
  const expires = Date.parse(env.EXPIRES_AT);
  if (
    !Number.isFinite(approvalEnd) ||
    !Number.isFinite(since) ||
    !Number.isFinite(expires) ||
    since > now ||
    expires <= since ||
    expires - since > MAX_WINDOW ||
    expires > approvalEnd
  )
    throw Error("invalid_config_window");
  if (
    env.PREFLIGHT_CONFIRMED !==
    "PAYG:root+target-empty:quota-verified:guard-ready"
  )
    throw Error("preflight_missing");
  return {
    ...c,
    ...names,
    subnetCidr: env.OCI_SUBNET_CIDR,
    imageName: env.OCI_IMAGE_DISPLAY_NAME,
    ad: env.OCI_AVAILABILITY_DOMAIN,
    fingerprint: env.OCI_FINGERPRINT,
    publicKey: env.OCI_SSH_PUBLIC_KEY,
    pem: env.OCI_PROVISION_PRIVATE_KEY,
    expires,
    checkOnly,
  };
}

function launchBody(c) {
  return {
    compartmentId: c.compartment,
    availabilityDomain: c.ad,
    displayName: c.instanceName,
    shape: SHAPE,
    shapeConfig: { ocpus: 2, memoryInGBs: 12 },
    createVnicDetails: {
      subnetId: c.subnet,
      displayName: c.instanceName + "-vnic",
      assignPublicIp: false,
      assignIpv6Ip: false,
      assignPrivateDnsRecord: true,
    },
    sourceDetails: {
      sourceType: "image",
      imageId: c.image,
      bootVolumeSizeInGBs: 200,
      bootVolumeVpusPerGB: 10,
    },
    isPvEncryptionInTransitEnabled: true,
    instanceOptions: { areLegacyImdsEndpointsDisabled: true },
    metadata: { ssh_authorized_keys: c.publicKey },
  };
}
const bytesToBase64 = (bytes) =>
  btoa(String.fromCharCode(...new Uint8Array(bytes)));
async function createSigner(c) {
  const der = Uint8Array.from(
    atob(
      c.pem.replace(
        /-----BEGIN PRIVATE KEY-----|-----END PRIVATE KEY-----|\s/g,
        ""
      )
    ),
    (x) => x.charCodeAt(0)
  );
  try {
    return await crypto.subtle.importKey(
      "pkcs8",
      der,
      { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
      false,
      ["sign"]
    );
  } finally {
    der.fill(0);
  }
}
async function signedRequest(
  c,
  key,
  method,
  host,
  path,
  body,
  token,
  now = Date.now()
) {
  const allowed = new Set([
    "iaas.ap-tokyo-1.oraclecloud.com",
    "limits.ap-tokyo-1.oci.oraclecloud.com",
  ]);
  if (
    !allowed.has(host) ||
    !path.startsWith("/") ||
    (method !== "GET" &&
      !(
        method === "POST" &&
        host === "iaas.ap-tokyo-1.oraclecloud.com" &&
        path === "/20160918/instances"
      ))
  )
    throw Error("disallowed_target");
  const values = {
    "(request-target)": method.toLowerCase() + " " + path,
    host,
    date: new Date(now).toUTCString(),
  };
  const headers = { host, date: values.date, accept: "application/json" };
  let raw;
  if (method === "POST") {
    raw = ENCODER.encode(JSON.stringify(body));
    values["x-content-sha256"] = bytesToBase64(
      await crypto.subtle.digest("SHA-256", raw)
    );
    values["content-type"] = "application/json";
    values["content-length"] = String(raw.byteLength);
    for (const k of ["x-content-sha256", "content-type", "content-length"])
      headers[k] = values[k];
    headers["opc-retry-token"] = token;
  }
  const names = Object.keys(values);
  const signing = names.map((k) => k + ": " + values[k]).join("\n");
  const sig = bytesToBase64(
    await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, ENCODER.encode(signing))
  );
  headers.authorization =
    'Signature version="1",keyId="' +
    c.tenancy +
    "/" +
    c.user +
    "/" +
    c.fingerprint +
    '",algorithm="rsa-sha256",headers="' +
    names.join(" ") +
    '",signature="' +
    sig +
    '"';
  return {
    url: "https://" + host + path,
    init: { method, headers, body: raw, redirect: "error" },
  };
}
async function boundedJson(response) {
  if (!response.body) return null;
  const reader = response.body.getReader();
  let size = 0;
  const chunks = [];
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 512_000) throw Error("response_too_large");
      chunks.push(value);
    }
    const buf = new Uint8Array(size);
    let at = 0;
    for (const a of chunks) {
      buf.set(a, at);
      at += a.byteLength;
    }
    return JSON.parse(new TextDecoder().decode(buf));
  } finally {
    try {
      await reader.cancel();
    } catch {}
  }
}
const CORE = "iaas.ap-tokyo-1.oraclecloud.com",
  LIMITS = "limits.ap-tokyo-1.oci.oraclecloud.com";
async function createClient(c, fetchFn = fetch) {
  const key = await createSigner(c);
  async function call(method, host, path, body, token) {
    const r = await signedRequest(c, key, method, host, path, body, token);
    // Deadline protects hung calls; a timeout after POST is ambiguous and HALTS.
    const res = await fetchFn(r.url, {
      ...r.init,
      signal: AbortSignal.timeout(150_000),
    });
    const retryAfter = res.headers.get("retry-after");
    if (res.status === 429) {
      try {
        await res.body?.cancel();
      } catch {}
      return { status: 429, retryAfter };
    }
    return {
      status: res.status,
      data: await boundedJson(res),
      nextPage: res.headers.get("opc-next-page"),
      retryAfter,
    };
  }
  const core = (path) => call("GET", CORE, path);
  const query = (params) =>
    Object.entries(params)
      .map(([k, v]) => encodeURIComponent(k) + "=" + encodeURIComponent(v))
      .join("&");
  const list = (name, id, ad) =>
    core(
      "/20160918/" +
        name +
        "?" +
        query({
          compartmentId: id,
          ...(ad ? { availabilityDomain: c.ad } : {}),
          limit: "100",
        })
    );
  return {
    quota: () =>
      call("GET", LIMITS, "/20181025/quotas/" + encodeURIComponent(c.quota)),
    instances: (id) => list("instances", id, false),
    bootVolumes: (id) => list("bootVolumes", id, true),
    volumes: (id) => list("volumes", id, true),
    subnet: () => core("/20160918/subnets/" + encodeURIComponent(c.subnet)),
    image: () => core("/20160918/images/" + encodeURIComponent(c.image)),
    launch: (token) =>
      call("POST", CORE, "/20160918/instances", launchBody(c), token),
  };
}
class RateLimit extends Error {
  constructor(retryAfter) {
    super("rate_limit");
    this.retryAfter = retryAfter;
  }
}
function ok(result, expectedList = false) {
  if (result?.status === 429) throw new RateLimit(result.retryAfter);
  if (
    result?.status !== 200 ||
    result.nextPage ||
    !result.data ||
    (expectedList && !Array.isArray(result.data))
  )
    throw Error("preflight_response_unverified");
  return result.data;
}
const isLive = (x) => x?.lifecycleState !== "TERMINATED";
function matchesInstance(x, c) {
  return (
    x?.displayName === c.instanceName &&
    x.compartmentId === c.compartment &&
    x.availabilityDomain === c.ad &&
    x.shape === SHAPE &&
    x.shapeConfig?.ocpus === 2 &&
    x.shapeConfig?.memoryInGBs === 12 &&
    typeof x.id === "string" &&
    x.id.startsWith("ocid1.instance.") &&
    ["PROVISIONING", "STARTING", "RUNNING"].includes(x.lifecycleState)
  );
}
async function preflight(client, c) {
  const q = ok(await client.quota());
  if (
    q.id !== c.quota ||
    q.name !== c.quotaName ||
    !Array.isArray(q.statements) ||
    JSON.stringify([...q.statements].sort()) !==
      JSON.stringify(quotaStatements(c.compartmentName).sort())
  )
    throw Error("quota_changed");
  const existing = ok(await client.instances(c.compartment), true).filter(
    isLive
  );
  if (existing.length === 1 && matchesInstance(existing[0], c))
    return "existing_match";
  if (existing.length) throw Error("unexpected_instance");
  if (ok(await client.instances(c.tenancy), true).some(isLive))
    throw Error("root_instance_exists");
  for (const id of [c.compartment, c.tenancy]) {
    if (
      ok(await client.bootVolumes(id), true).some(isLive) ||
      ok(await client.volumes(id), true).some(isLive)
    )
      throw Error("storage_already_exists");
  }
  const subnet = ok(await client.subnet());
  if (
    subnet.id !== c.subnet ||
    subnet.compartmentId !== c.compartment ||
    subnet.vcnId !== c.vcn ||
    subnet.displayName !== c.subnetName ||
    subnet.cidrBlock !== c.subnetCidr ||
    subnet.lifecycleState !== "AVAILABLE" ||
    subnet.prohibitPublicIpOnVnic !== true ||
    (subnet.ipv6CidrBlock != null && subnet.ipv6CidrBlock !== "") ||
    (Array.isArray(subnet.ipv6CidrBlocks) && subnet.ipv6CidrBlocks.length)
  )
    throw Error("subnet_unverified");
  const image = ok(await client.image());
  if (
    image.id !== c.image ||
    image.lifecycleState !== "AVAILABLE" ||
    image.operatingSystem !== "Canonical Ubuntu" ||
    image.operatingSystemVersion !== "24.04 Minimal aarch64" ||
    image.displayName !== c.imageName
  )
    throw Error("image_unverified");
  return "ready";
}
function nextBackoff(n, value, now) {
  const seconds =
    typeof value === "string" && /^\d+$/.test(value) ? Number(value) : 0;
  const date =
    typeof value === "string" && !/^\d+$/.test(value) ? Date.parse(value) : NaN;
  const delay = Math.max(
    Math.min(15 * MINUTE, MINUTE * 2 ** Math.min(n, 10)),
    seconds * 1000,
    Number.isFinite(date) ? date - now : 0
  );
  return now + delay;
}
const safeReason = (e) =>
  [
    "quota_changed",
    "unexpected_instance",
    "root_instance_exists",
    "storage_already_exists",
    "subnet_unverified",
    "image_unverified",
    "preflight_response_unverified",
  ].includes(e?.message)
    ? e.message
    : "preflight_error";
class Retrier {
  constructor(
    store,
    {
      now = () => Date.now(),
      uuid = () => crypto.randomUUID(),
      clientFactory = createClient,
    } = {}
  ) {
    this.store = store;
    this.now = now;
    this.uuid = uuid;
    this.clientFactory = clientFactory;
    this.active = false;
  }
  async tick(env) {
    if (this.active) return { event: "skipped_in_flight" };
    this.active = true;
    try {
      let state = this.store.get("state") ?? {
        phase: "idle",
        attempts: 0,
        rateLimits: 0,
        nextAt: 0,
      };
      const save = (patch) => {
        state = { ...state, ...patch };
        this.store.put("state", state);
      };
      const out = (event, status) => ({
        event,
        attempts: state.attempts,
        nextAt: state.nextAt,
        phase: state.phase,
        ...(status == null ? {} : { httpStatus: status }),
      });
      if (TERMINAL.has(state.phase)) return out("terminal_" + state.phase);
      if (["checking", "launching"].includes(state.phase)) {
        save({ phase: "halted", reason: "interrupted_" + state.phase });
        return out("halted_interrupted");
      }
      let c;
      try {
        c = configFrom(env, this.now());
      } catch {
        save({ phase: "halted", reason: "configuration_invalid" });
        return out("halted_configuration");
      }
      if (!c) return out("disarmed");
      if (this.now() >= c.expires || state.attempts >= 720) {
        save({ phase: "expired" });
        return out("expired");
      }
      if (this.now() < state.nextAt) return out("waiting");
      save({ phase: "checking" });
      let client;
      try {
        client = await this.clientFactory(c);
        if ((await preflight(client, c)) === "existing_match") {
          save({ phase: "success", reason: "existing_match" });
          return out("existing_instance_verify");
        }
      } catch (e) {
        if (e instanceof RateLimit) {
          const n = state.rateLimits + 1;
          save({
            phase: "idle",
            rateLimits: n,
            nextAt: nextBackoff(n, e.retryAfter, this.now()),
          });
          return out("preflight_rate_limit", 429);
        }
        save({ phase: "halted", reason: safeReason(e) });
        return out("halted_" + state.reason);
      }
      if (this.now() >= c.expires) {
        save({ phase: "expired" });
        return out("expired");
      }
      if (c.checkOnly) {
        save({ phase: "idle", rateLimits: 0, nextAt: this.now() + MINUTE });
        return out("preflight_pass_check_only");
      }
      const launchAt = this.now(),
        token = this.uuid();
      save({
        phase: "launching",
        attempts: state.attempts + 1,
        lastLaunchAt: launchAt,
        requestToken: token,
      });
      let result;
      try {
        result = await client.launch(token);
      } catch {
        save({ phase: "halted", reason: "ambiguous_launch" });
        return out("halted_ambiguous_launch");
      }
      if (
        result?.status >= 200 &&
        result.status < 300 &&
        matchesInstance(result.data, c)
      ) {
        save({ phase: "success", reason: "created", requestToken: null });
        return out("instance_created_verify", result.status);
      }
      if (result?.status === 429) {
        const n = state.rateLimits + 1;
        save({
          phase: "idle",
          rateLimits: n,
          nextAt: nextBackoff(n, result.retryAfter, this.now()),
          requestToken: null,
        });
        return out("launch_rate_limit", 429);
      }
      if (
        result?.status === 500 &&
        result.data?.code === "InternalError" &&
        /out of (?:host )?capacity/i.test(result.data?.message ?? "")
      ) {
        save({
          phase: "idle",
          rateLimits: 0,
          nextAt: Math.max(launchAt + MINUTE, this.now()),
          requestToken: null,
        });
        return out("capacity_unavailable", 500);
      }
      save({ phase: "halted", reason: "ambiguous_or_non_capacity_response" });
      return out(
        "halted_unexpected_response",
        Number.isInteger(result?.status) ? result.status : undefined
      );
    } finally {
      this.active = false;
    }
  }
}

export class A1RetryCoordinator extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.retrier = new Retrier(ctx.storage.kv);
  }
  async tick() {
    return await this.retrier.tick(this.env);
  }
}
const worker = {
  async scheduled(_controller, env) {
    try {
      const result =
        await env.COORDINATOR.getByName("oci-a1-example-v1").tick();
      console.log(
        JSON.stringify({
          service: "oci-a1-retry-example",
          time: new Date().toISOString(),
          ...result,
        })
      );
    } catch {
      // Do not print raw exceptions, request fields, signing material, or response bodies.
      console.error(
        JSON.stringify({
          service: "oci-a1-retry-example",
          time: new Date().toISOString(),
          event: "coordinator_error",
        })
      );
    }
  },
  fetch() {
    return new Response("Not found", { status: 404 });
  },
};

export default worker;
