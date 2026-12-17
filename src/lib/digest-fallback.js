/**
 * Morning digest fallback for when Core is off.
 *
 * The real digest is a Hermes cron job on Core (about 11:00 UTC in winter).
 * With Core off it cannot run, and Atlas hears nothing. This posts a plain
 * summary of the previous UTC day from the edge instead, once, and only
 * when all of these hold:
 *
 *   - the clock is inside the post-digest window (11:25 to 12:30 UTC), so a
 *     Core that is up has had its chance to post first;
 *   - the sentinel is stale, which the silence check earlier in the same
 *     cron pass has already settled;
 *   - no fallback has been posted for today (KV flag, set before posting so
 *     a slow delivery cannot double post).
 *
 * Known limit: it keys off the sentinel, not off a "digest posted" marker.
 * A Core that is up but whose digest job failed gets no fallback.
 */

import { notify } from "./notify.js";
import { readState } from "../routes/infra.js";

const WINDOW_START_MIN = 11 * 60 + 25;
const WINDOW_END_MIN = 12 * 60 + 30;
const FLAG_TTL_SECONDS = 2 * 24 * 60 * 60;
const FEED_LIMIT = 200;
const MAX_NOTABLE = 8;
const MAX_MESSAGE = 1500;
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

export function inFallbackWindow(now) {
  const minutes = now.getUTCHours() * 60 + now.getUTCMinutes();
  return minutes >= WINDOW_START_MIN && minutes <= WINDOW_END_MIN;
}

export function previousUtcDay(now) {
  const prior = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - 1));
  return {
    iso: prior.toISOString().slice(0, 10),
    label: `${prior.getUTCDate()} ${MONTHS[prior.getUTCMonth()]}`,
  };
}

export function summariseDay(events, dayIso, capped = false) {
  const day = (Array.isArray(events) ? events : []).filter((event) =>
    String(event?.ts || "").startsWith(dayIso),
  );
  const levels = { failure: 0, warning: 0, info: 0, success: 0 };
  for (const event of day) {
    if (event.level in levels) levels[event.level] += 1;
  }
  const notable = day
    .filter((event) => event.attention === "needs_you" || event.attention === "security")
    .slice(0, MAX_NOTABLE)
    .map((event) => `- ${String(event.title || "event").slice(0, 120)}`);

  const lines = [
    "Core is off, so this is the edge summary instead of the usual digest.",
    day.length === 0
      ? "No events were recorded that day."
      : `${day.length} events: ${levels.failure} failure, ${levels.warning} warning, ${levels.info} info, ${levels.success} success.`,
  ];
  if (notable.length > 0) {
    lines.push("Needed attention:", ...notable);
  } else if (day.length > 0) {
    lines.push("Nothing needed attention.");
  }
  if (capped) lines.push("The feed was at its 200 event cap, so the count may be low.");
  return lines.join("\n").slice(0, MAX_MESSAGE);
}

export async function runDigestFallback(env, now = new Date()) {
  if (!inFallbackWindow(now)) return "outside_window";
  if (!env.ATLAS_NOTIFY || !env.ATLAS_PUBLIC_KV) return "unconfigured";

  const state = await readState(env);
  if (!state || !state.stale) return "core_up";

  const today = now.toISOString().slice(0, 10);
  const flagKey = `digest:fallback:${today}`;
  if (await env.ATLAS_PUBLIC_KV.get(flagKey)) return "already_posted";

  let document;
  try {
    const res = await env.ATLAS_NOTIFY.fetch(
      `https://atlas-notify/notify/recent?limit=${FEED_LIMIT}`,
      { signal: AbortSignal.timeout(5000) },
    );
    if (!res.ok) return "feed_unavailable";
    document = await res.json();
  } catch {
    return "feed_unavailable";
  }

  const events = Array.isArray(document?.events) ? document.events : [];
  const { iso, label } = previousUtcDay(now);
  await env.ATLAS_PUBLIC_KV.put(flagKey, "1", { expirationTtl: FLAG_TTL_SECONDS });
  await notify(
    env,
    {
      level: "info",
      title: `Morning digest (fallback) · ${label}`,
      message: summariseDay(events, iso, events.length >= FEED_LIMIT),
    },
    "digest",
  );
  return "posted";
}
