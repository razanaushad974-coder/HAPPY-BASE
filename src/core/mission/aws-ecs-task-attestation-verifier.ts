import { DescribeTasksCommand, ECSClient } from "@aws-sdk/client-ecs";
import type { EcsTaskAttestationVerifier } from "./ecs-worker-identity-broker";

/** Verifies that the SigV4 principal's ECS task-session ID is currently running in one exact cluster/service/task family. */
export class AwsEcsTaskAttestationVerifier implements EcsTaskAttestationVerifier {
  constructor(
    private readonly client:ECSClient,
    private readonly expected:{
      readonly clusterArn:string;
      readonly serviceName:string;
      readonly taskDefinitionFamily:string;
    },
  ){}

  async isExpectedRunningTask(input:{readonly taskId:string}):Promise<boolean>{
    if(!/^[a-f0-9]{32}$/i.test(input.taskId) ||
       !/^arn:aws:ecs:[a-z0-9-]+:\d{12}:cluster\/[A-Za-z0-9_-]+$/.test(this.expected.clusterArn) ||
       !/^[A-Za-z0-9_-]{1,255}$/.test(this.expected.serviceName) ||
       !/^[A-Za-z0-9_-]{1,255}$/.test(this.expected.taskDefinitionFamily)) return false;
    const result=await this.client.send(new DescribeTasksCommand({
      cluster:this.expected.clusterArn,
      tasks:[input.taskId],
    }));
    if(result.failures?.length || result.tasks?.length!==1)return false;
    const task=result.tasks[0];
    return task.lastStatus==="RUNNING" &&
      task.desiredStatus==="RUNNING" &&
      task.launchType==="FARGATE" &&
      task.clusterArn===this.expected.clusterArn &&
      task.group===`service:${this.expected.serviceName}` &&
      typeof task.taskDefinitionArn==="string" &&
      task.taskDefinitionArn.includes(`:task-definition/${this.expected.taskDefinitionFamily}:`) &&
      typeof task.taskArn==="string" &&
      task.taskArn.endsWith(`/${input.taskId}`) &&
      task.startedAt instanceof Date;
  }
}
