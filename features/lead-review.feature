Feature: Operators review leads as real or not real and clean up the ones that are not
  Every prospect carries custom.lead_review, an object with a status of unreviewed, accepted or
  rejected, plus who decided and when. A prospect with no lead_review is unreviewed. Rejecting a
  lead archives it: it moves to the closed stage and its follow-up is cleared, and the stage it
  came from is kept so that the rejection can be undone. Only a rejected lead can be deleted
  forever. The Caducus lead alert skips rejected leads and reads the same stored shape.
  All examples use made-up values.

  Scenario: A lead with no review recorded needs review
    Given a prospect with no lead_review
    Then its review state is unreviewed

  Scenario: Accepting a lead records who and when
    Given an unreviewed prospect
    When an operator accepts it
    Then custom.lead_review has status accepted, the operator and the time
    And its stage and follow-up are unchanged

  Scenario: Rejecting a lead archives it and clears its follow-up
    Given an active prospect with a follow-up date
    When an operator rejects it
    Then custom.lead_review has status rejected, the operator and the time
    And the prospect moves to the closed stage and its follow-up is cleared
    And the stage it came from is kept

  Scenario: Undoing a rejection restores the lead
    Given a rejected prospect
    When an operator marks it unreviewed again
    Then the prospect returns to the stage it came from
    And custom.lead_review has status unreviewed

  Scenario: The leads list filters by review state with counts
    Given prospects that are unreviewed, accepted and rejected
    Then the filters All, Needs review, Accepted and Rejected each show their own prospects
    And each filter shows how many prospects it holds

  Scenario: Bulk review is one revisioned update per lead
    Given several selected leads
    When an operator rejects the selection
    Then each lead is updated once with its own revision
    And a lead that changed in the meantime is reported as a conflict and the rest still succeed

  Scenario: Select all likely spam selects only leads the spam check flagged
    Given a list with clean and likely-spam leads
    When an operator chooses select all likely spam
    Then only leads that are likely spam, labelled spam, and not yet reviewed as accepted are selected

  Scenario: Only rejected leads can be deleted forever
    Given an accepted lead, an unreviewed lead and a rejected lead
    Then only the rejected lead is offered for deletion
    And the confirmation names how many leads will be deleted
    And each deletion carries the lead's own revision
