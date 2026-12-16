import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

// The production job is allowed to start only for the explicit publish step.
// Expectations below are the current workflow, not a second copy of its if.

const DEV_PUSH_IS_ALLOWED = true;
const DISPATCH_OFF_MAIN_IS_ALLOWED = true;
const PUBLISH_GATE_SHA = "d1b1b308301c1413788a201bbcc128e117495f8d";

const source = readFileSync(
  new URL("../.github/workflows/deploy.yml", import.meta.url),
  "utf8",
);

const CONDITIONS = {
  "github.event_name == 'workflow_dispatch' || github.ref_name != 'main'": (event, ref) =>
    event === "workflow_dispatch" || ref !== "main",
  "github.event_name == 'workflow_dispatch'": (event) => event === "workflow_dispatch",
  "github.event_name == 'workflow_dispatch' && github.ref_name == 'main'": (event, ref) =>
    event === "workflow_dispatch" && ref === "main",
  "!cancelled() && (needs.checks-passed.result == 'success' || (needs.checks-passed.result == 'skipped' && github.ref_name != 'main')) && (github.event_name == 'workflow_dispatch' || github.ref_name != 'main')":
    (event, ref, gate = "success") => {
      const eventAllowed = event === "workflow_dispatch" || ref !== "main";
      const gateAllowed = gate === "success" || (gate === "skipped" && ref !== "main");
      return eventAllowed && gateAllowed;
    },
};

function normalize(condition) {
  return condition.replace(/\s+/g, " ").trim().replaceAll('"', "'");
}

function jobSection(text, jobName) {
  const jobsAt = text.indexOf("\njobs:\n");
  if (jobsAt < 0) {
    throw new Error("deploy workflow has no jobs block");
  }
  const jobs = text.slice(jobsAt + 1);
  const match = new RegExp(`^  ${jobName}:.*$`, "m").exec(jobs);
  if (!match) {
    return "";
  }
  const rest = jobs.slice(match.index + match[0].length);
  const next = rest.search(/\n  [A-Za-z0-9_-]+:/);
  if (next < 0) {
    return jobs.slice(match.index);
  }
  return jobs.slice(match.index, match.index + match[0].length + next);
}

function triggered(text, event, ref) {
  const jobsAt = text.indexOf("\njobs:\n");
  if (jobsAt < 0) {
    throw new Error("deploy workflow has no jobs block");
  }
  const trigger = text.slice(0, jobsAt);
  if (!new RegExp("^ {2}" + event + ":", "m").test(trigger)) {
    return false;
  }
  if (event !== "push") {
    return true;
  }
  const start = trigger.search(/^ {2}push:/m);
  const rest = trigger.slice(start);
  const boundary = rest.slice(1).search(/\n {2}[a-z]/);
  const block = boundary < 0 ? rest : rest.slice(0, boundary + 1);
  const bracket = block.match(/branches:\s*\[([^\]]+)\]/);
  if (!bracket) {
    throw new Error("push trigger has no branch list");
  }
  const names = bracket[1].split(",").map((name) => name.trim().replace(/['"]/g, ""));
  return names.includes(ref);
}

function conditionRule(text, jobName) {
  const job = jobSection(text, jobName);
  if (!job) {
    return null;
  }
  const conditionMatch = job.match(/\n {4}if: \$\{\{([^}]+)\}\}/);
  if (!conditionMatch) {
    return null;
  }
  const condition = normalize(conditionMatch[1]);
  const rule = CONDITIONS[condition];
  if (!rule) {
    throw new Error(`unrecognised publish condition: ${condition}`);
  }
  return rule;
}

function checksRun(text, event, ref) {
  const rule = conditionRule(text, "checks-passed");
  if (!rule) {
    return false;
  }
  return rule(event, ref);
}

function deployRuns(text, event, ref, gate) {
  if (!triggered(text, event, ref)) {
    return false;
  }
  const rule = conditionRule(text, "deploy");
  if (!rule) {
    return jobSection(text, "deploy").length > 0;
  }
  return rule(event, ref, gate);
}

function starts(text, event, ref) {
  const gate = checksRun(text, event, ref) ? "success" : "skipped";
  return deployRuns(text, event, ref, gate);
}

function waitSeconds(text, event, ref) {
  if (!checksRun(text, event, ref)) {
    return "";
  }
  const match = jobSection(text, "checks-passed").match(
    /ATLAS_PUBLISH_WAIT_SECONDS:\s*"(\d+)"/,
  );
  return match ? match[1] : "";
}

function usesPublishGate(text) {
  const gate = jobSection(text, "checks-passed");
  return (
    gate.includes("require_publish_checks.py") &&
    gate.includes(`ref: ${PUBLISH_GATE_SHA}`) &&
    gate.includes("timeout-minutes: 35") &&
    gate.includes("steps.decide.outputs.decision != 'publish'") &&
    waitSeconds(text, "workflow_dispatch", "main") === "1800"
  );
}

test("a valid explicit publish is allowed", () => {
  assert.equal(starts(source, "workflow_dispatch", "main"), true);
  assert.equal(usesPublishGate(source), true);
  assert.equal(waitSeconds(source, "workflow_dispatch", "main"), "1800");
  assert.equal(deployRuns(source, "workflow_dispatch", "main", "success"), true);
});

test("an invalid publish is refused", () => {
  assert.equal(starts(source, "push", "main"), false);
  assert.equal(deployRuns(source, "workflow_dispatch", "main", "failure"), false);
  assert.equal(deployRuns(source, "workflow_dispatch", "main", "skipped"), false);
  assert.equal(waitSeconds(source, "push", "dev"), "");
  assert.equal(waitSeconds(source, "workflow_dispatch", "dev"), "");
  assert.equal(source.includes("c129326d68fcec0481eb475c4b101d6a3ffe7eb7"), false);

  const invalid = [
    "on:",
    "  workflow_dispatch:",
    "jobs:",
    "  deploy:",
    "    if: ${{ github.event_name == 'workflow_dispatch' }}",
    "    uses: AtlasReaper311/atlas-infra/.github/workflows/deploy-worker.yml@c129326d68fcec0481eb475c4b101d6a3ffe7eb7",
    "",
  ].join("\n");
  assert.equal(starts(invalid, "workflow_dispatch", "main"), true);
  assert.equal(usesPublishGate(invalid), false);
});

test("a push to main is refused", () => {
  assert.equal(starts(source, "push", "main"), false);
});

test("any other main event is refused", () => {
  for (const event of ["pull_request", "workflow_run", "schedule"]) {
    assert.equal(starts(source, event, "main"), false, event);
  }
});

test("a dev push still publishes dev", () => {
  assert.equal(starts(source, "push", "dev"), DEV_PUSH_IS_ALLOWED);
  assert.equal(waitSeconds(source, "push", "dev"), "");
});

test("a dispatch off main still starts the deploy job", () => {
  assert.equal(starts(source, "workflow_dispatch", "dev"), DISPATCH_OFF_MAIN_IS_ALLOWED);
  assert.equal(waitSeconds(source, "workflow_dispatch", "dev"), "");
});

test("a push-to-main workflow is detected", () => {
  const invalid = [
    "on:",
    "  push:",
    "    branches: [main]",
    "jobs:",
    "  deploy:",
    "    uses: AtlasReaper311/atlas-infra/.github/workflows/deploy-worker.yml@example",
    "",
  ].join("\n");
  assert.equal(starts(invalid, "push", "main"), true);
  assert.equal(starts(source, "push", "main"), false);
});
