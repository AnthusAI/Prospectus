import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";

const { enabled } = JSON.parse(readFileSync("lead-alerts-deployment.json", "utf8"));
if (enabled !== true) {
  console.log("Lead alerts are not enabled; skipping the package build.");
  process.exit(0);
}
execFileSync("python3", ["-I", "lead-alerts/build_lambda_package.py", ".artifacts/lead-alerts"], {
  stdio: "inherit",
});
if (!existsSync(".artifacts/lead-alerts/lead_alert_handler.py"))
  throw new Error("The lead alerts build did not produce lead_alert_handler.py");
