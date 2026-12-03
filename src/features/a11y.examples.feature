@a11y
Feature: Section 508 accessibility coverage examples

  These scenarios exist to demonstrate the three usage patterns. Delete or adapt them
  once your own features carry the @a11y tag.

  # Pattern 1 - tag the feature or scenario and let the teardown hook scan it.
  # No step needed. Useful for adding coverage to an existing scenario without
  # touching its steps.
  Scenario: Landing page is scanned automatically because the feature is tagged @a11y
    Given I am on the portal landing page
    When I wait for the page to finish loading
    # the teardown hook scans here, with stateLabel 'teardown'

  # Pattern 2 - assert explicitly, with a readable page key in the report.
  Scenario: Login page conformance
    Given I am on the login page
    Then the page passes the Section 508 accessibility scan as "login"

  # Pattern 3 - several states in one scenario, each its own artifact.
  Scenario: Benefits application wizard, step by step
    Given I am on the benefits application
    When I capture an accessibility scan of the "wizard-step-1" state
    And I complete the applicant details section
    When I capture an accessibility scan of the "wizard-step-2" state
    And I open the help dialog
    When I capture an accessibility scan of the "help-dialog-open" state once "[role=dialog]" is visible

  # Scoped scan - exclude a vendor widget you do not control, and record that you did.
  Scenario: Search results excluding the embedded vendor map
    Given I search for "clinic locator"
    Then the page passes the Section 508 accessibility scan excluding "#vendor-map-frame"

  # Region scan - assert one component rather than the whole page.
  Scenario: Primary navigation only
    Given I am on the portal landing page
    Then the "nav[aria-label='Primary']" region passes the Section 508 accessibility scan
