import { createHash, randomBytes } from "node:crypto";
import type { WorkerCapability } from "./trusted-worker-identity";

export interface EcsBrokerChallengeStore {
  create(input: { challengeId: string; principalArn: string; nonceHash: string; expiresAt: number }): Promise<void>;
  consume(input: { challengeId: string; principalArn: string; nonceHash: string; now: number }): Promise<boolean>;
}
export interface EcsTaskAttestationVerifier {
  isExpectedRunningTask(input: { readonly taskId: string }): Promise<boolean>;
}
export interface EcsBrokerSigningKey {
  signRs256(input: Uint8Array): Promise<Uint8Array>;
  getPublicJwk(): Promise<{ readonly kid: string; readonly n: string; readonly e: string }>;
}
export interface EcsIdentityBrokerConfig {
  readonly issuer: string;
  readonly audience: string;
  readonly environment: string;
  readonly ownerId: string;
  readonly projectId: string;
  readonly subject: string;
  readonly allowedTaskRoleArn: string;
  readonly expectedClusterArn: string;
  readonly expectedServiceName: string;
  readonly expectedTaskDefinitionFamily: string;
  readonly capabilities: readonly WorkerCapability[];
  readonly challengeTtlSeconds?: number;
  readonly credentialTtlSeconds?: number;
  readonly now?: () => number;
  readonly randomBytes?: (size: number) => Uint8Array;
}
export interface ApiGatewayRestEvent {
  readonly path?: string;
  readonly resource?: string;
  readonly httpMethod?: string;
  readonly body?: string | null;
  readonly requestContext?: { readonly identity?: { readonly userArn?: string | null } };
}
export interface BrokerHttpResponse { readonly statusCode: number; readonly headers: Record<string,string>; readonly body: string }

/** AWS-IAM-authenticated identity broker core. Principal data comes only from API Gateway's authenticated request context. */
export class EcsWorkerIdentityBroker {
  constructor(
    private readonly store: EcsBrokerChallengeStore,
    private readonly key: EcsBrokerSigningKey,
    private readonly config: EcsIdentityBrokerConfig,
    private readonly taskAttestation: EcsTaskAttestationVerifier,
  ) {}

  async handle(event: ApiGatewayRestEvent): Promise<BrokerHttpResponse> {
    try {
      if (!this.isConfigured()) return json(503,{error:"BROKER_NOT_CONFIGURED"});
      const method=event.httpMethod;
      const path=event.resource??event.path;
      if(method==="GET" && path==="/jwks") return await this.jwks();
      if(method!=="POST" || (path!=="/challenge" && path!=="/credential")) return json(404,{error:"NOT_FOUND"});
      const principal=event.requestContext?.identity?.userArn;
      const taskId=typeof principal==="string"?extractEcsTaskId(principal,this.config.allowedTaskRoleArn):null;
      if(typeof principal!=="string" || !matchesExpectedTaskRole(principal,this.config.allowedTaskRoleArn) || !taskId) {
        return json(403,{error:"WORKLOAD_PRINCIPAL_DENIED"});
      }
      if(!await this.taskAttestation.isExpectedRunningTask({taskId})) {
        return json(403,{error:"ECS_TASK_ATTESTATION_DENIED"});
      }
      const body=parseBody(event.body);
      if(!body || body.protocol!=="happy-worker-identity-v1") return json(400,{error:"INVALID_REQUEST"});
      if(path==="/challenge") return await this.issueChallenge(principal);
      return await this.issueCredential(principal,body);
    } catch {
      return json(503,{error:"BROKER_UNAVAILABLE"});
    }
  }

  private async issueChallenge(principalArn:string):Promise<BrokerHttpResponse>{
    const now=this.now();
    const ttl=this.config.challengeTtlSeconds??60;
    const random=this.config.randomBytes??randomBytes;
    const challengeId=base64url(random(24));
    const nonce=base64url(random(32));
    const expiresAt=now+ttl*1000;
    await this.store.create({
      challengeId,principalArn,
      nonceHash:createHash("sha256").update(nonce).digest("hex"),
      expiresAt,
    });
    return json(200,{challengeId,nonce,expiresAt});
  }

  private async issueCredential(principalArn:string,body:Record<string,unknown>):Promise<BrokerHttpResponse>{
    if(typeof body.challengeId!=="string" || !/^[A-Za-z0-9_-]{32}$/.test(body.challengeId) ||
       typeof body.nonce!=="string" || !/^[A-Za-z0-9_-]{43}$/.test(body.nonce)) {
      return json(400,{error:"INVALID_CHALLENGE"});
    }
    const consumed=await this.store.consume({
      challengeId:body.challengeId,principalArn,
      nonceHash:createHash("sha256").update(body.nonce).digest("hex"),
      now:this.now(),
    });
    if(!consumed) return json(401,{error:"CHALLENGE_INVALID_OR_REPLAYED"});
    const issuedAt=Math.floor(this.now()/1000);
    const ttl=this.config.credentialTtlSeconds??300;
    const header={alg:"RS256",typ:"JWT",kid:(await this.key.getPublicJwk()).kid};
    const payload={
      iss:this.config.issuer,aud:this.config.audience,sub:this.config.subject,
      owner_id:this.config.ownerId,project_id:this.config.projectId,
      environment:this.config.environment,
      iat:issuedAt,nbf:issuedAt,exp:issuedAt+ttl,
      jti:base64url((this.config.randomBytes??randomBytes)(24)),
      capabilities:[...new Set(this.config.capabilities)],
    };
    const signingInput=base64url(JSON.stringify(header))+"."+base64url(JSON.stringify(payload));
    const signature=await this.key.signRs256(Buffer.from(signingInput,"utf8"));
    return json(200,{credential:signingInput+"."+base64url(signature)});
  }

  private async jwks():Promise<BrokerHttpResponse>{
    const jwk=await this.key.getPublicJwk();
    return {
      statusCode:200,
      headers:{"content-type":"application/json","cache-control":"public, max-age=60","x-content-type-options":"nosniff"},
      body:JSON.stringify({keys:[{kty:"RSA",use:"sig",alg:"RS256",kid:jwk.kid,n:jwk.n,e:jwk.e}]}),
    };
  }

  private now():number{return (this.config.now??Date.now)();}
  private isConfigured():boolean{
    const c=this.config;
    const role=typeof c?.allowedTaskRoleArn==="string" && /^arn:aws:iam::\d{12}:role\/[A-Za-z0-9+=,.@_\/-]+$/.test(c.allowedTaskRoleArn);
    const https=(v:string)=>{try{const u=new URL(v);return u.protocol==="https:"&&!u.username&&!u.password&&!u.hash;}catch{return false;}};
    return !!this.store&&!!this.key&&!!this.taskAttestation&&role&&https(c.issuer)&&!!c.audience?.trim()&&
      /^arn:aws:ecs:[a-z0-9-]+:\d{12}:cluster\/[A-Za-z0-9_-]+$/.test(c.expectedClusterArn)&&
      /^[A-Za-z0-9_-]{1,255}$/.test(c.expectedServiceName)&&
      /^[A-Za-z0-9_-]{1,255}$/.test(c.expectedTaskDefinitionFamily)&&
      !!c.environment?.trim()&&!!c.ownerId?.trim()&&!!c.projectId?.trim()&&!!c.subject?.trim()&&
      Array.isArray(c.capabilities)&&c.capabilities.length>0&&
      c.capabilities.every(x=>["CODE","FILE","API","BROWSER","SHELL","DATABASE","AI","DEPLOYMENT","PUBLISH","AUTOMATION","DEPLOY","CONTROL","VERIFY"].includes(x))&&
      Number.isSafeInteger(c.challengeTtlSeconds??60)&&(c.challengeTtlSeconds??60)>=15&&(c.challengeTtlSeconds??60)<=120&&
      Number.isSafeInteger(c.credentialTtlSeconds??300)&&(c.credentialTtlSeconds??300)>=30&&(c.credentialTtlSeconds??300)<=300;
  }
}

export function extractEcsTaskId(principalArn:string,roleArn:string):string|null{
  if(!matchesExpectedTaskRole(principalArn,roleArn))return null;
  const session=principalArn.split("/").at(-1)??"";
  return /^[a-f0-9]{32}$/i.test(session)?session:null;
}

export function matchesExpectedTaskRole(principalArn:string,roleArn:string):boolean{
  if(principalArn===roleArn)return true;
  const match=roleArn.match(/^arn:(aws(?:-[a-z]+)?):iam::(\d{12}):role\/(.+)$/);
  if(!match)return false;
  const [,partition,account,rolePath]=match;
  const roleName=rolePath.split("/").at(-1);
  if(!roleName)return false;
  const assumedPrefix=`arn:${partition}:sts::${account}:assumed-role/${roleName}/`;
  return principalArn.startsWith(assumedPrefix)&&principalArn.length>assumedPrefix.length&&
    !principalArn.slice(assumedPrefix.length).includes("/");
}
function parseBody(value:string|null|undefined):Record<string,unknown>|null{
  if(typeof value!=="string"||value.length>4096)return null;
  try{const parsed:unknown=JSON.parse(value);return parsed&&typeof parsed==="object"&&!Array.isArray(parsed)?parsed as Record<string,unknown>:null;}catch{return null;}
}
function base64url(value:string|Uint8Array):string{return Buffer.from(value).toString("base64url");}
function json(statusCode:number,body:unknown):BrokerHttpResponse{return {statusCode,headers:{"content-type":"application/json","cache-control":"no-store","x-content-type-options":"nosniff"},body:JSON.stringify(body)};}
