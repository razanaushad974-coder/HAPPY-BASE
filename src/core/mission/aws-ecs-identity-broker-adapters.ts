import {
  DeleteItemCommand, DynamoDBClient, PutItemCommand,
} from "@aws-sdk/client-dynamodb";
import {
  GetPublicKeyCommand, KMSClient, SignCommand,
} from "@aws-sdk/client-kms";
import { createHash, createPublicKey } from "node:crypto";
import type { EcsBrokerChallengeStore, EcsBrokerSigningKey } from "./ecs-worker-identity-broker";

export class DynamoDbEcsBrokerChallengeStore implements EcsBrokerChallengeStore {
  constructor(private readonly client:DynamoDBClient,private readonly tableName:string){}
  async create(input:{challengeId:string;principalArn:string;nonceHash:string;expiresAt:number}):Promise<void>{
    await this.client.send(new PutItemCommand({
      TableName:this.tableName,
      Item:{
        challengeId:{S:input.challengeId},principalArn:{S:input.principalArn},
        nonceHash:{S:input.nonceHash},expiresAt:{N:String(input.expiresAt)},ttl:{N:String(Math.floor(input.expiresAt/1000))},
      },
      ConditionExpression:"attribute_not_exists(challengeId)",
    }));
  }
  async consume(input:{challengeId:string;principalArn:string;nonceHash:string;now:number}):Promise<boolean>{
    try{
      await this.client.send(new DeleteItemCommand({
        TableName:this.tableName,Key:{challengeId:{S:input.challengeId}},
        ConditionExpression:"principalArn = :principal AND nonceHash = :nonce AND expiresAt > :now",
        ExpressionAttributeValues:{
          ":principal":{S:input.principalArn},":nonce":{S:input.nonceHash},":now":{N:String(input.now)},
        },
      }));
      return true;
    }catch(error){
      const name=error&&typeof error==="object"?(error as {name?:unknown}).name:undefined;
      if(name==="ConditionalCheckFailedException")return false;
      throw error;
    }
  }
}

export class KmsEcsBrokerSigningKey implements EcsBrokerSigningKey {
  private publicJwk: {kid:string;n:string;e:string}|null=null;
  constructor(private readonly client:KMSClient,private readonly keyId:string){}
  async signRs256(input:Uint8Array):Promise<Uint8Array>{
    const result=await this.client.send(new SignCommand({
      KeyId:this.keyId,Message:input,MessageType:"RAW",SigningAlgorithm:"RSASSA_PKCS1_V1_5_SHA_256",
    }));
    if(!result.Signature)throw new Error("KMS_SIGNATURE_MISSING");
    return result.Signature;
  }
  async getPublicJwk():Promise<{kid:string;n:string;e:string}>{
    if(this.publicJwk)return this.publicJwk;
    const result=await this.client.send(new GetPublicKeyCommand({KeyId:this.keyId}));
    if(!result.PublicKey||result.KeySpec!=="RSA_2048"||result.KeyUsage!=="SIGN_VERIFY"||
       !result.SigningAlgorithms?.includes("RSASSA_PKCS1_V1_5_SHA_256"))throw new Error("KMS_KEY_POLICY_INVALID");
    const key=createPublicKey({key:Buffer.from(result.PublicKey),format:"der",type:"spki"});
    const exported=key.export({format:"jwk"});
    if(typeof exported.n!=="string"||typeof exported.e!=="string")throw new Error("KMS_PUBLIC_KEY_INVALID");
    const kid=createHash("sha256").update(Buffer.from(result.PublicKey)).digest("base64url");
    this.publicJwk={kid,n:exported.n,e:exported.e};
    return this.publicJwk;
  }
}
