# codex-auth-directory-switch Specification

## Purpose
Allow users to identify the Codex authorization directory bound to a session and continue in a new session under another directory while preserving session identity.

## Requirements

### Requirement: Current Codex session discovers available authorization directories

The system SHALL list direct child directories of the runtime user's home whose names begin with `.codex`, without exposing unrelated home-directory entries.

#### Scenario: Multiple authorization directories exist
- **WHEN** an official Codex session opens its Auth directory configuration
- **THEN** the interface lists the discovered authorization directories in stable order
- **AND** identifies the directory bound to the current session

#### Scenario: Discovery is unavailable
- **WHEN** authorization directories cannot be loaded
- **THEN** the current session remains usable
- **AND** authorization switching is unavailable until discovery succeeds, without treating historical bindings or browser preferences as available directories

#### Scenario: A directory was removed after an earlier visit
- **WHEN** the user reopens session configuration after an authorization directory was removed
- **THEN** the interface rechecks discovery and lists only current results
- **AND** historical session bindings and remembered preferences do not reintroduce removed options or mutate the current session

#### Scenario: Identify an alternate Codex authorization directory in session lists
- **WHEN** the recent or project session list displays a session currently using official Codex
- **THEN** a non-default directory bound to that session appears as a short suffix on the engine label
- **AND** an implicit default or the standard `.codex` directory displays the engine name without a suffix
- **AND** the label shows no parent directory or credential data and remains based on the saved binding even when directory discovery is unavailable

### Requirement: Authorization switching preserves identity boundaries

The system MUST NOT mutate the authorization directory of an existing Codex session in place.

#### Scenario: User selects another authorization directory
- **WHEN** the user selects a directory different from the current session and confirms the action
- **THEN** the system retains the source session
- **AND** creates and opens a new session with the source work directory and runtime configuration
- **AND** binds the new session to the selected authorization directory
- **AND** sends a versioned, explicit handoff package containing the bounded loaded user/assistant conversation
- **AND** records specification references, completeness limits, evidence recovery order and target-side verification requirements
- **AND** does not represent hidden model state, tool state or unverified specifications as transferred facts
- **AND** reloads models, plugins, MCP servers and account permissions from the selected authorization directory

#### Scenario: User cancels confirmation
- **WHEN** the user returns from the confirmation step
- **THEN** no session is created
- **AND** the current session remains selected

#### Scenario: Target authorization already belongs to the session lineage
- **WHEN** the user switches to an authorization directory already associated with the same logical session lineage
- **THEN** the system restores the associated session instead of creating another session
- **AND** does not generate or send another handoff package

#### Scenario: Repeated or concurrent switch request
- **WHEN** the same logical session lineage targets the same authorization directory more than once
- **THEN** at most one persistent session association exists for that pair
- **AND** subsequent requests resolve to that session

### Requirement: Recent sessions preserve workspace context

The system SHALL project recent sessions into groups by normalized working directory without creating a second project identity.

#### Scenario: Multiple recent sessions share a working directory
- **WHEN** recent sessions are displayed
- **THEN** sessions with the same normalized working directory appear under one workspace heading
- **AND** workspace groups are ordered by their latest activity
- **AND** sessions inside a group retain favorite-first and recent-first ordering

#### Scenario: Working directory is unavailable
- **WHEN** a historical session has no usable working directory
- **THEN** it appears in an explicit fallback workspace group
