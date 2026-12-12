import * as cdk from "aws-cdk-lib";
import * as cloudwatch from "aws-cdk-lib/aws-cloudwatch";
import * as iam from "aws-cdk-lib/aws-iam";
import * as destinations from "aws-cdk-lib/aws-lambda-destinations";
import * as lambda from "aws-cdk-lib/aws-lambda";
import * as logs from "aws-cdk-lib/aws-logs";
import * as sqs from "aws-cdk-lib/aws-sqs";
import { Construct } from "constructs";

export const LEAD_ALERTS_FUNCTION_NAME = "prospectus-lead-alerts";
export const LEAD_ALERT_FAILURE_QUEUE_NAME = "prospectus-lead-alert-failures";
export const LEAD_ALERT_ERRORS_ALARM_NAME = "prospectus-lead-alerts-errors";
export const LEAD_ALERT_FAILURES_VISIBLE_ALARM_NAME = "prospectus-lead-alert-failures-visible";

/** The Caducus lead-alert emitter: turns an intake request into a "Notification Requested" event. */
export class LeadAlerts extends Construct {
  readonly function: lambda.Function;
  readonly failureQueue: sqs.Queue;
  readonly errorsAlarm: cloudwatch.Alarm;
  readonly failuresVisibleAlarm: cloudwatch.Alarm;
  constructor(scope: Construct, id: string, code: lambda.Code) {
    super(scope, id);
    const logGroup = new logs.LogGroup(this, "Logs", {
      logGroupName: `/aws/lambda/${LEAD_ALERTS_FUNCTION_NAME}`,
      retention: logs.RetentionDays.ONE_MONTH,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
    const role = new iam.Role(this, "Role", {
      roleName: LEAD_ALERTS_FUNCTION_NAME,
      assumedBy: new iam.ServicePrincipal("lambda.amazonaws.com"),
    });
    role.addToPolicy(
      new iam.PolicyStatement({
        actions: ["logs:CreateLogStream", "logs:PutLogEvents"],
        resources: [logGroup.logGroupArn],
      }),
    );
    role.addToPolicy(
      new iam.PolicyStatement({
        actions: ["events:PutEvents"],
        resources: [`arn:aws:events:${cdk.Aws.REGION}:${cdk.Aws.ACCOUNT_ID}:event-bus/default`],
      }),
    );
    this.failureQueue = new sqs.Queue(this, "FailureQueue", {
      queueName: LEAD_ALERT_FAILURE_QUEUE_NAME,
      encryption: sqs.QueueEncryption.SQS_MANAGED,
      enforceSSL: true,
      retentionPeriod: cdk.Duration.days(14),
      removalPolicy: cdk.RemovalPolicy.RETAIN,
    });
    this.function = new lambda.Function(this, "Function", {
      functionName: LEAD_ALERTS_FUNCTION_NAME,
      runtime: lambda.Runtime.PYTHON_3_12,
      architecture: lambda.Architecture.X86_64,
      description: "Emits one Caducus operator notification for each new lead that looks real.",
      handler: "lead_alert_handler.handler",
      code,
      role,
      logGroup,
      memorySize: 256,
      timeout: cdk.Duration.seconds(10),
      retryAttempts: 2,
      onFailure: new destinations.SqsDestination(this.failureQueue),
    });
    this.errorsAlarm = new cloudwatch.Alarm(this, "ErrorsAlarm", {
      alarmName: LEAD_ALERT_ERRORS_ALARM_NAME,
      metric: this.function.metricErrors({ period: cdk.Duration.minutes(5), statistic: "Sum" }),
      threshold: 1,
      evaluationPeriods: 1,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
    });
    this.failuresVisibleAlarm = new cloudwatch.Alarm(this, "FailuresVisibleAlarm", {
      alarmName: LEAD_ALERT_FAILURES_VISIBLE_ALARM_NAME,
      metric: this.failureQueue.metricApproximateNumberOfMessagesVisible({
        period: cdk.Duration.minutes(5),
        statistic: "Maximum",
      }),
      threshold: 1,
      evaluationPeriods: 1,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
    });
  }
}
