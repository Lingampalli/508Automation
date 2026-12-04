// AIDE-508 - PARENT JOB additions
//
// The parent waits for its children, then triages everything once. This is where Bedrock
// is called, where suppressions are applied, and where the review page is published.
//
// Why here and not in the children: the same component failing on eight pages arrives as
// eight nodes with one fingerprint. Triaging in the parent means one model call for that
// finding instead of eight, one coherent review queue instead of N partial ones, and one
// audit chain per build.

def EFS_JOBS    = '/jenkins-efs/aws-backup-restore_2024-12-04T20-26-55-476763583Z/jenkins/jobs'
def PARENT_JOB  = 'epsi-portal-playwright-automation-pipelin'

// The verdict cache MUST live outside any build folder, or build rotation deletes it and
// every run pays the model again for findings that have not changed.
def A11Y_CACHE  = '/jenkins-efs/a11y-cache'

environment {
  BUILD_DIR            = "${EFS_JOBS}/${PARENT_JOB}/builds/${env.BUILD_NUMBER}"
  A11Y_OUT_DIR         = "${BUILD_DIR}/a11y"
  A11Y_CACHE_DIR       = "${A11Y_CACHE}"
  A11Y_BUILD_NUMBER    = "${env.BUILD_NUMBER}"

  AWS_REGION             = 'us-east-1'

  // A11Y_BEDROCK_ENDPOINT is deliberately NOT set here.
  //
  // If your bedrock-runtime VPC interface endpoint has "Private DNS names enabled" - the
  // default when you create one in the console - then bedrock-runtime.<region>.amazonaws.com
  // already resolves to the endpoint's private IPs inside the VPC, and the SDK reaches it
  // with no configuration at all. Setting this variable to the public hostname would be a
  // no-op that merely looks like it is doing something.
  //
  // Set it ONLY when private DNS is disabled on the endpoint, in which case it must be the
  // endpoint-specific DNS name, not the public one:
  //   A11Y_BEDROCK_ENDPOINT = 'https://vpce-0abc123def-xyz.bedrock-runtime.us-east-1.vpce.amazonaws.com'
  //
  // `a11y-triage preflight` resolves the hostname and tells you which case you are in.

  // Deliberately NOT defaulted anywhere in code: the model identity is recorded in every
  // verdict and in the evidence pack, so it has to be a conscious choice that someone
  // signs off. Set this to your model id or, preferably, a cross-region inference
  // profile ARN.
  A11Y_BEDROCK_MODEL_ID  = ''   // <-- set me

  TEST_ENV               = "${params.ENVIRONMENT}"
  REGRESSION_TYPE        = "${params.REGRESSION_TYPE}"
}

// ---------------------------------------------------------------------------
// One package, one build. The triage CLI compiles into the same dist/ as the rest of the
// framework, so if your pipeline already runs npm ci and tsc you may not need this stage
// at all - just make sure it has run before the stages below.
// ---------------------------------------------------------------------------
stage('Build') {
  steps {
    sh '''
      set -eu
      npm ci --no-audit --no-fund
      npm run build
    '''
  }
}

// ---------------------------------------------------------------------------
// Validate the config ONCE, before any node is spun up. The ruleset is identical for
// every child, so this belongs here rather than being repeated N times in parallel.
// Fails fast if someone disabled an axe rule without a reason and an approver, or wrote
// an unapprovable suppression.
// ---------------------------------------------------------------------------
stage('Validate accessibility config') {
  steps {
    sh '''
      set -eu
      node dist/a11y-triage/cli.js validate-ruleset       --repo-root "$WORKSPACE"
      node dist/a11y-triage/cli.js validate-suppressions  --repo-root "$WORKSPACE"
    '''
  }
}

// ---------------------------------------------------------------------------
// Prove Bedrock is reachable BEFORE the suite runs, so a permissions problem shows up in
// thirty seconds rather than after a forty-minute regression.
// ---------------------------------------------------------------------------
stage('Bedrock preflight') {
  steps {
    sh 'node dist/a11y-triage/cli.js preflight --repo-root "$WORKSPACE"'
  }
}

// ---------------------------------------------------------------------------
// Your existing child-job fan-out. The only addition is passing the parent build number
// down so children write into this build's folder, and counting the shards so the triage
// stage can tell you if one went missing.
// ---------------------------------------------------------------------------
stage('Run child jobs') {
  steps {
    script {
      def tags = params.REGRESSION_TYPE == 'smoke' ? SMOKE_TAGS : REGRESSION_TAGS
      env.A11Y_EXPECTED_SHARDS = "${tags.size()}"

      def branches = [:]
      tags.each { tag ->
        branches["a11y-${tag}"] = {
          build job: 'epsi-portal-playwright-child',
                wait: true,
                propagate: false,   // one red shard must not lose the others' artifacts
                parameters: [
                  string(name: 'PARENT_BUILD_NUMBER', value: env.BUILD_NUMBER),
                  string(name: 'CUCUMBER_TAG',        value: tag),
                  string(name: 'TEST_ENV',            value: params.ENVIRONMENT),
                  string(name: 'REGRESSION_TYPE',     value: params.REGRESSION_TYPE)
                ]
        }
      }
      parallel branches
    }
  }
}

// ---------------------------------------------------------------------------
// Triage. Separate from the scan stage so it can be re-run against stored artifacts
// without re-driving a single browser.
// ---------------------------------------------------------------------------
stage('Accessibility triage') {
  steps {
    sh '''
      set -eu
      node dist/a11y-triage/cli.js run \
        --repo-root "$WORKSPACE" \
        --out "$A11Y_OUT_DIR" \
        --cache "$A11Y_CACHE_DIR" \
        --expected-shards "$A11Y_EXPECTED_SHARDS"
    '''
  }
}

stage('Verify audit chain') {
  steps {
    // A broken chain means the log was edited after it was written. That is a finding in
    // its own right and should never be shrugged off.
    sh 'node dist/a11y-triage/cli.js verify-audit --repo-root "$WORKSPACE" --out "$A11Y_OUT_DIR"'
  }
}

// ---------------------------------------------------------------------------
// Publish. review.html is self-contained and needs no JavaScript, so the HTML Publisher
// plugin's CSP restrictions do not break it.
// ---------------------------------------------------------------------------
stage('Publish accessibility review') {
  steps {
    publishHTML(target: [
      reportDir            : "${env.A11Y_OUT_DIR}",
      reportFiles          : 'review.html',
      reportName           : 'AIDE-508 Accessibility Review',
      keepAll              : true,
      alwaysLinkToLastBuild: true,
      allowMissing         : true
    ])

    script {
      def s = readJSON file: "${env.A11Y_OUT_DIR}/triage-summary.json"
      def open = s.bySeverityOpen.collect { k, v -> "${v} ${k}" }.join(', ') ?: 'none'
      def cov = s.pageCoverage?.enabled
        ? "${s.pageCoverage.pagesCovered} page(s) covered, ${s.pageCoverage.repeatVisitsSkipped} repeat visit(s) deduped"
        : 'page dedupe off'
      currentBuild.description = (currentBuild.description ?: '') +
        "\\nA11Y: ${s.uniqueFindings} finding(s), open: ${open}, review queue: ${s.reviewQueueSize}" +
        "\\nCoverage: ${cov}" +
        "\\nGate preview: ${s.gatePreview.wouldFail ? 'WOULD FAIL - ' + s.gatePreview.reasons.join('; ') : 'would pass'}"

      // Phase 3 reports and does not block. Phase 5 replaces this with a real gate by
      // adding --fail-on-gate above and letting a non-zero exit fail the stage.
      if (s.gatePreview.wouldFail) {
        echo "Accessibility gate preview would FAIL once Phase 5 lands: ${s.gatePreview.reasons.join('; ')}"
      }
      if (s.pageCoverage?.pagesClaimedButNotScanned > 0) {
        // A page was claimed by a worker that then died, so this build has NO evidence for
        // it. Surface it rather than letting a clean report imply coverage.
        unstable "${s.pageCoverage.pagesClaimedButNotScanned} page state(s) have no accessibility evidence in this build; see page-coverage.json"
      }
      if (s.suppressions.invalid > 0) {
        error "${s.suppressions.invalid} suppression(s) in a11y/suppressions.yaml are invalid and had no effect."
      }
    }
  }
}

// ---------------------------------------------------------------------------
// IAM policy the agent instance profile needs. Scope it to the exact model or inference
// profile; no static keys anywhere on this path.
// ---------------------------------------------------------------------------
/*
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "A11yTriageInvoke",
      "Effect": "Allow",
      "Action": ["bedrock:InvokeModel", "bedrock:Converse"],
      "Resource": [
        "arn:aws:bedrock:us-east-1:<account>:inference-profile/<profile-id>",
        "arn:aws:bedrock:us-east-1::foundation-model/<model-id>"
      ]
    }
  ]
}
*/
