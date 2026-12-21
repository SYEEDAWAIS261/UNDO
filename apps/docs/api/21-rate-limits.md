# Rate limits

| Limit | Value |
| --- | --- |
| Signed requests | 1,200 per minute for each key |
| Dashboard requests | 600 per minute for each address |
| Sign-in, registration and email links | 30 per 15 minutes |
| Events in one batch | 500 |
| Size of one event | 256 KB |
| Changed fields in one event | 500 |
| Metadata | 4 KB |

These are the defaults. The operator of your installation can change them.

Answers carry the headers `RateLimit` and `RateLimit-Policy`. Over the limit you get `429 RATE_LIMITED` with `Retry-After`. The SDK waits and tries again by itself.

Limits are shared by all servers of an installation, and they count in fixed windows. If the installation cannot count for a moment, signed requests and the dashboard keep working, while sign-in, registration, email links, password changes and account deletion answer `503 RATE_LIMIT_UNAVAILABLE` until it can. Try again a little later.

Use `captureBatch()` for large jobs. One batch of 500 events counts as one request.

## Monthly events

Each plan includes a number of events per month, counted in UTC. You are notified at 80% and at 100%. After that, new changes are refused with `402 USAGE_LIMIT_EXCEEDED` until the month ends or the plan changes. Reading and restoring are not limited.
