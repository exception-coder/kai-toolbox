## ADDED Requirements

### Requirement: Retired Trae session identity

Forge SHALL retain the Trae engine identity on historical records and exclude Trae from runtime discovery and engine selection.

#### Scenario: Existing conversation
- **WHEN** a saved conversation identifies Trae as its engine
- **THEN** its historical engine identity remains intact

#### Scenario: New execution
- **WHEN** a client requests a new Trae session or a switch to Trae
- **THEN** Forge rejects the request without dispatching it to another engine

#### Scenario: Engine catalog
- **WHEN** a user opens the engine selector or the plan review dialog
- **THEN** the available choices exclude Trae even if an older Sidecar advertises it
