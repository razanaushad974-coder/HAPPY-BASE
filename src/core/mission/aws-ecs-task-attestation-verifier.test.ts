import assert from "node:assert/strict";
import type { ECSClient } from "@aws-sdk/client-ecs";
import { AwsEcsTaskAttestationVerifier } from "./aws-ecs-task-attestation-verifier";

async function main():Promise<void>{
  const taskId="0123456789abcdef0123456789abcdef";
  const clusterArn="arn:aws:ecs:ap-northeast-1:123456789012:cluster/happy-staging";
  const validTask={
    taskArn:`arn:aws:ecs:ap-northeast-1:123456789012:task/happy-staging/${taskId}`,
    clusterArn,
    taskDefinitionArn:"arn:aws:ecs:ap-northeast-1:123456789012:task-definition/happy-staging-worker:12",
    group:"service:happy-staging-worker",
    lastStatus:"RUNNING",
    desiredStatus:"RUNNING",
    launchType:"FARGATE",
    startedAt:new Date("2026-12-03T00:00:00.000Z"),
  };
  let response:Record<string,unknown>={tasks:[validTask],failures:[]};
  let request:unknown;
  const fakeClient={async send(command:unknown){request=command;return response;}} as unknown as ECSClient;
  const verifier=new AwsEcsTaskAttestationVerifier(fakeClient,{
    clusterArn,serviceName:"happy-staging-worker",taskDefinitionFamily:"happy-staging-worker",
  });
  assert.equal(await verifier.isExpectedRunningTask({taskId}),true);
  assert.ok(request);
  response={tasks:[{...validTask,group:"service:other"}],failures:[]};
  assert.equal(await verifier.isExpectedRunningTask({taskId}),false);
  response={tasks:[{...validTask,lastStatus:"STOPPED"}],failures:[]};
  assert.equal(await verifier.isExpectedRunningTask({taskId}),false);
  response={tasks:[],failures:[{arn:"task",reason:"MISSING"}]};
  assert.equal(await verifier.isExpectedRunningTask({taskId}),false);
  assert.equal(await verifier.isExpectedRunningTask({taskId:"not-a-task-id"}),false);
  console.log("ECS task attestation verifier tests passed.");
}
void main().catch((error:unknown)=>{console.error(error);process.exitCode=1;});
