/**
 * atlas-api-public: the versioned public surface of the estate.
 */

import {
  CORS_HEADERS,
  errorResponse,
  json,
  rateLimit,
  tooMany,
  clientIp,
  nowIso,
  secureResponse,
} from "./lib/http.js";
import { handleMeta } from "./kit/meta.js";
import { META } from "./meta.js";
import { handleInfraReport, handleInfraStatus } from "./routes/infra.js";
import { handleRagReport, handleRagStats } from "./routes/rag.js";
import { handleRegistry } from "./routes/registry.js";
import { handleSearch } from "./routes/search.js";
import { handleStats } from "./routes/stats.js";
import { handleSlo } from "./routes/slo.js";
import { handlePublicEvents } from "./routes/events.js";
import {
  handleEvidenceGet,
  handleEvidenceIndex,
  handleEvidenceReport,
} from "./routes/evidence.js";
import {
  handleReliability,
  handleReliabilityBaseline,
  handleReliabilityObjectives,
  handleReliabilityPolicyReport,
  handleReliabilityService,
} from "./routes/reliability.js";
import { handleBadge } from "./routes/badge.js";
import { handleDocs } from "./routes/docs.js";
import { handleDocsNotFound } from "./routes/docs-error.js";
import { handleDocsAsset } from "./routes/docs-shell.js";
import { handleTopology } from "./routes/topology.js";
import { handleTraceIndex, handleTraceService } from "./routes/trace.js";
import { handleSecurityText } from "./routes/security-txt.js";
import { handleControlPlane } from "./routes/control-plane.js";
import { handleTwinImpact } from "./routes/twin-impact.js";
import { buildOpenApi } from "./openapi-trace.js";
import { runCron } from "./cron.js";

const EVIDENCE_PATH = /^\/v1\/evidence\/(conformance|chaos)$/;
const EVIDENCE_REPORT_PATH = /^\/v1\/evidence\/(conformance|chaos)\/report$/;
const RELIABILITY_SERVICE_PATH = /^\/v1\/reliability\/services\/([a-z0-9-]{1,64})$/;
const RELIABILITY_BASELINE_PATH = /^\/v1\/reliability\/baseline\/([a-z0-9-]{1,64})$/;
const TRACE_SERVICE_PATH = /^\/v1\/trace\/services\/([a-z0-9-]{1,64})$/;
const DOCS_PRODUCT_STRIP = '<div class="atlas-product-strip api-product-strip">';
const DOCS_PRODUCT_LANDMARK =
  '<section class="atlas-product-strip api-product-strip" aria-label="Public API product identity">';

function wantsHtml(request) {
  if (request.method !== "GET") return false;
  const accept = request.headers.get("accept") || "";
  const mode = request.headers.get("sec-fetch-mode") || "";
  return accept.toLowerCase().includes("text/html") || mode.toLowerCase() === "navigate";
}

export async function handlePublicDocs() {
  const response = handleDocs();
  const html = await response.text();
  if (!html.includes(DOCS_PRODUCT_STRIP)) {
    throw new Error("Public API docs product strip contract is missing");
  }
  const rendered = html
    .replace(DOCS_PRODUCT_STRIP, DOCS_PRODUCT_LANDMARK)
    .replace("</div>\n<main>", "</section>\n<main>");
  return new Response(rendered, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}

async function routeRequest(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, "") || "/";

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    if (path === "/notify/recent" && request.method === "GET") {
      return handlePublicEvents(request, env);
    }

    if (request.method === "GET") {
      const docsAsset = handleDocsAsset(path);
      if (docsAsset) return docsAsset;
    }

    const meta = handleMeta(url, META);
    if (meta) return meta;

    if (path === "/.well-known/security.txt" && request.method === "GET") {
      return handleSecurityText();
    }

    if (path === "/v1/badge/status" && request.method === "GET") {
      return handleBadge(request, env, ctx);
    }

    const rl = await rateLimit(env.RL_GENERAL, `g:${clientIp(request)}`);
    if (!rl.allowed) return tooMany();

    const controlPlane = await handleControlPlane(request, env, path);
    if (controlPlane) return controlPlane;

    if (request.method === "GET") {
      if (path.startsWith("/v1/docs/") && wantsHtml(request)) {
        return handleDocsNotFound();
      }
      if (path === "/v1/evidence") {
        return handleEvidenceIndex(request, env);
      }
      const evidenceMatch = path.match(EVIDENCE_PATH);
      if (evidenceMatch) {
        return handleEvidenceGet(request, env, evidenceMatch[1]);
      }
      const reliabilityService = path.match(RELIABILITY_SERVICE_PATH);
      if (reliabilityService) {
        return handleReliabilityService(request, env, reliabilityService[1]);
      }
      const reliabilityBaseline = path.match(RELIABILITY_BASELINE_PATH);
      if (reliabilityBaseline) {
        return handleReliabilityBaseline(request, env, reliabilityBaseline[1]);
      }
      const traceService = path.match(TRACE_SERVICE_PATH);
      if (traceService) {
        return handleTraceService(traceService[1]);
      }

      switch (path) {
        case "/v1":
          return json({
            ok: true,
            service: META.name,
            version: META.version,
            description: META.description,
            endpoints: META.endpoints,
            docs: "https://api.atlas-systems.uk/v1/docs",
            security: "https://api.atlas-systems.uk/.well-known/security.txt",
            generated_at: nowIso(),
          });
        case "/v1/docs":
          return handlePublicDocs();
        case "/v1/openapi.json":
          return json(buildOpenApi(), 200, {
            "cache-control": "public, max-age=300",
          });
        case "/v1/registry":
          return handleRegistry(request, env, ctx);
        case "/v1/topology":
          return handleTopology();
        case "/v1/trace":
          return handleTraceIndex();
        case "/v1/search":
          return handleSearch(request, env);
        case "/v1/stats":
          return handleStats(request, env, ctx);
        case "/v1/slo":
          return handleSlo(request, env);
        case "/v1/reliability":
          return handleReliability(request, env);
        case "/v1/reliability/objectives":
          return handleReliabilityObjectives(request, env);
        case "/v1/infra/status":
          return handleInfraStatus(request, env);
        case "/v1/rag/stats":
          return handleRagStats(request, env);
        case "/v1/evidence/twin-impact":
          return handleTwinImpact();
      }
    }

    if (request.method === "POST") {
      const evidenceReportMatch = path.match(EVIDENCE_REPORT_PATH);
      if (evidenceReportMatch) {
        return handleEvidenceReport(request, env, evidenceReportMatch[1]);
      }
      switch (path) {
        case "/v1/infra/report":
          return handleInfraReport(request, env, ctx);
        case "/v1/rag/report":
          return handleRagReport(request, env, ctx);
        case "/v1/reliability/objectives/report":
          return handleReliabilityPolicyReport(request, env);
      }
    }

    return errorResponse(
      404,
      "no such endpoint",
      "GET /v1 lists the surface; /v1/docs is the human version",
    );
}

export default {
  async fetch(request, env, ctx) {
    return secureResponse(await routeRequest(request, env, ctx));
  },

  async scheduled(_event, env, ctx) {
    ctx.waitUntil(runCron(env));
  },
};
