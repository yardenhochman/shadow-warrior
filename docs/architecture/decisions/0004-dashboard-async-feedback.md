# 0004 Dashboard async feedback

Date: 2026-11-30. Status: accepted (Yarden's rule: immediate useful feedback, a visible async state,
and a visible failure). Checked by `brain-rs/src/web/test/dashboard.mjs`.

## Actions

Every dashboard action runs through `runAction(control, fn, opts)`. While the request is in flight,
the control is disabled and marked `pending` (`aria-busy`). When the outcome is predictable, the
optimistic value shows at once. A failure:

- reverts the optimistic value;
- shows a toast carrying the server's error text.

The authoritative SSE or state update then reconciles the value.

## Requests

All requests go through `api(method, path, body)`. It throws on:

- a network error;
- an HTTP error status;
- `success: false`;
- an `{error}` reply.

## State and connection

- `refreshState` applies only the newest response it receives.
- After about 10 s with no data, the state panel is marked stale.
- SSE reconnects forever, backing off to at most 30 s, and the dashboard shows "Reconnecting (attempt n)" meanwhile.

## Tuning

Live tuning goes through one `Tuner` per endpoint, which keeps the edit order:

- Sends are numbered, and only the newest answer is adopted.
- A rejected value reverts to the last value the server confirmed.
- Save and Reset lock the tuner until they finish.
