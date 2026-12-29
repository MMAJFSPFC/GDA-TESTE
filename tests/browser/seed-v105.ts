import {pool,ensureSchema,store} from '../../server/postgresDocumentStore.ts';
import {hashPassword,COLLECTIONS} from '../../server/database.ts';
if(process.env.PGDATABASE!=='gda_test')throw new Error('Only synthetic gda_test allowed');
await ensureSchema();await pool.query('TRUNCATE gda_documents,gda_collections,gda_migration_log RESTART IDENTITY CASCADE');
await store.collection(COLLECTIONS.users).doc('admin-test').set({id:'admin-test',name:'Admin Test',email:'admin-test@example.invalid',role:'admin',active:true,passwordHash:hashPassword('local-test-password-123'),createdAt:new Date().toISOString()});
await store.collection(COLLECTIONS.products).doc('p').set({id:'p',name:'Arroz Teste',ean:'7891234567890',entryCode:'ENT-P',exitCode:'SAI-P',entryUnit:'UN',stockUnit:'CX',qtyPerBox:50,status:'Ativo',category:'Teste',minStock:0});
for(const [code,name] of [['UN','Unidade'],['CX','Caixa']])await store.collection(COLLECTIONS.units).doc(code).set({id:code,code,name,active:true});
for(const [name,direction] of [['Compra','entry'],['Venda','exit']])await store.collection(COLLECTIONS.movementTypes).doc(name).set({id:name,name,direction,active:true,stockPool:'normal'});
await pool.end();
