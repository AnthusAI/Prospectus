import * as cdk from "aws-cdk-lib";
import * as iam from "aws-cdk-lib/aws-iam";
import * as lambda from "aws-cdk-lib/aws-lambda";
import * as logs from "aws-cdk-lib/aws-logs";
import { Construct } from "constructs";

export const LEAD_ALERTS_FUNCTION_NAME = "prospectus-lead-alerts";

/** The Caducus lead-alert emitter: turns an intake request into a "Notification Requested" event. */
export class LeadAlerts extends Construct {
  readonly function: lambda.Function;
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
    });
  }
}
