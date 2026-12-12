import assert from "node:assert/strict";
import { generateKeyPairSync, sign as signBytes } from "node:crypto";
import { EcsWorkerIdentityBroker,matchesExpectedTaskRole,type EcsBrokerChallengeStore,type EcsBrokerSigningKey } from "./ecs-worker-identity-broker";
import { JwksOidcWorkerCredentialVerifier } from "./jwks-oidc-worker-credential-verifier";

async function main():Promise<void>{
  const role="arn:aws:iam::123456789012:role/happy/staging-worker";
  const principal="arn:aws:sts::123456789012:assumed-role/staging-worker/0123456789abcdef0123456789abcdef";
  assert.equal(matchesExpectedTaskRole(principal,role),true);
  assert.equal(matchesExpectedTaskRole("arn:aws:sts::123456789012:assumed-role/staging-worker/other/extra",role),false);
  assert.equal(matchesExpectedTaskRole("arn:aws:sts::999999999999:assumed-role/staging-worker/session",role),false);
  assert.equal(matchesExpectedTaskRole("arn:aws:iam::123456789012:role/happy/other",role),false);

  class MemoryStore implements EcsBrokerChallengeStore{
    rows=new Map<string,{principalArn:string;nonceHash:string;expiresAt:number}>();
    async create(x:{challengeId:string;principalArn:string;nonceHash:string;expiresAt:number}){if(this.rows.has(x.challengeId))throw Error("DUP");this.rows.set(x.challengeId,x);}
    async consume(x:{challengeId:string;principalArn:string;nonceHash:string;now:number}){
      const v=this.rows.get(x.challengeId);
      if(!v||v.principalArn!==x.principalArn||v.nonceHash!==x.nonceHash||v.expiresAt<=x.now)return false;
      this.rows.delete(x.challengeId);return true;
    }
  }
  const pair=generateKeyPairSync("rsa",{modulusLength:2048});
  class TestSigningKey implements EcsBrokerSigningKey{
    async signRs256(input:Uint8Array){return signBytes("RSA-SHA256",Buffer.from(input),pair.privateKey);}
    async getPublicJwk(){
      const jwk=pair.publicKey.export({format:"jwk"});
      if(typeof jwk.n!=="string"||typeof jwk.e!=="string")throw Error("bad jwk");
      return {kid:"test-key",n:jwk.n,e:jwk.e};
    }
  }
  let now=1_800_000_000_000;
  let randomCounter=0;
  const randomBytes=(size:number)=>Buffer.alloc(size,++randomCounter);
  const store=new MemoryStore(),key=new TestSigningKey();
  let taskAttestationAllowed=true;
  const attestationCalls:string[]=[];
  const taskAttestation={async isExpectedRunningTask(input:{readonly taskId:string}){attestationCalls.push(input.taskId);return taskAttestationAllowed;}};
  const broker=new EcsWorkerIdentityBroker(store,key,{
    issuer:"https://broker.staging.example",audience:"happy-worker-staging",environment:"staging",
    ownerId:"staging-owner",projectId:"happy-worker",subject:"happy:worker:staging",
    allowedTaskRoleArn:role,expectedClusterArn:"arn:aws:ecs:ap-northeast-1:123456789012:cluster/happy-staging",
    expectedServiceName:"happy-staging-worker",expectedTaskDefinitionFamily:"happy-staging-worker",
    capabilities:["DATABASE","VERIFY"],now:()=>now,randomBytes,
  },taskAttestation);
  const event=(path:string,body:unknown={protocol:"happy-worker-identity-v1"},userArn=principal)=>({
    path:"/staging"+path,resource:path,httpMethod:"POST",body:JSON.stringify(body),requestContext:{identity:{userArn}},
  });
  const parse=(r:{body:string})=>JSON.parse(r.body) as Record<string,unknown>;

  const denied=await broker.handle(event("/challenge",undefined,"arn:aws:iam::123456789012:user/human"));
  assert.equal(denied.statusCode,403);
  taskAttestationAllowed=false;
  assert.equal((await broker.handle(event("/challenge"))).statusCode,403,"non-running or wrong ECS service task must be denied");
  taskAttestationAllowed=true;
  const issued=await broker.handle(event("/challenge"));
  assert.ok(attestationCalls.includes("0123456789abcdef0123456789abcdef"));
  assert.equal(issued.statusCode,200);
  const challenge=parse(issued);
  assert.equal(typeof challenge.nonce,"string");
  const credentialResponse=await broker.handle(event("/credential",{
    protocol:"happy-worker-identity-v1",challengeId:challenge.challengeId,nonce:challenge.nonce,
  }));
  assert.equal(credentialResponse.statusCode,200);
  const credential=parse(credentialResponse).credential as string;
  assert.equal(typeof credential,"string");
  assert.equal(credential.split(".").length,3);

  const jwks=await broker.handle({path:"/jwks",httpMethod:"GET"});
  assert.equal(jwks.statusCode,200);
  const verifier=new JwksOidcWorkerCredentialVerifier({
    issuer:"https://broker.staging.example",audience:"happy-worker-staging",
    jwksUri:"https://broker.staging.example/jwks",environment:"staging",
    expectedSubject:"happy:worker:staging",
    expectedWorkloadClaims:{ownerId:"staging-owner",projectId:"happy-worker",environment:"staging"},
    maxTokenLifetimeSeconds:300,capabilities:["DATABASE","VERIFY"],now:()=>now,
  },async()=>({ok:true,status:200,json:async()=>parse(jwks)}));
  const verified=await verifier.verifyCredential(credential);
  assert.ok(verified,"broker-issued RS256 token must verify against the broker JWKS");
  assert.equal(verified.subject,"happy:worker:staging");
  assert.equal(verified.issuer,"https://broker.staging.example");
  assert.deepEqual(verified.capabilities,["DATABASE","VERIFY"]);
  const capabilityMismatchVerifier=new JwksOidcWorkerCredentialVerifier({
    issuer:"https://broker.staging.example",audience:"happy-worker-staging",
    jwksUri:"https://broker.staging.example/jwks",environment:"staging",
    expectedSubject:"happy:worker:staging",
    expectedWorkloadClaims:{ownerId:"staging-owner",projectId:"happy-worker",environment:"staging"},
    maxTokenLifetimeSeconds:300,capabilities:["DATABASE"],now:()=>now,
  },async()=>({ok:true,status:200,json:async()=>parse(jwks)}));
  assert.equal(await capabilityMismatchVerifier.verifyCredential(credential),null,
    "signed capabilities must match the server-side verifier allowlist");

  const replay=await broker.handle(event("/credential",{
    protocol:"happy-worker-identity-v1",challengeId:challenge.challengeId,nonce:challenge.nonce,
  }));
  assert.equal(replay.statusCode,401);
  const wrongPrincipalChallenge=await broker.handle(event("/challenge"));
  const c=parse(wrongPrincipalChallenge);
  const wrongPrincipal=await broker.handle(event("/credential",{
    protocol:"happy-worker-identity-v1",challengeId:c.challengeId,nonce:c.nonce,
  },"arn:aws:iam::123456789012:user/attacker"));
  assert.equal(wrongPrincipal.statusCode,403);

  const expiredChallenge=await broker.handle(event("/challenge"));
  const expired=parse(expiredChallenge);
  now+=61_000;
  const expiredResult=await broker.handle(event("/credential",{
    protocol:"happy-worker-identity-v1",challengeId:expired.challengeId,nonce:expired.nonce,
  }));
  assert.equal(expiredResult.statusCode,401);
  assert.equal((await broker.handle({path:"/unknown",httpMethod:"GET"})).statusCode,404);
  console.log("ECS identity broker and RS256/JWKS integration tests passed.");
}
void main().catch((error:unknown)=>{console.error(error);process.exitCode=1;});
