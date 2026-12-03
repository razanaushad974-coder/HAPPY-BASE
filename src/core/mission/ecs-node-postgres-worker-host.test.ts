import assert from "node:assert/strict";
import type { AsyncTenantPersistenceAdapter } from "../persistence/async-tenant-repository";
import type { PgPoolLike } from "../persistence/adapters/postgres-tenant-adapter";
import type { IdempotentDispatchProvider } from "./durable-dispatch-worker-contract";
import {
  runEcsNodePostgresWorkerHost,
  type EcsWorkerAwsRuntimePorts,
  type EcsWorkerPgPoolFactory,
} from "./ecs-node-postgres-worker-host";

async function main():Promise<void>{
  let closed=0;
  let poolCreated=0;
  const noSecretAws:EcsWorkerAwsRuntimePorts={
    identityProvider:{async getVerifiedWorkerIdentity(){return {status:"NOT_CONNECTED"};}},
    databaseSecretReader:{async readDatabaseUrl(){return null;}},
    close(){closed+=1;},
  };
  const unusedPoolFactory:EcsWorkerPgPoolFactory={
    create(){poolCreated+=1;throw new Error("pool must not be created without a secret");},
  };
  const provider:IdempotentDispatchProvider={
    providerId:"ecs-host-test",
    supportsIdempotencyKeys:true,
    async dispatch(){return {kind:"ACKNOWLEDGED",provider:"ecs-host-test",providerRequestId:"unused",response:{}};},
  };
  const tenantPersistence={} as unknown as AsyncTenantPersistenceAdapter;
  const signals={on(){},off(){}};
  const missing=await runEcsNodePostgresWorkerHost({
    aws:noSecretAws,poolFactory:unusedPoolFactory,expectedLoginRole:"happy_worker_dispatch",
    signals,tenantPersistence,provider,operation:"PENDING_DISPATCH",maxTenants:1,
  });
  assert.deepEqual(missing,{status:"NOT_CONNECTED",reason:"DATABASE_SECRET_UNAVAILABLE"});
  assert.equal(poolCreated,0);
  assert.equal(closed,1);

  let secondClosed=0;
  let secondPoolClosed=0;
  let connects=0;
  let poolConfig:unknown;
  const pool:PgPoolLike & {end():Promise<void>} = {
    async connect(){connects+=1;throw new Error("unverified identity must not open PostgreSQL");},
    async end(){secondPoolClosed+=1;},
  };
  const aws:EcsWorkerAwsRuntimePorts={
    identityProvider:{async getVerifiedWorkerIdentity(){return {status:"NOT_CONNECTED"};}},
    databaseSecretReader:{async readDatabaseUrl(){return "postgresql://worker:secret@db.example:5432/happy?sslmode=verify-full";}},
    close(){secondClosed+=1;},
  };
  const poolFactory:EcsWorkerPgPoolFactory={
    create(input){poolConfig=input;return pool;},
  };
  const result=await runEcsNodePostgresWorkerHost({
    aws,poolFactory,expectedLoginRole:"happy_worker_dispatch",signals,
    tenantPersistence,provider,operation:"PENDING_DISPATCH",maxTenants:1,
  });
  assert.equal(result.status,"COMPLETED");
  if(result.status==="COMPLETED"){
    assert.equal(result.process.batch.status,"NOT_CONNECTED");
  }
  assert.equal((poolConfig as {max:number}).max,1);
  assert.equal((poolConfig as {connectionTimeoutMillis:number}).connectionTimeoutMillis,5_000);
  assert.equal(connects,0);
  assert.equal(secondPoolClosed,1,"the bounded host must close the one-connection pool");
  assert.equal(secondClosed,1,"the AWS SDK clients must close after the host returns");

  console.log("ECS Node PostgreSQL host composition fail-closed tests passed.");
}
void main().catch((error:unknown)=>{console.error(error);process.exitCode=1;});
