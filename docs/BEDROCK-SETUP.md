# Getting the three Bedrock values

`a11y/config.json` holds the *names* of environment variables, not values. You supply the
values in the parent Jenkins job. There are only three, and one of them you probably do
not need at all.

| Variable | Needed? |
|---|---|
| `AWS_REGION` | **yes, always** — even with a global or geo inference profile |
| `A11Y_BEDROCK_MODEL_ID` | yes |
| `A11Y_BEDROCK_ENDPOINT` | **usually not** — see below |

No credentials. The SDK resolves those from the EC2 instance profile.

### With an IAM role on the EC2 agent, that is the whole list

Two environment variables. Nothing else is required, and in particular:

| | Needed? |
|---|---|
| AWS access key / secret | **no** — never. The SDK uses the instance profile. The client is constructed with `region` and `endpoint` only; no credential is ever passed. |
| `A11Y_BEDROCK_ENDPOINT` | **no**, unless private DNS is off on your interface endpoint |
| `A11Y_BEDROCK_GUARDRAIL_ID` / `_VERSION` | **no**, unless you set `triage.guardrail.enabled: true` |

Those three names appear in a lot of places in the TypeScript, which makes them look
mandatory. They are not. Both values have exactly **one** use site each, and both are
conditional:

```ts
// bedrock.ts - the endpoint
new BedrockRuntimeClient({
  region: opts.region,
  ...(opts.endpoint ? { endpoint: opts.endpoint } : {}),   // omitted entirely when null
});

// bedrock.ts - the guardrail
...(this.opts.guardrail ? { guardrailConfig: { ... } } : {}),   // omitted entirely when null
```

And `guardrail` can only be non-null when you have opted in:

```ts
// config.ts
let guardrail = null;
if (t.guardrail.enabled) { /* only then are the env vars read */ }
```

`a11y/config.json` ships with `guardrail.enabled: false`, so the id and version are never
read. Every other appearance of those names is a type declaration, the plumbing that
threads them from config to the transport, a help string, or a diagnostic message.

Verified by running a full triage with all three unset: `endpoint: null`,
`guardrail: null`, exit 0. And `preflight` now says so out loud rather than leaving you to
infer it:

```
region:   us-east-1
endpoint: (SDK default: bedrock-runtime.us-east-1.amazonaws.com)
model:    us.amazon.ergo-1.0
guardrail: disabled (triage.guardrail.enabled is false - no guardrail id or version is needed)
model caps: forcedToolChoice=true images=true
caller:   instance profile / role chain
```

### When you would turn the guardrail on

A Bedrock Guardrail is a separate AWS resource that filters prompts and responses. You do
not need one to call the model. It is worth creating if your security team wants a
belt-and-braces PII filter on top of this pipeline's own redaction — the scan layer already
redacts before anything is written to disk or sent, so a guardrail is defence in depth
rather than the primary control. To enable it: create the guardrail in the Bedrock console,
set `triage.guardrail.enabled: true`, and supply the two environment variables. The code
will refuse to start if you enable it without them, rather than silently running
unguarded.

### Why `AWS_REGION` is still required with a geo or global profile

A cross-Region inference profile changes **where inference is served**, not **where you
call**. The SDK still needs a region to build the endpoint hostname it dials and to compute
the SigV4 signing scope; without one it throws before any request is made. Both of AWS's
own code samples pass a region alongside a `global.` model id.

So with your server in `us-east-1`: keep `AWS_REGION=us-east-1`. That is also the region
that must appear in your inference profile ARN if you use the ARN form — a mismatch
produces `ResourceNotFoundException`, which `preflight` names explicitly.

---

## 1. The endpoint — start here, because the answer is often "nothing"

If your `bedrock-runtime` interface VPC endpoint has **private DNS enabled**, then
`bedrock-runtime.<region>.amazonaws.com` already resolves to the endpoint's private
addresses inside your VPC, and the SDK reaches it with no configuration. AWS's own wording
is "No code changes needed."

**Private DNS is on by default** when you create the endpoint in the console — the
PrivateLink guide says *"Enable DNS name is already selected. We recommend that you keep
the default."*

So:

| Your situation | `A11Y_BEDROCK_ENDPOINT` |
|---|---|
| Interface endpoint exists, private DNS enabled | **leave unset** |
| Interface endpoint exists, private DNS disabled | `https://vpce-<id>.bedrock-runtime.<region>.vpce.amazonaws.com` |
| No interface endpoint, agents have NAT egress | **leave unset** |
| No interface endpoint, no NAT egress | create one, then leave unset |

Setting it to the *public* hostname is a no-op that merely looks like it is doing
something. My earlier Jenkins snippet did exactly that and the comment claimed otherwise;
it is fixed now.

### Let the agent answer it, not the console

What matters is what resolves on the Jenkins agent, which the console cannot tell you. Run
this on an agent:

```bash
nslookup bedrock-runtime.us-east-1.amazonaws.com
```

- Private address (`10.x`, `172.16–31.x`, `192.168.x`, `100.64–127.x`) → private DNS is
  working. Leave `A11Y_BEDROCK_ENDPOINT` unset.
- Public address → you are going out to the internet. Fine with NAT egress; otherwise you
  need the endpoint.
- `NXDOMAIN` / no answer → no route and no private DNS.

`a11y-triage preflight` does this for you and says which case you are in:

```
region:   us-east-1
endpoint: (SDK default: bedrock-runtime.us-east-1.amazonaws.com)
caller:   instance profile / role chain
dns:      bedrock-runtime.us-east-1.amazonaws.com -> 10.0.3.44, 10.0.4.17
routing:  private addresses only - traffic stays inside the VPC via private DNS
```

### Console: check whether the endpoint exists

**VPC → Endpoints**, filter by service name `bedrock-runtime`.

- Look for `com.amazonaws.<your-region>.bedrock-runtime`. Bedrock publishes several
  separate endpoint services and only this one carries `InvokeModel` / `Converse`:

  | Service suffix | Covers |
  |---|---|
  | `bedrock-runtime` | **runtime API — this is the one you need** |
  | `bedrock` | control plane (listing models, model access) |
  | `bedrock-agent` / `bedrock-agent-runtime` | Agents |
  | `bedrock-runtime-fips` | FIPS 140 validated runtime endpoint |

- Open it and check **Private DNS names enabled** on the Details tab. If No, copy the
  endpoint ID (`vpce-…`) and build the URL from the template above.

### FIPS — worth raising with your security team

There is a `com.amazonaws.<region>.bedrock-runtime-fips` service, available in `us-east-1`,
`us-east-2`, `us-west-2`, `ca-central-1`, `us-gov-east-1` and `us-gov-west-1`. A federal
agency may be *required* to use FIPS-validated endpoints for this traffic. If so, create
the endpoint from the FIPS service name, or set `A11Y_BEDROCK_ENDPOINT` to the FIPS
regional hostname. Ask before assuming the standard endpoint is acceptable — it is much
cheaper to answer now than during an ATO review.

### If you need to create the endpoint

**VPC → Endpoints → Create endpoint** → AWS services → search `bedrock-runtime` → pick
your VPC and the subnets your Jenkins agents run in → keep **Enable DNS name** selected →
attach a security group that **allows inbound TCP 443 from the agents' security group**.

Three things that make a correctly created endpoint still not work:

1. The VPC needs **DNS hostnames** and **DNS resolution** both enabled, or private DNS
   silently does nothing. (VPC → your VPC → Actions → Edit VPC settings.)
2. The endpoint's security group must allow 443 **inbound** from the agents. People
   routinely attach the default group, which does not.
3. Network ACLs on the agent subnets must allow traffic to the endpoint's interfaces.

---

## 2. The model id

**Bedrock console → Model catalog** (or **Model access** in older layouts) → confirm the
model you want shows as *Access granted* for your region. Request access if not; it is not
automatic.

Then copy an identifier. Two kinds work, and the second is better:

- A **model id**, from the model's page or its API request sample.
- A **cross-region inference profile**, from **Bedrock → Cross-region inference**. Copy
  either the profile ID or its ARN
  (`arn:aws:bedrock:<region>:<account>:inference-profile/<id>`).

Prefer the inference profile. It spreads calls across regions, which absorbs the
throttling a parallel triage run will otherwise hit, and it needs no code change to move.

```groovy
A11Y_BEDROCK_MODEL_ID = 'arn:aws:bedrock:us-east-1:123456789012:inference-profile/<id>'
```

Nothing in this codebase defaults the model. It is recorded in every verdict and in the
evidence pack, so it has to be a deliberate choice someone signs off. If the profile's
region does not match `AWS_REGION`, you get `ResourceNotFoundException`; `preflight` names
that case explicitly.

---

## 2b. If you are using Amazon Ergo

Ergo is newer than my training data, so this is from the AWS docs, not memory. Three
things about it change your configuration.

**You must use an inference profile.** The model card says *"In-Region inference is not
supported"*, so `amazon.ergo-1.0` on its own will not work. Your two options:

| Profile ID | Routing |
|---|---|
| `us.amazon.ergo-1.0` | US geo — *"requests to an inference profile tied to a geography ... stay within that geography"* |
| `global.amazon.ergo-1.0` | worldwide — *"can route requests to any Region where the model is enabled, including Regions in the EU and Asia Pacific"* |

**Use the `us.` profile, not `global.`** As a federal agency you are sending page markup to
this model. AWS's own guidance: *"Organizations with data residency or compliance
requirements should assess whether Global cross-Region inference fits their compliance
framework, since requests may be processed in other supported AWS commercial Regions."*
The geo page is blunter: the geo option *"is ideal for organizations with data residency
requirements and compliance regulations."*

Even with the `us.` profile, note that *"your input prompts and output results might move
outside of your source Region during cross-Region inference"* — within the US geo, which
is normally what residency rules require, but worth having in writing before an ATO review.

The two AWS sources disagree on which US regions the geo profile routes among (the model
card shows `us-east-2` only; the launch announcement lists four US regions). It does not
change your configuration, but do not treat either list as authoritative.

**Ergo is TEXT-ONLY.** The model card lists input modalities as "Text" only. This pipeline
attaches PNG crops for visual rules, so set:

```json
"supportsImages": false
```

in the `triage` block of `a11y/config.json`. Leave it `true` and the transport detects the
rejection and retries text-only anyway, but you pay a wasted round trip per visual finding.

The consequence is real and worth stating to your program office: **contrast and
target-size findings will be escalated to `NEEDS_HUMAN` rather than decided.** The rubric
forbids dismissing a visual finding the model could not see, so Ergo cannot clear the
highest-volume rule in the set. If triaging contrast matters, use a vision-capable model
for that and keep Ergo for the structural rules, or accept a larger review queue.

**Forced `toolChoice` is unverified for Ergo.** The model card lists "Client-side tool use"
and "Structured outputs" as supported but says nothing about `toolChoice`. This pipeline
forces a specific tool to guarantee structured output. If Ergo rejects that, the transport
relaxes to `toolChoice: {any: {}}` automatically — with one tool defined the practical
difference is nil. `preflight` now probes both capabilities and tells you which to declare:

```
== Capability probe
  forced toolChoice:  supported
  image input:        REJECTED (ValidationException) - this is a TEXT-ONLY model
```

## 3. IAM on the agent role

**IAM → Roles →** the role in your Jenkins agents' instance profile → add an inline policy:

```json
{
  "Version": "2012-10-17",
  "Statement": [{
    "Sid": "Aide508TriageInvoke",
    "Effect": "Allow",
    "Action": ["bedrock:InvokeModel", "bedrock:Converse"],
    "Resource": [
      "arn:aws:bedrock:us-east-1:123456789012:inference-profile/<id>",
      "arn:aws:bedrock:us-east-1::foundation-model/<model-id>"
    ]
  }]
}
```

Both ARNs: calling through an inference profile also requires permission on the underlying
foundation model it routes to. Granting only the profile produces an `AccessDeniedException`
that reads as if the profile itself were denied.

Do **not** add AWS keys to the Jenkins credential store for this. `preflight` prints
`caller: STATIC KEYS PRESENT IN ENV` and warns if it finds any.

---

## 4. Verify

```bash
export AWS_REGION=us-east-1
export A11Y_BEDROCK_MODEL_ID='<your profile ARN or model id>'
node dist/a11y-triage/cli.js preflight
```

One real 16-token Converse call. On success you get the latency, the token counts and the
model's reply. On failure you get a four-item checklist — endpoint reachability, IAM
actions, model access, profile region — rather than an SDK stack trace.

## Sources

- [Use interface VPC endpoints (AWS PrivateLink) with Amazon Bedrock](https://docs.aws.amazon.com/bedrock/latest/userguide/vpc-interface-endpoints.html)
- [Access an AWS service using an interface VPC endpoint](https://docs.aws.amazon.com/vpc/latest/privatelink/create-interface-endpoint.html)
