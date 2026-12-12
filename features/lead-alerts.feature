Feature: Operators are alerted once to each new lead that looks real
  A demo or contact inquiry that creates a new prospect asks the Caducus lead-alert Lambda to
  send one operator notification. The request is made after the lead is safely filed, and a
  failed or slow request never changes the visitor's reply or the filing result. The request
  carries a name, a company, a short excerpt, the spam verdict and a link, never an email address.
  All examples use made-up values and @example.com addresses only.

  Scenario: A clean new demo lead raises a warning alert
    Given an intake service with a lead notifier
    When a visitor files a demo inquiry that scores clean and creates a new prospect
    Then the notifier receives one alert with severity "warning" and the spam verdict "clean"
    And the alert links to the new prospect and carries no email address

  Scenario: An uncertain new lead raises a lower-severity needs-review alert
    Given an intake service with a lead notifier
    When a visitor files an inquiry that scores uncertain and creates a new prospect
    Then the notifier receives one alert with severity "info" and the spam verdict "uncertain"

  Scenario: Likely spam and unscored leads raise no alert
    Given an intake service with a lead notifier
    When a visitor files an inquiry that scores likely_spam or unscored
    Then the notifier receives nothing

  Scenario: A replay of the same submission alerts once
    Given a lead already filed and alerted
    When the same receipt is submitted again
    Then the notifier is not called again

  Scenario: A later message from an existing prospect raises no alert
    Given an existing prospect with an earlier inquiry
    When the same person files another inquiry
    Then the notifier receives nothing

  Scenario: A failing or hanging notifier never blocks filing
    Given a lead notifier that throws or never answers
    When a visitor files a clean demo inquiry
    Then the prospect is filed and the visitor receives the normal success reply

  Scenario: A rejected lead raises no alert
    Given a prospect whose custom.lead_review is rejected
    When the alert decision is made
    Then no alert is sent

  Scenario: The Lambda validates the request against the Caducus event contract
    Given a lead alert request for a clean lead
    When the Lambda handles it
    Then one "Notification Requested" event of kind "lead.new" and source "anthus.prospectus" is put on the event bus
    And its event id is derived from the inquiry id so a retry is the same event

  Scenario: A refused or failed alert is kept for an operator and raises an alarm
    Given a lead alert request the Lambda refuses or cannot publish
    When the Lambda handles it
    Then the invocation fails so the original request lands in the lead alert failure queue
    And nothing is put on the event bus
    And an alarm is raised for the failed invocation and for the queued request

  Scenario: A published alert logs its event id and nothing about the person
    Given a lead alert request for a clean lead
    When the Lambda publishes the event
    Then one log line carries the event id
    And no log line carries the name, company or message
