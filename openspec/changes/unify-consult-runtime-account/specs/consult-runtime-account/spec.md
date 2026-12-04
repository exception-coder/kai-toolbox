## ADDED Requirements

### Requirement: One server-owned consultation account policy
The server SHALL validate and version the existing administrator-owned default account before saving, audit changes without credentials, and resolve that policy immediately before every consultation turn executes. Ordinary users SHALL NOT modify it. Other tools SHALL remain unaffected.

#### Scenario: An ordinary consultation user opens the workspace
- **WHEN** an authenticated user without the administrator role opens business consultation
- **THEN** the workspace uses the configured default, omits global configuration controls and account discovery, and the server rejects direct requests to list available account directories, read the policy audit or save policy

#### Scenario: A stale browser follows up after an account change
- **WHEN** the administrator changes account A to validated B and an existing consultation sends another question without refreshing
- **THEN** its next execution uses B and the current policy version, while an already running A turn finishes with A

#### Scenario: An administrator updates the global model configuration
- **WHEN** the administrator saves the model, reasoning effort and speed in consultation settings
- **THEN** the server freezes those settings on the next web consultation turn for every user, including existing consultations, and an active turn keeps its original settings

#### Scenario: The owner opens the personal account drawer
- **WHEN** the owner opens 「我的系统账号」
- **THEN** the drawer manages the existing personal binding without changing the message layout, and closing the drawer returns focus to its trigger

### Requirement: Durable and authorized context continuation
The platform SHALL preserve consultation identity, ownership, saved history and file authorization independently of AI login. A new account SHALL use a new native thread and authorized persisted context, with paged access to long raw evidence and explicit gaps.

#### Scenario: Switching back to a previous account
- **WHEN** a consultation switches A to B and later back to A
- **THEN** A receives the intervening persisted context without restoring an outdated native thread or losing the B segment

#### Scenario: Reopening questions with uploaded screenshots
- **WHEN** the owner refreshes an active consultation or opens an archive containing an uploaded image
- **THEN** the original question shows its thumbnail and opens its full image through the existing authorized session file endpoint
- **AND** separate turns with identically named images keep their own references. A refresh that omits attachment metadata preserves the reference when the original turn is identifiable. An unavailable reference must never resolve to another question's file

### Requirement: Recoverable and idempotent admission
The platform SHALL serialize account handoff and persist request identity and execution state. It SHALL NOT replay an ambiguously sent question, silently fall back to an old account, or allow an archived or unauthorized consultation to execute.

#### Scenario: Account validation or context preparation fails
- **WHEN** B is unavailable or context cannot be prepared
- **THEN** the original binding, history and draft remain recoverable and the failure is explicit

#### Scenario: Consultation preparation exceeds the browser startup grace
- **WHEN** the server is validating the account or preparing history before admitting a model turn
- **THEN** Runtime reports the explicit preparing phase, blocks sends and reloads, and does not claim the model is already active or that the question has stopped
- **AND** preparation is cleared on admission, rejection or failure for manual and queued sends

#### Scenario: A terminal snapshot arrives before the browser receives the answer
- **WHEN** the current consultation appears terminal but its browser has no response
- **THEN** the browser first refreshes authorized history once for that question; while reading it shows checking, and on failure it keeps an explicit retry path
- **AND** no recovery action automatically resubmits the question or starts another model turn, and late history results cannot overwrite another consultation
