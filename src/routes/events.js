import manifest from "../../data/estate.manifest.json" with { type: "json" };
import repositoryInventory from "../../data/public-repositories.json" with { type: "json" };
import { json, errorResponse } from "../lib/http.js";

const PUBLIC_IDENTITIES = new Set([
  ...(repositoryInventory.repositories || [])
    .filter((repository) => repository?.visibility === "public")
    .map((repository) => repository.name),
  ...(manifest.components || [])
    .map((component) => component?.name)
    .filter((name) => typeof name === "string"),
  "atlas-systems.uk",
  "status.atlas-systems.uk",
  "cv.atlas-systems.uk",
]);

const PUBLIC_ENVELOPE_EVENTS = new Set([
  "api_deploy",
  "infra_health",
  "pages_deploy",
  "quota_cost",
  "rag_queries",
  "reliability",
  "site_deploy",
]);

function candidates(event) {
  const values = [event?.title, event?.message, event?.event, event?.repo]
    .filter((value) => typeof value === "string")
    .join(" ");
  const found = new Set();

  for (const match of values.matchAll(/AtlasReaper311\/([A-Za-z0-9._-]+)/g)) {
    found.add(match[1]);
  }

  for (const pattern of [
    /(?:Deployed|Deploy failed|Blocked):\s*([A-Za-z0-9._-]+)/gi,
    /Push to\s+(?:AtlasReaper311\/)?([A-Za-z0-9._-]+)/gi,
    /(?:Dependabot alert|Secret scanning|Issue|PR|Review requested)[^:]*:\s*(?:AtlasReaper311\/)?([A-Za-z0-9._-]+)/gi,
  ]) {
    for (const match of values.matchAll(pattern)) found.add(match[1]);
  }

  if (typeof event?.repo === "string") {
    found.add(event.repo.replace(/^AtlasReaper311\//, ""));
  }
  return [...found];
}

// The upstream page is filtered down to public events afterwards, so it must be
// requested at full size. With 50 raw events the public result was about 20,
// and a busy day pushed yesterday out of the window entirely.
const MAX_PUBLIC_EVENTS = 200;

function identitiesArePublic(event) {
  const identities = candidates(event);
  return identities.length === 0 || identities.every((identity) => PUBLIC_IDENTITIES.has(identity));
}

export function isPublicEvent(event) {
  const dialect = String(event?.dialect || "").toLowerCase();

  if (dialect === "github") {
    const identities = candidates(event);
    return identities.length > 0 && identities.every((identity) => PUBLIC_IDENTITIES.has(identity));
  }

  if (dialect === "envelope") {
    const eventLabel = String(event?.event || "");
    return PUBLIC_ENVELOPE_EVENTS.has(eventLabel) && identitiesArePublic(event);
  }

  // Cloudflare provider notifications and unknown historical dialects can
  // contain arbitrary account resource names. They are operational evidence,
  // not a public feed contract, so the public projection drops them.
  return false;
}

function sanitizeEvent(event) {
  return {
    ts: event?.ts ?? null,
    level: event?.level ?? "info",
    dialect: event?.dialect ?? "event",
    event: event?.event ?? "event",
    title: event?.title ?? "",
    message: event?.message ?? "",
  };
}

export function publicEventProjection(document, limit = 50, levels = [], day = null) {
  const allowedLevels = new Set(levels);
  const events = (Array.isArray(document?.events) ? document.events : [])
    .filter(isPublicEvent)
    .filter((event) => allowedLevels.size === 0 || allowedLevels.has(event.level))
    .filter((event) => !day || String(event?.ts || "").startsWith(day))
    .map(sanitizeEvent);
  const sliced = events.slice(0, limit);
  const levelCounts = {};
  for (const event of events) {
    levelCounts[event.level] = (levelCounts[event.level] || 0) + 1;
  }

  return {
    ok: true,
    generatedAt: new Date().toISOString(),
    total: events.length,
    returned: sliced.length,
    levelCounts,
    events: sliced,
    projection: "public-only",
  };
}

export async function handlePublicEvents(request, env) {
  const url = new URL(request.url);
  const requested = Number(url.searchParams.get("limit") || 10);
  const limit = Number.isFinite(requested)
    ? Math.max(1, Math.min(MAX_PUBLIC_EVENTS, Math.floor(requested)))
    : 10;
  // A UTC day (YYYY-MM-DD) lets a consumer such as the morning digest ask for
  // exactly the day it reports on instead of whatever the newest page holds.
  const dayParam = url.searchParams.get("day");
  const day = dayParam && /^\d{4}-\d{2}-\d{2}$/.test(dayParam) ? dayParam : null;
  if (dayParam && !day) return errorResponse(400, "day must be YYYY-MM-DD");
  const levels = url.searchParams
    .getAll("level")
    .filter((level) => ["success", "info", "warning", "failure"].includes(level));

  let upstream;
  try {
    upstream = await env.ATLAS_NOTIFY.fetch(
      `https://atlas-notify/notify/recent?limit=${MAX_PUBLIC_EVENTS}`,
      { signal: AbortSignal.timeout(5000) },
    );
  } catch {
    return errorResponse(502, "event upstream unreachable");
  }

  if (!upstream.ok) {
    return errorResponse(502, `event upstream answered ${upstream.status}`);
  }

  const document = await upstream.json();
  return json(publicEventProjection(document, limit, levels, day), 200, {
    "cache-control": "public, max-age=60",
  });
}
