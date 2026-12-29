import express from 'express';
import {db,COLLECTIONS,getDocUnits} from '../database.ts';
import {asyncHandler,requireAuth,requireRole,mapProductRow} from '../helpers.ts';
import {isReturnType,returnValuation} from '../../shared/returns.ts';
import {stockValues,moneyTotal,catalogPrices} from '../../shared/productValues.ts';
export const returnRouter=express.Router();
returnRouter.get('/returns',requireAuth,requireRole(['admin','operador','consulta']),asyncHandler(async(req,res)=>{
 const number=String(req.query.invoiceNumber||'').trim().toUpperCase(),byReference=req.query.by==='reference',status=String(req.query.status||'Confirmada');
 if(!number||number.length>100){res.status(400).json({error:'Informe o número da nota fiscal para gerar o relatório.'});return;}
 if(!['Confirmada','Estornada','all'].includes(status)){res.status(400).json({error:'Situação inválida.'});return;}
 const [entries,products,balances]=await Promise.all([db.collection(COLLECTIONS.entries).get(),db.collection(COLLECTIONS.products).get(),db.collection(COLLECTIONS.stockBalances).get()]);
 const balanceMap=new Map(balances.docs.map(d=>[d.id,d.data()]));
 const catalog=new Map(products.docs.map(d=>[d.id,mapProductRow({...d.data(),id:d.id},balanceMap.get(d.id+'__normal'),balanceMap.get(d.id+'__improper'),balanceMap.get(d.id+'__resale'))]));
 const items=entries.docs.filter(d=>{const e=d.data();return (e.isReturn||isReturnType(e.entryType))&&String(byReference?e.returnReference||'':e.invoiceNumber||'').trim().toUpperCase()===number&&(status==='all'||e.status===status);}).map(d=>{
  const e=d.data(),p=catalog.get(String(e.productId)),factor=Number(p?.qtyPerBox)||1;
  const valuation=returnValuation(e,p);
  const {price,total,priceSource,baseUnitPrice,boxPrice,calculationQty,calculationUnit,calculationPrice}=valuation;
  return {id:d.id,invoiceNumber:String(e.invoiceNumber||''),accessKey:String(e.accessKey||''),reference:String(e.returnReference||'NÃO INFORMADA NO REGISTRO ANTIGO'),reason:String(e.returnReason||'NÃO INFORMADO NO REGISTRO ANTIGO'),productId:String(e.productId||''),productName:String(e.productNameSnapshot||p?.name||''),code:String(e.entryCodeSnapshot||p?.entryCode||''),qty:Number(e.returnQty??e.originalQty??0),unit:String(e.returnUnit||e.unitUsed||''),price,total,priceSource,baseUnitPrice,boxPrice,calculationQty,calculationUnit,calculationPrice,returnToStock:e.returnToStock!==false,destination:e.returnToStock===false?'SEM RETORNO AO ESTOQUE':({normal:'NORMAL',resale:'GDA',improper:'IMPRÓPRIO'}[String(e.returnStockPool||e.stockPool)]||'NORMAL'),date:String(e.entryDate||''),status:String(e.status||''),currentStockValue:p?stockValues(p).stockValue:null};
 }).sort((a,b)=>a.invoiceNumber.localeCompare(b.invoiceNumber,'pt-BR',{numeric:true})||a.productName.localeCompare(b.productName,'pt-BR'));
 const missing=items.filter(i=>i.status==='Confirmada'&&i.total===null).length;
 const totalCents=items.filter(i=>i.status==='Confirmada').reduce((s,i)=>s+Math.round((i.total||0)*100),0);
 res.json({invoiceNumber:number,by:byReference?'reference':'invoice',items,total:totalCents/100,missingValues:missing,totalComplete:missing===0});
}));
