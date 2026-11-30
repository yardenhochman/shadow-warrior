# Entropy-reduction run (started 2026-11-30)

The log of an architecture cleanup that must not change game behaviour or tunable values before the
9.12 event. Decisions are recorded in `decisions/`. Work items are **beads**: the "Proposed beads" list
below holds changes waiting for Yarden's OK before they are filed (bead writes need his OK).

## Constraints

- Game behaviour, tunables and stored data/config keys stay identical; external contracts
  (`/api/*`, SSE event names and shapes, the station wire protocol, BLE UUIDs) stay compatible.
- Hardware-facing changes that can only be verified on the rig are not merged; they go under "Pending".
- Each verified batch is merged into `main` directly (no PR), with gitleaks run on the diff before
  each push (the repo is public).

## Rounds

(each round: what changed, the commit, how it was verified)

## Pending: Yarden decisions

## Proposed beads (not filed; need Yarden's OK)

## Backlog (not started)
