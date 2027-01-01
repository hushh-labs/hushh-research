import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";

it("reports deferred Drive refunds and payouts through the release receipt and summary", () => {
  const workflow = readFileSync("../.github/workflows/deploy-production.yml", "utf8");
  const decision = workflow.slice(
    workflow.indexOf('drive_issued="${DRIVE_ISSUED_REQUESTED:-false}"'),
    workflow.indexOf('DRIVE_SUBSTITUTIONS+=",_ONE_EMAIL_ADDRESS', workflow.indexOf("id: deploy-backend")),
  );
  const report = workflow.split("id: issued-status")[1]!.split("run: |")[1]!.split("\n      - name:")[0]!;
  const writer = workflow.split("id: release-status")[1]!.split("python3 - <<'PY'\n")[1]!
    .split("\n          PY")[0]!.replace(/^ {10}/gm, "")
    .replace("${{ steps.issued-status.outcome }}", "success")
    .replace("${{ steps.scope.outputs.deploy_backend }}", "true")
    .replace(/\$\{\{.*?\}\}/g, "");
  const warning = "refunds and payouts are OFF, redeploy needed";
  for (const mode of ["maintenance", "cold", "restoration", "dark", "drift", "on", "off"]) {
    const dir = mkdtempSync(join(tmpdir(), "drive-issued-"));
    try {
      mkdirSync(join(dir, "deploy"));
      writeFileSync(join(dir, "deploy/backend.cloudbuild.yaml"), "  _DRIVE_ISSUED_MAINTENANCE_ENABLED: false\n");
      const enabled = mode === "on" || mode === "drift";
      const env = {
        PATH: process.env.PATH,
        DRIVE_ISSUED_REQUESTED: String(mode !== "off"),
        MAINTENANCE: String(mode === "maintenance"),
        PHONE_DEPLOY_PHASE: mode === "cold" ? "cold" : "standard",
        TRAFFIC_POSTURE: mode === "dark" ? "stage_dark" : "live",
        GCP_PROJECT_ID: "fixture",
        GCP_REGION: "fixture",
        CONSENT_API_PUBLIC_ORIGIN: "fixture",
        GITHUB_OUTPUT: join(dir, "output"),
        GITHUB_STEP_SUMMARY: join(dir, "summary"),
        RUNNER_TEMP: dir,
        STATUS: "healthy",
        SERVING: mode === "cold" ? "" : "fixture",
      };
      const script = `
        DRIVE_SUBSTITUTIONS=""
        drive_work_enabled=false
        ${decision.replace("${{ inputs.restoration_validation_run != '' }}", String(mode === "restoration"))}
        [[ "$DRIVE_SUBSTITUTIONS" == *",_DRIVE_ISSUED_MAINTENANCE_ENABLED=${enabled}"* ]]
        CANDIDATE="$(cut -d= -f2 "$GITHUB_OUTPUT")"
        gcloud() { echo '{"spec":{"containers":[{"env":[{"name":"DRIVE_ISSUED_MAINTENANCE_ENABLED","value":"${mode === "on"}"}]}]}}'; }
        ${report}`;
      writeFileSync(env.GITHUB_STEP_SUMMARY, "");
      const output = execFileSync("bash", ["-euc", script], { cwd: dir, env, encoding: "utf8" });
      if (mode !== "cold") {
        execFileSync("python3", ["-c", writer.replaceAll("/tmp/", dir + "/")], { cwd: dir, env });
      }
      const path = mode === "cold" ? "prod-drive-issued.json" : "prod-release-status.json";
      expect(JSON.parse(readFileSync(join(dir, path), "utf8")), mode).toMatchObject({
        drive_issued_maintenance_requested: mode !== "off",
        drive_issued_maintenance_effective: enabled,
        drive_issued_maintenance_live: mode === "cold" ? null : mode === "on",
      });
      const deferred = mode !== "on" && mode !== "off";
      const summary = readFileSync(env.GITHUB_STEP_SUMMARY, "utf8");
      if (deferred) {
        expect(output, mode).toContain("::warning::");
        expect(summary, mode).toContain(warning);
      } else {
        expect(output, mode).toBe("");
        expect(summary, mode).toBe("");
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});
