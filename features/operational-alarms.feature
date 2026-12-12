Feature: Operators are emailed when intake or the API fails
  Public intake answers the visitor even when filing is deferred, so a broken intake looks
  like a quiet week. Alarms notify one operations topic, which sends mail to an address kept
  outside the repository. The watchdog does not depend on Caducus.

  Scenario: No alarm resources exist while the flag is disabled
    Given the operational alarms flag has enabled false
    When the backend template is synthesized
    Then the template is identical to one synthesized without alarm options

  Scenario: The flag needs a recorded approval
    Given the operational alarms flag has enabled true and an empty approval
    When the backend is configured
    Then configuration fails and names the missing approval

  Scenario: No email address is stored in the repository or the template
    Given the operational alarms flag is enabled in a test
    When the backend template is synthesized
    Then the email subscription endpoint is an SSM dynamic reference to the configured parameter name
    And the template contains no email address

  Scenario: Notifications go to one SSL-only topic
    Given the operational alarms flag is enabled in a test
    When the backend template is synthesized
    Then the template has the topic "prospectus-operations" whose policy denies requests without SSL
    And it has exactly one subscription, with protocol email

  Scenario: Function errors alarm
    Given the operational alarms flag is enabled in a test
    Then "prospectus-api-errors" and "prospectus-intake-errors" alarm on a Lambda Errors sum of at least 1 over 5 minutes

  Scenario: Function throttles alarm
    Given the operational alarms flag is enabled in a test
    Then "prospectus-api-throttles" and "prospectus-intake-throttles" alarm on a Lambda Throttles sum of at least 1 over 5 minutes

  Scenario: Slow intake alarms
    Given the operational alarms flag is enabled in a test
    Then "prospectus-intake-slow" alarms on intake Duration p99 of at least 45000 ms in 2 of 3 five-minute periods

  Scenario: Server errors from either HTTP API alarm
    Given the operational alarms flag is enabled in a test
    Then "prospectus-crm-api-5xx" and "prospectus-intake-api-5xx" alarm on a 5xx sum of at least 5 over 5 minutes

  Scenario: Deferred or failed filing alarms
    Given the operational alarms flag is enabled in a test
    Then a metric filter on the intake log group counts the events intake_deferred, review_deferred, ledger_unavailable, inbox_unavailable, inbox_mark_failed and local_capacity as Prospectus/Intake DeferredOrFailed
    And "prospectus-intake-deferred" alarms on a sum of at least 1

  Scenario: A failed lead alert alarms
    Given the operational alarms flag is enabled in a test
    Then a metric filter counts the event lead_alert_failed as Prospectus/Intake LeadAlertFailed
    And "prospectus-lead-alert-not-sent" alarms on a sum of at least 1

  Scenario: Every alarm notifies and recovers through the topic
    Given the operational alarms flag is enabled in a test
    Then every new alarm and the usage dead-letter alarms use the topic as alarm action and as OK action
    And missing data is treated as not breaching

  Scenario: No runtime permission changes
    Given the operational alarms flag is enabled in a test
    Then no new Lambda function exists and no existing runtime role gains a statement
