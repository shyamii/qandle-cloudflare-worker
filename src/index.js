const BASE_URL = "https://creospan.qandle.com";
const LOGIN_PATH = "/auth/login";
const STATUS_PATH = "/timeattendance/employee/clockin-time";
const PUNCH_PATH = "/timeattendance/employee/clockinout";
const MIN_PUNCH_MS = 9 * 60 * 60 * 1000;
const REQUEST_TIMEOUT_MS = 20000;

function log(event, details = {}) {
  console.log(JSON.stringify({ at: new Date().toISOString(), event, ...details }));
}

async function readJson(response, label) {
  const body = await response.json().catch(() => null);
  if (!response.ok || body?.status !== "success" || !body?.data) {
    throw new Error(`${label} failed (HTTP ${response.status}; status=${body?.status ?? "unknown"})`);
  }
  return body.data;
}

async function login(env) {
  const response = await fetch(`${BASE_URL}${LOGIN_PATH}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      emp_code: env.QANDLE_EMP_CODE,
      password: env.QANDLE_PASSWORD,
      for_clockin: false,
    }),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  const data = await readJson(response, "Qandle login");
  // Qandle responses have used both spellings in different environments.
  const token = data.accessToken ?? data.accesstoken;
  if (!token) throw new Error("Qandle login succeeded but no access token was returned.");
  return token;
}

async function getAttendanceStatus(token) {
  // Assumes clockin-time is a GET endpoint. Change method here if Qandle requires POST.
  const response = await fetch(`${BASE_URL}${STATUS_PATH}`, {
    method: "GET",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  return readJson(response, "Qandle attendance-status request");
}

function interpretStatus(data) {
  const clockInTime = Number(data.clock_in_time ?? 0);
  if (data.can_clock_in === false && Number.isFinite(clockInTime) && clockInTime > 0) {
    return { state: "IN", clockInTimeSeconds: clockInTime };
  }
  if (data.can_clock_in === true && clockInTime === 0) {
    return { state: "OUT", clockInTimeSeconds: 0 };
  }
  return { state: "UNKNOWN", clockInTimeSeconds: clockInTime };
}

async function callPunch(token) {
  const response = await fetch(`${BASE_URL}${PUNCH_PATH}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  // A failed/unclear toggle response is not retried: the server may have processed it.
  return readJson(response, "Qandle punch toggle");
}

async function executePunch(controller, env) {
  const cron = controller.cron;
  const isMorning = cron === "30 23 * * *";
  const isAfternoon = cron === "30 9 * * *";
  if (!isMorning && !isAfternoon) {
    log("ignored-unrecognized-cron", { cron });
    return;
  }

  if (!env.QANDLE_EMP_CODE || !env.QANDLE_PASSWORD) {
    throw new Error("Missing QANDLE_EMP_CODE or QANDLE_PASSWORD Worker secret.");
  }

  const token = await login(env);
  const beforeData = await getAttendanceStatus(token);
  const before = interpretStatus(beforeData);

  if (before.state === "UNKNOWN") {
    log("skipped-unknown-attendance-state", {
      cron,
      can_clock_in: beforeData.can_clock_in,
      clock_in_time: beforeData.clock_in_time,
    });
    return;
  }

  if (isMorning) {
    if (before.state === "IN") {
      log("skipped-already-punched-in", {
        clockInTime: new Date(before.clockInTimeSeconds * 1000).toISOString(),
      });
      return;
    }
    log("punch-in-starting", { cron });
  } else {
    if (before.state === "OUT") {
      log("skipped-already-punched-out", { cron });
      return;
    }

    const clockInMs = before.clockInTimeSeconds * 1000;
    const elapsedMs = Date.now() - clockInMs;
    if (elapsedMs < MIN_PUNCH_MS) {
      log("skipped-nine-hour-rule", {
        elapsedMinutes: Math.max(0, Math.floor(elapsedMs / 60000)),
        remainingMinutes: Math.ceil((MIN_PUNCH_MS - elapsedMs) / 60000),
      });
      return;
    }
    log("punch-out-starting", {
      elapsedMinutes: Math.floor(elapsedMs / 60000),
      clockInTime: new Date(clockInMs).toISOString(),
    });
  }

  await callPunch(token);

  // Re-read Qandle's status after the toggle; do not rely solely on the toggle response.
  const afterData = await getAttendanceStatus(token);
  const after = interpretStatus(afterData);
  const expectedState = isMorning ? "IN" : "OUT";
  if (after.state !== expectedState) {
    log("punch-result-not-confirmed", {
      expectedState,
      actualState: after.state,
      can_clock_in: afterData.can_clock_in,
      clock_in_time: afterData.clock_in_time,
    });
    return;
  }

  log(isMorning ? "punch-in-confirmed" : "punch-out-confirmed", {
    clockInTime: after.clockInTimeSeconds
      ? new Date(after.clockInTimeSeconds * 1000).toISOString()
      : null,
  });
}

export default {
  async scheduled(controller, env) {
    try {
      await executePunch(controller, env);
    } catch (error) {
      log("job-failed", { message: error?.message ?? String(error) });
      throw error;
    }
  },
  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === "/health") {
      return Response.json({ ok: true, service: "qandle-attendance-worker" });
    }
    return new Response("Not found", { status: 404 });
  },
};
