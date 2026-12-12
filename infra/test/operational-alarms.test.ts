import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import * as cdk from "aws-cdk-lib";
import { Template } from "aws-cdk-lib/assertions";
import * as cloudwatch from "aws-cdk-lib/aws-cloudwatch";
import * as lambda from "aws-cdk-lib/aws-lambda";
import * as s3 from "aws-cdk-lib/aws-s3";
import { OperationalAlarms } from "../lib/operational-alarms";
import { operationalAlarmsDeployment } from "../lib/operational-alarms-deployment";
import { ProspectusBackend } from "../lib/prospectus-backend";
import { TARGET_ACCOUNT, TARGET_REGION } from "../lib/scope";

const SUBSCRIBER_PARAMETER_NAME = "/prospectus/operations/alarm-email";
const ENABLED_OPTIONS = {
  approval: "Approved for a test.",
  subscriberParameterName: SUBSCRIBER_PARAMETER_NAME,
};

const synthesize = (options?: typeof ENABLED_OPTIONS, withIntake = true) => {
  const stack = new cdk.Stack(new cdk.App(), "AlarmsReview", {
    env: { account: TARGET_ACCOUNT, region: TARGET_REGION },
  });
  new ProspectusBackend(
    stack,
    "Prospectus",
    lambda.Code.fromBucket(s3.Bucket.fromBucketName(stack, "Artifact", "review-only-artifact"), "crm.zip"),
    withIntake ? lambda.Code.fromInline("exports.handler=async()=>({statusCode:503})") : undefined,
    undefined,
    "synthetic-only",
    [],
    undefined,
    "shadow",
    undefined,
    undefined,
    options,
  );
  return Template.fromStack(stack);
};

const alarmsByName = (template: Template) =>
  Object.fromEntries(
    Object.values(template.findResources("AWS::CloudWatch::Alarm")).map((resource: any) => [
      resource.Properties.AlarmName,
      resource.Properties,
    ]),
  );

// features/operational-alarms.feature
test("while the flag is disabled the template is identical to one without alarm options", () => {
  const reference = JSON.stringify(synthesize(undefined).toJSON());
  assert.equal(JSON.stringify(synthesize(undefined).toJSON()), reference);
  assert.doesNotMatch(reference, /prospectus-operations|AWS::SNS::Topic|AWS::Logs::MetricFilter/);
  assert.equal(operationalAlarmsDeployment(), undefined, "the checked-in flag ships disabled");
});

test("the flag needs a recorded approval and a parameter name", () => {
  const directory = mkdtempSync(join(tmpdir(), "alarm-flag-"));
  try {
    const flagFile = join(directory, "flag.json");
    const write = (value: unknown) => writeFileSync(flagFile, JSON.stringify(value));
    write({ enabled: true, approval: "", subscriberParameterName: SUBSCRIBER_PARAMETER_NAME });
    assert.throws(() => operationalAlarmsDeployment(flagFile), /approval/);
    write({ enabled: true, approval: null, subscriberParameterName: SUBSCRIBER_PARAMETER_NAME });
    assert.throws(() => operationalAlarmsDeployment(flagFile), /approval/);
    write({ enabled: true, approval: "Approved.", subscriberParameterName: "no-slash" });
    assert.throws(() => operationalAlarmsDeployment(flagFile), /subscriberParameterName/);
    write({ enabled: true, approval: "Approved.", subscriberParameterName: SUBSCRIBER_PARAMETER_NAME });
    assert.deepEqual(operationalAlarmsDeployment(flagFile), {
      approval: "Approved.",
      subscriberParameterName: SUBSCRIBER_PARAMETER_NAME,
    });
  } finally {
    rmSync(directory, { recursive: true });
  }
});

test("the topic is SSL only and has one email subscription whose endpoint is an SSM dynamic reference", () => {
  const template = synthesize(ENABLED_OPTIONS);
  template.resourceCountIs("AWS::SNS::Topic", 1);
  template.hasResourceProperties("AWS::SNS::Topic", { TopicName: "prospectus-operations" });
  template.resourceCountIs("AWS::SNS::Subscription", 1);
  template.hasResourceProperties("AWS::SNS::Subscription", {
    Protocol: "email",
    Endpoint: `{{resolve:ssm:${SUBSCRIBER_PARAMETER_NAME}}}`,
  });
  const topicPolicy = JSON.stringify(template.findResources("AWS::SNS::TopicPolicy"));
  assert.match(topicPolicy, /aws:SecureTransport/);
  assert.doesNotMatch(JSON.stringify(template.toJSON()), /[\w.+-]+@[\w-]+\.[\w.-]+/);
});

test("alarms exist with the specified metrics, thresholds, periods and actions", () => {
  const template = synthesize(ENABLED_OPTIONS);
  const alarms = alarmsByName(template);
  assert.deepEqual(Object.keys(alarms).sort(), [
    "prospectus-api-errors",
    "prospectus-api-throttles",
    "prospectus-crm-api-5xx",
    "prospectus-intake-api-5xx",
    "prospectus-intake-deferred",
    "prospectus-intake-errors",
    "prospectus-intake-slow",
    "prospectus-intake-throttles",
    "prospectus-lead-alert-not-sent",
  ]);
  const expectations: Record<string, Record<string, unknown>> = {
    "prospectus-api-errors": {
      MetricName: "Errors",
      Namespace: "AWS/Lambda",
      Statistic: "Sum",
      Threshold: 1,
    },
    "prospectus-intake-errors": {
      MetricName: "Errors",
      Namespace: "AWS/Lambda",
      Statistic: "Sum",
      Threshold: 1,
    },
    "prospectus-api-throttles": {
      MetricName: "Throttles",
      Namespace: "AWS/Lambda",
      Statistic: "Sum",
      Threshold: 1,
    },
    "prospectus-intake-throttles": {
      MetricName: "Throttles",
      Namespace: "AWS/Lambda",
      Statistic: "Sum",
      Threshold: 1,
    },
    "prospectus-intake-slow": {
      MetricName: "Duration",
      Namespace: "AWS/Lambda",
      ExtendedStatistic: "p99",
      Threshold: 45000,
      EvaluationPeriods: 3,
      DatapointsToAlarm: 2,
    },
    "prospectus-crm-api-5xx": {
      MetricName: "5xx",
      Namespace: "AWS/ApiGateway",
      Statistic: "Sum",
      Threshold: 5,
    },
    "prospectus-intake-api-5xx": {
      MetricName: "5xx",
      Namespace: "AWS/ApiGateway",
      Statistic: "Sum",
      Threshold: 5,
    },
    "prospectus-intake-deferred": {
      MetricName: "DeferredOrFailed",
      Namespace: "Prospectus/Intake",
      Statistic: "Sum",
      Threshold: 1,
    },
    "prospectus-lead-alert-not-sent": {
      MetricName: "LeadAlertFailed",
      Namespace: "Prospectus/Intake",
      Statistic: "Sum",
      Threshold: 1,
    },
  };
  for (const [name, expected] of Object.entries(expectations)) {
    const alarm = alarms[name];
    assert.equal(alarm.Period, 300, name);
    assert.equal(alarm.TreatMissingData, "notBreaching", name);
    assert.equal(alarm.ComparisonOperator, "GreaterThanOrEqualToThreshold", name);
    assert.equal(alarm.AlarmActions.length, 1, name);
    assert.equal(alarm.OKActions.length, 1, name);
    for (const [key, value] of Object.entries({ EvaluationPeriods: 1, ...expected }))
      assert.deepEqual(alarm[key], value, `${name} ${key}`);
  }
});

test("metric filters read the intake log group with the specified patterns", () => {
  const template = synthesize(ENABLED_OPTIONS);
  template.resourceCountIs("AWS::Logs::MetricFilter", 2);
  template.hasResourceProperties("AWS::Logs::MetricFilter", {
    LogGroupName: "/aws/lambda/prospectus-intake-evaluation",
    FilterPattern:
      '{ ($.event = "intake_deferred") || ($.event = "review_deferred") || ($.event = "ledger_unavailable") || ($.event = "inbox_unavailable") || ($.event = "inbox_mark_failed") || ($.event = "local_capacity") }',
    MetricTransformations: [
      {
        MetricNamespace: "Prospectus/Intake",
        MetricName: "DeferredOrFailed",
        MetricValue: "1",
        Unit: "Count",
      },
    ],
  });
  template.hasResourceProperties("AWS::Logs::MetricFilter", {
    FilterPattern: '{ ($.event = "lead_alert_failed") }',
    MetricTransformations: [
      {
        MetricNamespace: "Prospectus/Intake",
        MetricName: "LeadAlertFailed",
        MetricValue: "1",
        Unit: "Count",
      },
    ],
  });
});

test("enabling alarms adds no function and no runtime role statement", () => {
  const before = synthesize(undefined).toJSON();
  const after = synthesize(ENABLED_OPTIONS).toJSON();
  const countOf = (template: any, type: string) =>
    Object.values(template.Resources).filter((resource: any) => resource.Type === type).length;
  assert.equal(countOf(after, "AWS::Lambda::Function"), countOf(before, "AWS::Lambda::Function"));
  assert.equal(countOf(after, "AWS::IAM::Role"), countOf(before, "AWS::IAM::Role"));
  for (const [id, resource] of Object.entries(before.Resources as Record<string, any>)) {
    if (resource.Type === "AWS::IAM::Policy" || resource.Type === "AWS::IAM::Role")
      assert.deepEqual(after.Resources[id], resource, id);
  }
});

test("without the intake runtime only the API alarms exist", () => {
  const alarms = alarmsByName(synthesize(ENABLED_OPTIONS, false));
  assert.deepEqual(Object.keys(alarms).sort(), [
    "prospectus-api-errors",
    "prospectus-api-throttles",
    "prospectus-crm-api-5xx",
  ]);
});

test("existing alarms handed to the construct notify the same topic", () => {
  const stack = new cdk.Stack(new cdk.App(), "ExistingAlarms", {
    env: { account: TARGET_ACCOUNT, region: TARGET_REGION },
  });
  const existing = new cloudwatch.Alarm(stack, "Existing", {
    metric: new cloudwatch.Metric({ namespace: "Example", metricName: "Example" }),
    threshold: 1,
    evaluationPeriods: 1,
  });
  const functionUnderWatch = new lambda.Function(stack, "Fn", {
    runtime: lambda.Runtime.NODEJS_24_X,
    handler: "index.handler",
    code: lambda.Code.fromInline("exports.handler=async()=>({})"),
  });
  const api = new cdk.aws_apigatewayv2.HttpApi(stack, "Api");
  new OperationalAlarms(stack, "Alarms", {
    ...ENABLED_OPTIONS,
    apiFunction: functionUnderWatch,
    apiGateway: api,
    existingAlarms: [existing],
  });
  const template = Template.fromStack(stack);
  const notifying = Object.values(template.findResources("AWS::CloudWatch::Alarm")).filter(
    (resource: any) =>
      resource.Properties.AlarmActions?.length === 1 && resource.Properties.OKActions?.length === 1,
  );
  assert.equal(notifying.length, 4);
});

test("the checked-in flag file carries no address", () => {
  const flagText = readFileSync(new URL("../operational-alarms.json", import.meta.url), "utf8");
  assert.doesNotMatch(flagText, /@/);
  assert.deepEqual(JSON.parse(flagText), {
    enabled: false,
    approval: null,
    subscriberParameterName: SUBSCRIBER_PARAMETER_NAME,
  });
});
