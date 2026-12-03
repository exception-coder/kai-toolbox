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

### Requirement: Reply actions offer native consultation forks
The system SHALL keep the current consultation available across calendar days, with the existing new-consultation action for an empty draft. An owned, writable Codex consultation with a completed reply and a native turn anchor SHALL provide a fork action on that reply.

#### Scenario: Fork an answer into a separate consultation
- **WHEN** the owner chooses 从此处分叉 for a completed anchored reply
- **THEN** the engine forks the native history through the selected turn, the platform registers a separate consultation with the applicable business scope, and the UI opens it after registration
- **AND** the source consultation remains available with its original history and draft.

#### Scenario: Source thread is unavailable
- **WHEN** the reply has no native anchor, the consultation is read-only, or a native fork cannot be completed
- **THEN** the UI does not offer an unavailable action or keeps the original consultation open with error feedback.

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
- **AND** system graph navigation stays in the workspace header or mobile view tabs. The desktop session summary aligns system correction and personal account controls

#### Scenario: Resize the workspace and collapse recent conversations
- **WHEN** the desktop workspace has space for the recent-session list and the user toggles it
- **THEN** the same header button keeps focus, the expanded list adjoins the conversation, and the collapsed list gives its width back to the conversation
- **AND** the full history remains independently available. The conversation, draft, and reading position remain mounted

### Requirement: Long text paste keeps the consultation draft compact
The system SHALL reuse the shared composer for long clipboard text and Markdown in new consultations and follow-ups. Clipboard text beyond the question limit SHALL use the existing text attachment path.

#### Scenario: Paste a document into the composer
- **WHEN** a user pastes long text or clipboard Markdown
- **THEN** the composer shows a text card that can expand in place or be removed and retains the full draft text until submission
- **AND** content exceeding the consultation question limit is offered through the usual attachment affordance, subject to attachment limits.
