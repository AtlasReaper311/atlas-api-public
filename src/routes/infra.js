/**
 * Infra Health: the edge half of the specular-sentinel pipeline.
 *
 * Division of labour (stated once, relied on everywhere): the sentinel
 * observes and reports facts; this module owns state, decides severity,
 * fires alerts on transitions, and serves the card. The sentinel cannot
 * report its own death, so persistent silence is handled by the cron in
 * src/cron.js marking the state stale; that is the dead-man's switch.
 *
 * Severity mapping (per the build contract): drift and degraded are
 * `warning`, fully unreachable (or silent) is `failure`, and recovery
 * back to all-checks-passing is `success`. Alerts fire on transitions,
 * never per report; a flapping check produces a transition each way,
 * not a message per five-minute pass.
 */

import {
  json,
  errorResponse,
  readJson,
  bearerOk,
  nowIso,
} from "../lib/http.js";
import { notify } from "../lib/notify.js";

export const STATE_KEY = "infra:state:v1";
export const CHECKS = ["ollama", "corpus_health", "corpus_search"];

export async function readState(env) {
  try {
    const raw = await env.ATLAS_PUBLIC_KV.get(STATE_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

// With the GPU stack off, Ollama is down and corpus_health, which calls it,
// goes with it. corpus_search can stay up. Nothing else is expected to fail.
export const QUIET_EXPECTED_FAILURES = Object.freeze(["ollama", "corpus_health"]);
export const QUIET_MAX_MS = 12 * 60 * 60 * 1000;

/**
 * Planned quiet window. The sentinel may add `quiet_until` (ISO) to a
 * report when the owner has switched the machine into a planned quiet
 * mode, for example gaming with the GPU stack off. The edge clamps it to
 * twelve hours ahead so a stuck flag can never silence alerts for long.
 * Missing, invalid or past values mean no quiet window.
 */
export function parseQuietUntil(value, nowMs = Date.now()) {
  if (typeof value !== "string") return null;
  const at = Date.parse(value);
  if (!Number.isFinite(at) || at <= nowMs) return null;
  return new Date(Math.min(at, nowMs + QUIET_MAX_MS)).toISOString();
}

export function quietActive(state, nowMs = Date.now()) {
  if (!state || !state.quiet_until) return false;
  const at = Date.parse(state.quiet_until);
  return Number.isFinite(at) && at > nowMs;
}

export function staleAfterMs(env) {
  return Number(env.STALE_AFTER_SECONDS || "1200") * 1000;
}

function validateReport(r) {
  if (!r || typeof r !== "object") return "not an object";
  if (typeof r.machine !== "string" || !r.machine) return "machine";
  if (typeof r.ip_changed !== "boolean") return "ip_changed";
  if (!r.checks || typeof r.checks !== "object") return "checks";
  for (const name of CHECKS) {
    const check = r.checks[name];
    if (!check || typeof check.ok !== "boolean") return `checks.${name}`;
  }
  return null;
}

function overallFrom(checks) {
  const okCount = CHECKS.filter((name) => checks[name].ok).length;
  if (okCount === CHECKS.length) return "ok";
  if (okCount === 0) return "down";
  return "degraded";
}

function deriveState(report, prev) {
  const overall = overallFrom(report.checks);
  const now = nowIso();
  const unchanged = prev && prev.overall === overall && !prev.stale;
  const quietUntil = parseQuietUntil(report.quiet_until);
  // During a planned quiet window an Ollama failure, with the corpus
  // health check that depends on it, is expected (GPU stack off). Any other failing check
  // is a real fault and alerts as normal.
  const failing = CHECKS.filter((name) => !report.checks[name].ok);
  const quietSuppressed =
    Boolean(quietUntil) &&
    failing.includes("ollama") &&
    failing.every((name) => QUIET_EXPECTED_FAILURES.includes(name));
  return {
    overall,
    stale: false,
    machine: report.machine,
    wsl_ip: report.wsl_ip ?? null,
    ip_changed_at: report.ip_changed ? now : (prev?.ip_changed_at ?? null),
    components: Object.fromEntries(
      CHECKS.map((name) => [
        name,
        {
          ok: report.checks[name].ok,
          latency_ms: report.checks[name].latency_ms ?? null,
          detail: String(report.checks[name].detail ?? "").slice(0, 300),
        },
      ]),
    ),
    quiet_until: quietUntil,
    quiet_suppressed: quietSuppressed,
    last_report_at: report.ts || now,
    last_ok_at: overall === "ok" ? now : (prev?.last_ok_at ?? null),
    since: unchanged ? prev.since : now,
    updated_at: now,
  };
}

async function alertOnTransition(env, prev, next, report) {
  // A stale previous state was already alerted as down by the cron;
  // treating it as "down" here makes the recovery transition fire.
  const prevOverall = prev ? (prev.stale ? "down" : prev.overall) : "unknown";
  const failing = CHECKS.filter((name) => !next.components[name].ok);
  const failFields = Object.fromEntries(
    failing.map((name) => [name, next.components[name].detail || "failed"]),
  );

  if (report.ip_changed) {
    // Drift is its own event, independent of overall state: the
    // portproxy refresh task should absorb it, stale .env references
    // will not, and that is exactly what the card promises to catch.
    await notify(
      env,
      {
        level: "warning",
        title: "WSL2 IP drift detected",
        message:
          "eth0 moved on " +
          next.machine +
          "; the boot portproxy task should have it, anything holding the old address will not",
        fields: {
          previous: String(report.previous_wsl_ip ?? "unknown"),
          current: String(report.wsl_ip ?? "unknown"),
        },
      },
      "infra_health",
    );
  }

  // A degraded alert that was held back for a quiet window must still
  // fire once if the window ends with the fault still present.
  const quietExpired =
    Boolean(prev?.quiet_suppressed) && !next.quiet_suppressed && next.overall !== "ok";
  if (prevOverall === next.overall && !quietExpired) return;

  if (next.overall === "ok") {
    await notify(
      env,
      {
        level: "success",
        title: "Infra health recovered",
        message: `all ${CHECKS.length} checks passing on ${next.machine}`,
        fields: { previously: prevOverall },
      },
      "infra_health",
    );
  } else if (next.overall === "degraded" && next.quiet_suppressed) {
    await notify(
      env,
      {
        level: "info",
        title: "Infra health: machine quiet",
        message: `ollama is off on ${next.machine} during a planned quiet window until ${next.quiet_until}`,
        fields: { quiet_until: next.quiet_until },
        machine_silent: true,
      },
      "infra_health",
    );
  } else if (next.overall === "degraded") {
    await notify(
      env,
      {
        level: "warning",
        title: "Infra health degraded",
        message: `${failing.length} of ${CHECKS.length} checks failing on ${next.machine}`,
        fields: failFields,
      },
      "infra_health",
    );
  } else {
    await notify(
      env,
      {
        level: "failure",
        title: "Infra health down",
        message: `all local checks failing on ${next.machine}`,
        fields: failFields,
      },
      "infra_health",
    );
  }
}

export async function handleInfraReport(request, env, ctx) {
  if (!bearerOk(request, env.INFRA_REPORT_KEY)) {
    return errorResponse(401, "unauthorised");
  }
  let report;
  try {
    report = await readJson(request);
  } catch {
    return errorResponse(400, "invalid JSON body");
  }
  const problem = validateReport(report);
  if (problem) return errorResponse(422, `invalid report: ${problem}`);

  const prev = await readState(env);
  const next = deriveState(report, prev);

  // Deliberate per-report write (~288/day at the five-minute cadence):
  // the card's "last checked" line must be truthful, and the Workers
  // Plus upgrade retired the write-budget argument that shaped the
  // conditional-write default (decisions.md flags those choices as
  // revisitable). Uptime and estate snapshots stay on one write per
  // cron pass; this key buys visible correctness with its writes.
  await env.ATLAS_PUBLIC_KV.put(STATE_KEY, JSON.stringify(next));
  ctx.waitUntil(alertOnTransition(env, prev, next, report));

  return json({
    ok: true,
    stored: true,
    overall: next.overall,
    generated_at: nowIso(),
  });
}

export async function handleInfraStatus(_request, env) {
  const state = await readState(env);
  if (!state) {
    return json({
      ok: true,
      overall: "unknown",
      stale: false,
      detail: "no sentinel reports received yet",
      generated_at: nowIso(),
    });
  }

  // Freshness is recomputed at read time: a status endpoint that waits
  // for the next cron pass to admit staleness would lie for up to ten
  // minutes. The cron still exists to fire the alert and persist the
  // stale flag; this keeps the public answer honest in between.
  const age = Date.now() - Date.parse(state.last_report_at);
  const fresh = Number.isFinite(age) && age < staleAfterMs(env);

  return json({
    ok: true,
    overall: fresh ? state.overall : "down",
    stale: !fresh,
    machine: state.machine,
    wsl_ip: state.wsl_ip,
    ip_changed_at: state.ip_changed_at,
    components: state.components,
    last_report_at: state.last_report_at,
    last_ok_at: state.last_ok_at,
    since: state.since,
    quiet_until: quietActive(state) ? state.quiet_until : null,
    generated_at: nowIso(),
  });
}
