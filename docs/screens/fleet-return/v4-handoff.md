# V4: ask only when the owner changes the outcome

For a returning founder, a failed job is not itself a decision. Show who took over and what happens next. Reserve the form for a missing rule that only the founder can set. Keep Visit 1 and its directly linked artifact.

In `mockup-v4.html`, choose **Visit 2**, then **Demo case**. The selector switches fictional snapshots; it is not a proposed Fleet preference. Reload to clear the sample answer.

| Case | What appears | Evidence / boundary |
|---|---|---|
| Reassigned review (default) | Quiet factual update; no call to action | First reviewer failed at 13:25, retry assigned at 13:26, replacement accepted at 13:27. Booking review comes next; acceptance is not approval. |
| Owner decision | One question about who can approve a quote; no preselection. Two choices or a visible custom rule. | Only the owner can authorize who may commit the project to the quoted cost. Selecting or typing alone does not submit. |
| Empty submission | Explain how to answer; return focus to the choices | No state change and no navigation. |
| Answer submitted | Replace the form with the exact rule and “Booking review resumed” | The answer survives switching demo cases during this page session. No chat, persistent storage, network write or real review. |
| Provider outage | Booking test blocked; next retry at 13:45 | The provider, not the owner, can restore service. The retry is not evidence that recovery happened. |

New: the requested **inline owner decision in the project brief**, based on the existing question-with-options-and-text pattern. The demo treats a typed rule as an alternative to a preset. Real implementation would need an authorized answer on the originating work item and evidence that review resumed; recording the answer alone must not trigger the resumed wording. No implementation approved or performed.
