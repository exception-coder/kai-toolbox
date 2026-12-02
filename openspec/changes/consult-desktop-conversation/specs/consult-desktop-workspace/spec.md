## ADDED Requirements

### Requirement: Desktop consultation opens the latest owned conversation
The system SHALL open the latest owned consultation on desktop, preserve archived read-only state, and expose new, history and graph actions without requiring graph selection.

#### Scenario: Administrator returns to consultation
- **WHEN** an administrator opens the desktop consultation workspace
- **THEN** only that administrator's latest consultation is restored, while the existing administrative history list remains available

### Requirement: New drafts preserve existing conversations
The system SHALL preserve the original consultation and its follow-up draft while preparing an independent new question.

#### Scenario: User returns from a new draft
- **WHEN** a user opens a new draft and returns to the current consultation
- **THEN** no original consultation is archived or cancelled and its draft is retained

### Requirement: Previous-day sessions offer nonblocking continuation
The system SHALL use Asia/Shanghai calendar dates to recommend new sessions for previous-day consultations, allowing the user to continue unchanged or create a new session with a source reference.

#### Scenario: Continuation starts with bounded context
- **WHEN** the owner explicitly sends a new question using continuation
- **THEN** the service creates a separate consultation with at most six bounded visible question-answer excerpts, a durable source reference, and freshly selected workflow permissions

#### Scenario: Retry does not duplicate the new session
- **WHEN** the same source and request fingerprint are retried with the same target UUID
- **THEN** the existing new consultation is returned and its workflow or runtime binding is not replaced

#### Scenario: Source is unavailable or belongs to another user
- **WHEN** a user attempts continuation without accessible owned source content
- **THEN** the service rejects the request without creating a new consultation and the UI preserves the draft for recovery

### Requirement: Conversation-first desktop views
The desktop workspace SHALL default to a focused conversation and remember the user's subsequent choice of focus, split, or graph exploration. The conversation and its editable draft SHALL stay mounted across layout changes. Graph exploration SHALL retain a compact conversation pane.

#### Scenario: Compare a reply with the system graph
- **WHEN** the user opens the graph from focus mode
- **THEN** the conversation initially occupies about 65 percent of the workspace and the graph takes the remaining space
- **AND** the divider supports pointer and keyboard adjustment
- **WHEN** the user explores the graph or closes it
- **THEN** the original consultation, draft, and reading position remain available

#### Scenario: Read an answer and inspect its context
- **WHEN** the user reads a consultation answer
- **THEN** history, the requirements list and upgrade notes remain accessible on demand
- **AND** the user can open available evidence for that answer while retaining their place in the conversation
- **AND** the composer starts at one line and grows with the draft
