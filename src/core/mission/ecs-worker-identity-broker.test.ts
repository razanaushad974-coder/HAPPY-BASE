import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { EcsWorkerIdentityBroker,matchesExpectedTaskRole,type EcsBrokerChallengeStore,type EcsBrokerSigningKey } from "./ecs-worker-identity-broker";

const role="arn:aws:iam::123456789012:role/happy/staging-worker";
const principal="arn:aws:sts::123456789012:assumed-role/happy/staging-worker/task-session-123";
assert.equal(matchesExpectedTaskRole(principal,role),true);
assert.equal(matchesExpectedTaskRole("arn:aws:sts::123456789012:assumed-role/happy/staging-worker/other/extra",role),false);
assert.equal(matchesExpectedTaskRole("arn:aws:sts::999999999999:assumed-role/happy/staging-worker/session",role),false);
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
class FakeKey implements EcsBrokerSigningKey{
  lastInput="";
  async signRs256(input:Uint8Array){this.lastInput=Buffer.from(input).toString();return Buffer.from("signature-bytes");}
  async getPublicJwk(){return {kid:"test-key",n:"public-modulus",e:"AQAB"};}
}
let now=1_800_000_000_000;
let randomCounter=0;
const randomBytes=(size:number)=>Buffer.alloc(size,++randomCounter);
const store=new MemoryStore(),key=new FakeKey();
const broker=new EcsWorkerIdentityBroker(store,key,{
  issuer:"https://broker.staging.example",audience:"happy-worker-staging",environment:"staging",
  ownerId:"staging-owner",projectId:"happy-worker",subject:"happy:worker:staging",
  allowedTaskRoleArn:role,capabilities:["DATABASE","VERIFY"],now:()=>now,randomBytes,
});
const event=(path:string,body:unknown={protocol:"happy-worker-identity-v1"},userArn=principal)=>({
  path,httpMethod:"POST",body:JSON.stringify(body),requestContext:{identity:{userArn}},
});
const parse=(r:{body:string})=>JSON.parse(r.body) as Record<string,unknown>;

const denied=await broker.handle(event("/challenge",undefined,"arn:aws:iam::123456789012:user/human"));
assert.equal(denied.statusCode,403);
const issued=await broker.handle(event("/challenge"));
assert.equal(issued.statusCode,200);
const challenge=parse(issued);
assert.equal(typeof challenge.nonce,"string");
const credentialResponse=await broker.handle(event("/credential",{
  protocol:"happy-worker-identity-v1",challengeId:challenge.challengeId,nonce:challenge.nonce,
}));
assert.equal(credentialResponse.statusCode,200);
const credential=parse(credentialResponse).credential as string;
assert.equal(typeof credential,"string");
const parts=key.lastInput.split(".");
assert.equal(parts.length,2);
const payload=JSON.parse(Buffer.from(parts[1],"base64url").toString()) as Record<string,unknown>;
assert.equal(payload.iss,"https://broker.staging.example");
assert.equal(payload.aud,"happy-worker-staging");
assert.equal(payload.sub,"happy:worker:staging");
assert.equal(payload.environment,"staging");
assert.equal(payload.exp,payload.iat as number+300);
assert.deepEqual(payload.capabilities,["DATABASE","VERIFY"]);
assert.equal(credential.split(".").length,3);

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

const jwks=await broker.handle({path:"/jwks",httpMethod:"GET"});
assert.equal(jwks.statusCode,200);
assert.equal((parse(jwks).keys as unknown[]).length,1);
assert.equal((await broker.handle({path:"/unknown",httpMethod:"GET"})).statusCode,404);
console.log("ECS identity broker contract tests passed.");
