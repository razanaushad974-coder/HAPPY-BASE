import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { KMSClient } from "@aws-sdk/client-kms";
import { ECSClient } from "@aws-sdk/client-ecs";
import {
  DynamoDbEcsBrokerChallengeStore,KmsEcsBrokerSigningKey,
} from "./aws-ecs-identity-broker-adapters";
import { EcsWorkerIdentityBroker,type ApiGatewayRestEvent } from "./ecs-worker-identity-broker";
import type { WorkerCapability } from "./trusted-worker-identity";
import { AwsEcsTaskAttestationVerifier } from "./aws-ecs-task-attestation-verifier";

const region=process.env.AWS_REGION??"";
const tableName=process.env.HAPPY_ECS_BROKER_CHALLENGE_TABLE??"";
const keyId=process.env.HAPPY_ECS_BROKER_KMS_KEY_ARN??"";
const config={
  issuer:process.env.HAPPY_ECS_BROKER_ISSUER??"",
  audience:process.env.HAPPY_ECS_BROKER_AUDIENCE??"",
  environment:process.env.HAPPY_ECS_BROKER_ENVIRONMENT??"",
  ownerId:process.env.HAPPY_ECS_BROKER_OWNER_ID??"",
  projectId:process.env.HAPPY_ECS_BROKER_PROJECT_ID??"",
  subject:process.env.HAPPY_ECS_BROKER_SUBJECT??"",
  allowedTaskRoleArn:process.env.HAPPY_ECS_BROKER_ALLOWED_TASK_ROLE_ARN??"",
  expectedClusterArn:process.env.HAPPY_ECS_BROKER_CLUSTER_ARN??"",
  expectedServiceName:process.env.HAPPY_ECS_BROKER_SERVICE_NAME??"",
  expectedTaskDefinitionFamily:process.env.HAPPY_ECS_BROKER_TASK_DEFINITION_FAMILY??"",
  capabilities:(process.env.HAPPY_ECS_BROKER_CAPABILITIES??"").split(",").filter(Boolean) as WorkerCapability[],
  challengeTtlSeconds:60,
  credentialTtlSeconds:300,
};
const clientsReady=!!region&&!!tableName&&!!keyId;
const ddb=clientsReady?new DynamoDBClient({region,maxAttempts:2}):null;
const kms=clientsReady?new KMSClient({region,maxAttempts:2}):null;
const ecs=clientsReady?new ECSClient({region,maxAttempts:2}):null;
const broker=ddb&&kms&&ecs?new EcsWorkerIdentityBroker(
  new DynamoDbEcsBrokerChallengeStore(ddb,tableName),
  new KmsEcsBrokerSigningKey(kms,keyId),
  config,
  new AwsEcsTaskAttestationVerifier(ecs,{
    clusterArn:config.expectedClusterArn,
    serviceName:config.expectedServiceName,
    taskDefinitionFamily:config.expectedTaskDefinitionFamily,
  }),
):null;

/** API Gateway REST API Lambda proxy handler. Do not expose this Lambda via a Function URL. */
export async function handler(event:ApiGatewayRestEvent):Promise<unknown>{
  if(!broker)return {statusCode:503,headers:{"content-type":"application/json"},body:'{"error":"BROKER_NOT_CONFIGURED"}'};
  return broker.handle(event);
}
