import * as cdk from "aws-cdk-lib";
import * as apigw from "aws-cdk-lib/aws-apigatewayv2";
import * as cloudwatch from "aws-cdk-lib/aws-cloudwatch";
import * as cloudwatchActions from "aws-cdk-lib/aws-cloudwatch-actions";
import * as lambda from "aws-cdk-lib/aws-lambda";
import * as logs from "aws-cdk-lib/aws-logs";
import * as sns from "aws-cdk-lib/aws-sns";
import { Construct } from "constructs";

export interface OperationalAlarmsOptions {
  approval: string;
  subscriberParameterName: string;
}

export interface OperationalAlarmsProps extends OperationalAlarmsOptions {
  apiFunction: lambda.IFunction;
  apiGateway: apigw.IHttpApi;
  intake?: {
    handler: lambda.IFunction;
    api: apigw.IHttpApi;
    logGroup: logs.ILogGroup;
  };
  existingAlarms?: readonly cloudwatch.Alarm[];
  leadAlertAlarms?: readonly cloudwatch.Alarm[];
}

const FIVE_MINUTES = cdk.Duration.minutes(5);
const INTAKE_METRIC_NAMESPACE = "Prospectus/Intake";
const DEFERRED_OR_FAILED_EVENTS = [
  "intake_deferred",
  "review_deferred",
  "ledger_unavailable",
  "inbox_unavailable",
  "inbox_mark_failed",
  "local_capacity",
];

export class OperationalAlarms extends Construct {
  readonly topic: sns.Topic;
  readonly alarms: cloudwatch.Alarm[] = [];

  constructor(scope: Construct, id: string, props: OperationalAlarmsProps) {
    super(scope, id);
    this.topic = new sns.Topic(this, "Topic", {
      topicName: "prospectus-operations",
      displayName: "Prospectus operations",
      enforceSSL: true,
    });
    new sns.Subscription(this, "OperatorEmail", {
      topic: this.topic,
      protocol: sns.SubscriptionProtocol.EMAIL,
      endpoint: new cdk.CfnDynamicReference(
        cdk.CfnDynamicReferenceService.SSM,
        props.subscriberParameterName,
      ).toString(),
    });
    this.addFunctionAlarms("api", props.apiFunction);
    this.addHttpApiAlarm("crm-api-5xx", props.apiGateway);
    if (props.intake) {
      this.addFunctionAlarms("intake", props.intake.handler);
      this.alarm("intake-slow", {
        metric: props.intake.handler.metricDuration({ statistic: "p99", period: FIVE_MINUTES }),
        threshold: 45000,
        evaluationPeriods: 3,
        datapointsToAlarm: 2,
      });
      this.addHttpApiAlarm("intake-api-5xx", props.intake.api);
      this.addLogEventAlarm(props.intake.logGroup, {
        alarmName: "prospectus-intake-deferred",
        filterId: "DeferredOrFailed",
        metricName: "DeferredOrFailed",
        events: DEFERRED_OR_FAILED_EVENTS,
      });
      this.addLogEventAlarm(props.intake.logGroup, {
        alarmName: "prospectus-lead-alert-not-sent",
        filterId: "LeadAlertFailed",
        metricName: "LeadAlertFailed",
        events: ["lead_alert_failed"],
      });
    }
    const action = new cloudwatchActions.SnsAction(this.topic);
    for (const existing of [...(props.existingAlarms ?? []), ...(props.leadAlertAlarms ?? [])]) {
      existing.addAlarmAction(action);
      existing.addOkAction(action);
    }
  }

  private alarm(
    name: string,
    settings: {
      metric: cloudwatch.IMetric;
      threshold: number;
      evaluationPeriods?: number;
      datapointsToAlarm?: number;
    },
  ) {
    const alarm = new cloudwatch.Alarm(this, `Alarm-${name}`, {
      alarmName: `prospectus-${name}`,
      metric: settings.metric,
      threshold: settings.threshold,
      evaluationPeriods: settings.evaluationPeriods ?? 1,
      datapointsToAlarm: settings.datapointsToAlarm,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
    });
    const action = new cloudwatchActions.SnsAction(this.topic);
    alarm.addAlarmAction(action);
    alarm.addOkAction(action);
    this.alarms.push(alarm);
    return alarm;
  }

  private addFunctionAlarms(prefix: string, handler: lambda.IFunction) {
    this.alarm(`${prefix}-errors`, {
      metric: handler.metricErrors({ statistic: "Sum", period: FIVE_MINUTES }),
      threshold: 1,
    });
    this.alarm(`${prefix}-throttles`, {
      metric: handler.metricThrottles({ statistic: "Sum", period: FIVE_MINUTES }),
      threshold: 1,
    });
  }

  private addHttpApiAlarm(name: string, api: apigw.IHttpApi) {
    this.alarm(name, {
      metric: new cloudwatch.Metric({
        namespace: "AWS/ApiGateway",
        metricName: "5xx",
        dimensionsMap: { ApiId: api.apiId },
        statistic: "Sum",
        period: FIVE_MINUTES,
      }),
      threshold: 5,
    });
  }

  private addLogEventAlarm(
    logGroup: logs.ILogGroup,
    settings: { alarmName: string; filterId: string; metricName: string; events: string[] },
  ) {
    const pattern = settings.events.map((event) => `($.event = "${event}")`).join(" || ");
    new logs.MetricFilter(this, `Filter-${settings.filterId}`, {
      logGroup,
      filterPattern: logs.FilterPattern.literal(`{ ${pattern} }`),
      metricNamespace: INTAKE_METRIC_NAMESPACE,
      metricName: settings.metricName,
      metricValue: "1",
      unit: cloudwatch.Unit.COUNT,
    });
    this.alarm(settings.alarmName.replace(/^prospectus-/, ""), {
      metric: new cloudwatch.Metric({
        namespace: INTAKE_METRIC_NAMESPACE,
        metricName: settings.metricName,
        statistic: "Sum",
        period: FIVE_MINUTES,
      }),
      threshold: 1,
    });
  }
}
