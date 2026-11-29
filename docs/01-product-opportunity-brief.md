# 01. Product Opportunity Brief: book appointments against a deal in HighLevel

**Target:** HighLevel Opportunities and Calendars. **Likely team fit:** SDE III, CRM / Opportunities (Remote India). **This fit is my inference;** confirm the owning team before pitching this.
**Status of the feature (checked 2026-11-28):** requested, marked **Planned**, not shipped.

## The problem

In HighLevel, an appointment belongs to a contact, not to a deal. A contact with three open opportunities (say a roof repair, a solar quote and a service plan) has meetings that can't be told apart, so:
- reps can't see a deal's meeting history;
- reports can't say which deals had meetings;
- the pipeline doesn't react to what happened in the meeting. A rep has to move "Meeting booked" to "Meeting held" by hand, or build a workflow per pipeline that guesses which deal was meant.

## Evidence

| Signal | Source |
|---|---|
| "Opportunities scheduling, not simply contact scheduling": **136 votes**, status **Planned** | [ideas.gohighlevel.com/opportunities/p/opportunities-scheduling-not-simply-contact-scheduling](https://ideas.gohighlevel.com/opportunities/p/opportunities-scheduling-not-simply-contact-scheduling) |
| The public create-appointment API takes a `contactId` but has no opportunity field. HighLevel validates the free slot itself | [HighLevel API docs: Create appointment](https://marketplace.gohighlevel.com/docs/ghl/calendars/create-appointment/) |
| A related request, merging duplicate opportunities (17 votes, no status), is **not** covered here | [ideas.gohighlevel.com/opportunities/p/merging-duplicate-leadsopportunities](https://ideas.gohighlevel.com/opportunities/p/merging-duplicate-leadsopportunities) |

What is *not* evidence: I don't know how many accounts run several open deals per contact. The impact below is reasoned, not measured.

## Proposed feature

```
Book for deal ─► appointment on the deal's contact ─► deal moves to "Meeting booked" ─► note on the contact
                                                                    │
HighLevel marks showed / no-show / cancelled ─► signed webhook, or reconciliation if it was missed
                                                                    ▼
                                         deal moves by rule (forward only), and the deal's timeline updates
```

1. **Book from the deal:** pick a calendar and time. The deal's contact is used automatically, and the appointment and note carry a reference to the deal.
2. **Deal timeline:** every meeting for the deal, with its current HighLevel status.
3. **Stage rules per pipeline:** booked, confirmed, showed, no-show and cancelled each map to a stage. **Forward-only** by default, so a late or out-of-order event never drags a deal backwards.
4. **Reliable outcomes:** webhooks are verified, deduplicated and ordered. Periodic reconciliation catches any that were missed.

## Why HighLevel should care

- **Pipeline accuracy without manual updates,** which is what the pipeline view exists for.
- **Per-deal reporting:** meetings per deal, show rate per pipeline.
- **The hard parts are backend:** booking against a remote calendar without double-booking, surviving lost responses, and turning unordered, duplicated webhooks into correct state.

## What this add-on can and cannot do

- **It works through the public API:** appointments, opportunities, pipelines and notes.
- **The deal link lives in this add-on.** HighLevel's own appointment view still shows only the contact. A native implementation would add the opportunity id to the appointment itself.
- **Webhook delivery** requires a HighLevel Marketplace app. Without one, reconciliation alone keeps outcomes current, with a delay of `RECONCILE_MINUTES`.
