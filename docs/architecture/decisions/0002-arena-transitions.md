# 0002 Arena state transitions

Date: 2026-11-30. Status: accepted. Enforced by `architecture_tests::services_use_compare_and_set_transitions`.

`StateMachine::transition` holds a lock for the whole transition: the validity check, the hooks, the
state write and `StateChanged`. Concurrent callers are applied one at a time.

## Automatic transitions

Automatic transitions name the state they leave. Timers, presence, faults, the schedule, energy and
fight end all use `transition_from(from, to)`, or `transition_if(to, pred)` when they need the entry
time as well. They are a no-op once the machine has moved on, so a late reaction to an old event can
never act on a newer state. The cooldown timer ends only the COOLDOWN entry it was started in.

Plain `transition` is for:

- OFF, which is valid from any state;
- the API (manual force);
- tests.

## Hooks

Hooks never call `transition`, because they would wait on the lock. A follow-up transition goes
through a spawned task, as the cooldown timer does.
