// AIDE-508 - CHILD JOB additions
//
// Paste these into the child pipeline script that your parent job generates per cucumber
// tag. The child does NOT call Bedrock and does NOT triage; it only writes raw scan
// artifacts into the parent build's folder on EFS. That keeps the ephemeral node's job
// cheap, keeps model spend out of N parallel nodes, and means a node torn down early
// loses nothing but its own shard.
//
// Assumption, stated so it is easy to correct: the parent passes its own build number (or
// the absolute build directory) down to each child. You said children already write into
// the parent's build id folder, so whichever mechanism does that today is the one to reuse
// for PARENT_BUILD_DIR below.

// ---------------------------------------------------------------------------
// 1. Parameters the parent already passes, plus one new one if you pass the number
//    rather than the path.
// ---------------------------------------------------------------------------
properties([
  parameters([
    string(name: 'PARENT_BUILD_NUMBER', defaultValue: '', description: 'Parent build number; child artifacts land under this build'),
    string(name: 'CUCUMBER_TAG',        defaultValue: '', description: 'The single tag this child executes, e.g. @login'),
    string(name: 'TEST_ENV',            defaultValue: '', description: 'Environment selected in the parent job'),
    string(name: 'REGRESSION_TYPE',     defaultValue: '', description: 'smoke | regression'),
  ])
])

// ---------------------------------------------------------------------------
// 2. Environment. The only thing the scan layer needs is A11Y_OUT_DIR.
// ---------------------------------------------------------------------------
def EFS_JOBS   = '/jenkins-efs/aws-backup-restore_2024-12-04T20-26-55-476763583Z/jenkins/jobs'
def PARENT_JOB = 'epsi-portal-playwright-automation-pipelin'

environment {
  PARENT_BUILD_DIR = "${EFS_JOBS}/${PARENT_JOB}/builds/${params.PARENT_BUILD_NUMBER}"

  // Sibling of cucumber-html-reports in the same build folder.
  A11Y_OUT_DIR      = "${PARENT_BUILD_DIR}/a11y"

  // Identifies this shard in every artifact, so a missing child is visible downstream.
  A11Y_SHARD_ID     = "${params.CUCUMBER_TAG}"
  A11Y_BUILD_NUMBER = "${params.PARENT_BUILD_NUMBER}"

  // WHICH scenarios are candidates. For a regression run you want every scenario to be a
  // candidate, because coverage is page-shaped, not scenario-shaped.
  A11Y_MODE         = "${params.REGRESSION_TYPE == 'regression' ? 'all' : 'tagged'}"

  // WHETHER candidates are deduplicated. 'page' means each page+viewport+theme is scanned
  // once per parent build, whichever child gets there first - the claim ledger lives in
  // PARENT_BUILD_DIR, so it is shared across every node in this build.
  // Set to 'none' only for targeted debugging of a single tag.
  A11Y_DEDUPE       = 'page'

  // off | warn | strict. Keep this at 'off' or 'warn' for the whole rollout: the gate is
  // Phase 5 and belongs in the parent job, not inside a browser test.
  A11Y_STEP_ASSERT  = 'warn'

  TEST_ENV          = "${params.TEST_ENV}"
  REGRESSION_TYPE   = "${params.REGRESSION_TYPE}"
}

// ---------------------------------------------------------------------------
// 3. Stages. The child does ONE new thing: make sure the artifact folders exist on EFS
//    before cucumber runs. It deliberately does not build or invoke the triage package -
//    the ruleset is identical for every child, so validating it N times in parallel would
//    be pointless work, and it would force every ephemeral node to build the package or
//    rely on a committed dist/. The parent validates it once, before the fan-out.
// ---------------------------------------------------------------------------
stage('Run tests') {
  steps {
    sh '''
      set -eu
      mkdir -p "$A11Y_OUT_DIR/scans" "$A11Y_OUT_DIR/screenshots" "$A11Y_OUT_DIR/shards" \
               "$A11Y_OUT_DIR/coverage/claims" "$A11Y_OUT_DIR/coverage/skips"

      # your existing cucumber invocation, unchanged apart from the tag it already receives
      npx cucumber-js --tags "$CUCUMBER_TAG" --format json:cucumber-report.json
    '''
  }
  post {
    always {
      // The node is about to be removed. The scan artifacts are already on EFS because
      // A11Y_OUT_DIR points there, but archive a copy of the shard manifest so a failed
      // child is still traceable from the Jenkins UI.
      sh '''
        set +e
        cp -r "$A11Y_OUT_DIR/shards" ./a11y-shards 2>/dev/null
        echo "a11y scans written by shard $A11Y_SHARD_ID:"
        ls -1 "$A11Y_OUT_DIR/scans" 2>/dev/null | wc -l
        echo "pages claimed across this build so far:"
        ls -1 "$A11Y_OUT_DIR/coverage/claims" 2>/dev/null | wc -l
      '''
      archiveArtifacts artifacts: 'a11y-shards/**', allowEmptyArchive: true
    }
  }
}

// ---------------------------------------------------------------------------
// 4. If you prefer not to rely on hook registration order
// ---------------------------------------------------------------------------
// The a11y teardown scan must run while the page is still open. Cucumber runs After hooks
// in REVERSE registration order, so a11yHooks must be required AFTER your browser hooks:
//
//   require: [
//     'dist/src/support/hooks/browserHooks.js',
//     'dist/src/support/a11y/hooks/a11yHooks.js',
//     'dist/src/stepDefinitions/**/*.js'
//   ]
//
// If that ordering is fragile in your config, delete a11yHooks.ts and instead call
// `await a11yAutoScan()` as the first statement of your existing After hook. Both routes
// are supported and the explicit call cannot be broken by a glob.
