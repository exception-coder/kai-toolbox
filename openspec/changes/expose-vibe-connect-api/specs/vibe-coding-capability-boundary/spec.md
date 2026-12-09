## ADDED Requirements

### Requirement: Independent Vibe Coding text API

Forge SHALL provide versioned capability discovery and synchronous text answers. Discovery lists each Vibe Coding engine and its supported input types. Omitting the session ID starts a new API conversation; subsequent turns use the returned identifier and the original engine and capability. API conversations MUST use only their own bounded history, with no workspace access or executable tools.

#### Scenario: Start and continue an API conversation
- **WHEN** an authorized caller requests a supported text turn without a session ID and then submits a follow-up with the returned ID
- **THEN** Forge returns the selected engine and capability with each answer and includes recent successful API turns in the follow-up context

#### Scenario: Invalid or competing turn
- **WHEN** a caller submits an unknown or expired ID, changes engine or capability, or submits a second turn while one is active
- **THEN** Forge rejects the request without sending it to the engine

#### Scenario: Workbench session ID
- **WHEN** a caller supplies a Forge workbench session ID
- **THEN** Forge rejects it without exposing workbench history, project resources, or execution controls

#### Scenario: Upload a file or an image
- **WHEN** an authorized caller includes a supported UTF-8 file or PNG/JPEG image in a turn
- **THEN** Forge validates size and format, passes text file contents or native image input to the selected engine, and returns its text answer

#### Scenario: Unsupported engine, format, or image input
- **WHEN** the engine is listed as unavailable for direct access, or the requested input format is unavailable for that engine
- **THEN** Forge returns an explicit failure and does not silently omit content or choose a different engine

### Requirement: Direct API network authorization

Forge SHALL allow direct private network clients by default and require configured IP allowlist entries for external clients. Forge MUST base the decision on the verified client address as presented by its network ingress.

#### Scenario: External client claims a private IP in a header
- **WHEN** an external client outside the allowlist sends a forwarding header with a private address
- **THEN** capability discovery and text execution both return HTTP 403

#### Scenario: Public tunnel hides the client
- **WHEN** the observed connection comes from a loopback proxy without a verified client address
- **THEN** Forge rejects the request
