# Qandle Attendance - Cloudflare Worker (no database)

This Worker calls Qandle's attendance-status endpoint before using the toggle endpoint. It does not use D1 or any other database.

## Behaviour

- 05:00 IST (`30 23 * * *` UTC):
  - Read current status.
  - If already punched in, skip.
  - If punched out, call the clock-in/out toggle once, then read status again to confirm punch-in.
- 15:00 IST (`30 9 * * *` UTC):
  - Read current status.
  - If already punched out, skip.
  - If punched in for less than 9 hours, skip.
  - Otherwise call the toggle once, then read status again to confirm punch-out.
- Unknown or inconsistent status: skip without toggling.
- An uncertain toggle result is not retried automatically.

The schedule runs every day, including weekends, matching the supplied workflow.

## API assumptions

- Login: `POST /auth/login` with `{ emp_code, password, for_clockin: false }`.
- Status: `GET /timeattendance/employee/clockin-time` with Bearer token.
- Toggle: `POST /timeattendance/employee/clockinout` with Bearer token.

The status endpoint is assumed to use GET. If your successful request uses POST, change `method: "GET"` in `getAttendanceStatus()` to `POST` and match any required body.

The status interpretation uses the supplied response patterns:
- Clocked in: `can_clock_in === false` and `clock_in_time > 0`.
- Clocked out: `can_clock_in === true` and `clock_in_time === 0`.

The nine-hour check uses Qandle's `clock_in_time` Unix timestamp, not the scheduled trigger time.

## Deploy on Windows

Install Node.js LTS, then open PowerShell in this folder:

```powershell
npm install
npx wrangler login
npx wrangler secret put QANDLE_EMP_CODE
npx wrangler secret put QANDLE_PASSWORD
npm run deploy
```

No database creation, schema execution, or database ID is required.

## Check logs

```powershell
npm run tail
```

You can also open the Worker in the Cloudflare dashboard and view its Logs/Observability.

## Important limitations

- Cron triggers are best-effort scheduled events; they may not execute at the exact second. The nine-hour check is based on the actual Qandle clock-in timestamp.
- This database-free version reads Qandle before toggling and verifies again afterward. It does not provide a distributed lock. Do not configure multiple copies of this Worker or manually invoke the toggle concurrently with its scheduled execution.
- If Qandle's status endpoint is unavailable or returns an unrecognized response, the Worker skips the toggle.
- If the toggle request times out or returns an ambiguous result, the Worker does not retry it because Qandle may already have processed the toggle. Check Qandle status/logs before taking manual action.
- The `/health` route only checks whether the Worker is responding; it does not call Qandle.
