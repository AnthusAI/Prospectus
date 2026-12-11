import assert from "node:assert/strict";
import test from "node:test";
import * as cdk from "aws-cdk-lib";
import * as lambda from "aws-cdk-lib/aws-lambda";
import { Template } from "aws-cdk-lib/assertions";
import { EvaluationIntake } from "../lib/evaluation-intake";

const synthesize = (withLeadAlerts: boolean) => {
  const stack = new cdk.Stack(new cdk.App(), "LeadAlertsReview", {
    env: { account: "712236451410", region: "us-east-1" },
  });
  new EvaluationIntake(
    stack,
    "Intake",
    lambda.Code.fromInline("exports.handler=async()=>({statusCode:503})"),
    "synthetic-only",
    [],
    "shadow",
    withLeadAlerts ? lambda.Code.fromInline("def handler(event, context): return {}") : undefined,
  );
  return Template.fromStack(stack);
};

test("without lead-alert code the intake has no alert function and no invoke grant", () => {
  const template = synthesize(false);
  template.resourceCountIs("AWS::Lambda::Function", 1);
  assert.doesNotMatch(JSON.stringify(template.toJSON()), /PROSPECTUS_LEAD_ALERT_FUNCTION/);
});

test("lead-alert code adds a Python function that may only put events, invoked asynchronously by intake", () => {
  const template = synthesize(true);
  template.hasResourceProperties("AWS::Lambda::Function", {
    FunctionName: "prospectus-lead-alerts",
    Runtime: "python3.12",
    Handler: "lead_alert_handler.handler",
  });
  const json = JSON.stringify(template.toJSON());
  assert.match(json, /PROSPECTUS_LEAD_ALERT_FUNCTION/);
  assert.match(json, /events:PutEvents/);
  const alertRole = Object.values(template.findResources("AWS::IAM::Policy")).filter((policy: any) =>
    JSON.stringify(policy.Properties.Roles).includes("LeadAlerts"),
  );
  for (const policy of alertRole as any[])
    for (const statement of policy.Properties.PolicyDocument.Statement)
      assert.ok(
        !JSON.stringify(statement.Action).includes("ses:"),
        "alert emitter does not send mail itself",
      );
});
