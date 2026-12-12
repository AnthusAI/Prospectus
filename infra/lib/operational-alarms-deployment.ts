import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { OperationalAlarmsOptions } from "./operational-alarms";

export const operationalAlarmsDeployment = (
  path = fileURLToPath(new URL("../operational-alarms.json", import.meta.url)),
): OperationalAlarmsOptions | undefined => {
  const flag = JSON.parse(readFileSync(path, "utf8"));
  if (flag.enabled !== true) return undefined;
  if (typeof flag.approval !== "string" || !flag.approval.trim())
    throw new Error("infra/operational-alarms.json needs a non-empty approval before it can be enabled");
  if (typeof flag.subscriberParameterName !== "string" || !flag.subscriberParameterName.startsWith("/"))
    throw new Error("infra/operational-alarms.json subscriberParameterName must be an SSM parameter name");
  return { approval: flag.approval, subscriberParameterName: flag.subscriberParameterName };
};
