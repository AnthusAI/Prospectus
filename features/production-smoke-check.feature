Feature: Operators can check a deployed release with one command
  After a promotion an operator runs a smoke check with their own AWS credentials. It reads the
  deployed CRM and function settings, compares them with the settings committed to the repository,
  and prints one PASS or FAIL line per check with a reason code. It writes nothing unless the
  operator passes --submit, and its output never contains contact data.
  All examples use made-up values and .invalid addresses only.

  Scenario: Every read-only check passes against a healthy backend
    Given a deployed backend that matches the committed settings
    When the operator runs the smoke check
    Then every check line starts with PASS
    And the exit code is 0
    And no inquiry was submitted

  Scenario: A failing check is named in the output
    Given a deployed backend whose intake function reports a different contact mode
    When the operator runs the smoke check
    Then the line for the function settings check starts with FAIL and carries a reason code
    And the other checks still report their own results
    And the exit code is 1

  Scenario: The deployed commit is shown next to the main branch commit
    Given an Amplify job commit and a main branch commit
    When the operator runs the smoke check
    Then the commit check line shows both commit ids
    And it fails when they differ

  Scenario: Nothing is written without --submit
    Given a deployed backend that matches the committed settings
    When the operator runs the smoke check without --submit
    Then no request is sent to the intake endpoint

  Scenario: Submitting sends one labelled synthetic inquiry
    Given a deployed backend that matches the committed settings and an operator address in the environment
    When the operator runs the smoke check with --submit
    Then one inquiry named "TEST smoke check" is posted with the allowed origin
    And the check waits for the matching prospect and prints only its id
    And the output asks the operator to reject it in the Leads screen

  Scenario: Output never contains contact data
    Given any outcome of the smoke check
    Then the printed output contains no email address

  Scenario: Missing AWS credentials stop the run clearly
    Given no AWS credentials
    When the operator runs the smoke script
    Then it prints a clear message, exits with code 1 and writes nothing
