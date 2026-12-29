import {test} from 'node:test';
import assert from 'node:assert/strict';
import {LoginAttemptLimiter,validNewPassword} from '../server/authSecurity.ts';
import {securityHeaders} from '../server/httpSecurity.ts';

test('limite de login expira, isola identificadores/IPs e sucesso não zera a cota global',()=>{
 let now=0;const limiter=new LoginAttemptLimiter(()=>now,60000);
 for(let i=0;i<10;i++)assert.equal(limiter.attempt('ip-a','alice').allowed,true);
 assert.deepEqual(limiter.attempt('ip-a','alice'),{allowed:false,retryAfter:60});
 assert.equal(limiter.attempt('ip-a','bob').allowed,true);assert.equal(limiter.attempt('ip-b','alice').allowed,true);
 limiter.success('ip-a','alice');assert.equal(limiter.attempt('ip-a','alice').allowed,true);
 now=60000;assert.equal(limiter.attempt('ip-a','alice').allowed,true);
 const ipLimit=new LoginAttemptLimiter(()=>now);
 for(let i=0;i<100;i++){assert.equal(ipLimit.attempt('same-ip','person-'+i).allowed,true);ipLimit.success('same-ip','person-'+i);}
 assert.equal(ipLimit.attempt('same-ip','another').allowed,false);
});
test('nova senha valida limites; não exige mudança das senhas já registradas no login',()=>{
 for(const x of ['',null,{},'12345678901',' '.repeat(8),'x'.repeat(129)])assert.equal(validNewPassword(x),false);
 assert.equal(validNewPassword('twelve-chars'),true);assert.equal(validNewPassword('x'.repeat(128)),true);
});
test('cabeçalhos preservam câmera local e protegem enquadramento apenas em produção',()=>{
 const previous=process.env.NODE_ENV;try{
  for(const mode of ['production','development']){
   process.env.NODE_ENV=mode;const headers:Record<string,string>={};let next=false;
   securityHeaders({} as any,{setHeader:(k:string,v:string)=>{headers[k]=v;}} as any,()=>{next=true;});
   assert.equal(next,true);assert.equal(headers['X-Content-Type-Options'],'nosniff');assert.match(headers['Permissions-Policy'],/camera=\(self\)/);
   assert.equal(headers['X-Frame-Options'],mode==='production'?'SAMEORIGIN':undefined);
   if(mode==='production')assert.match(headers['Content-Security-Policy'],/frame-ancestors 'self'/);
  }
 }finally{if(previous===undefined)delete process.env.NODE_ENV;else process.env.NODE_ENV=previous;}
});

test('nome editável não concede privilégio de responsável',async()=>{
 const {isPrivilegedAdministrator}=await import('../shared/adminPolicy.ts');
 assert.equal(isPrivilegedAdministrator({email:'mauro@armazem.com.br',role:'admin',active:true}),false);
 assert.equal(isPrivilegedAdministrator({email:'Admin@Armazem.com.br',role:'admin',active:true}),true);
 assert.equal(isPrivilegedAdministrator({email:'admin@armazem.com.br',role:'operador',active:true}),false);
});
