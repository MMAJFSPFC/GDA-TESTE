import {useEffect,useMemo,useState} from 'react';
import {apiFetch} from '../utils/api';
import {useAuth} from '../context/AuthContext';
import type {StockSummaryItem} from '../types/wms';
/** Current catalog and balances for reports outside the Reports menu. */
export function useProductValues(){
 const {notify,dataRevision}=useAuth();
 const [loading,setLoading]=useState(true);
 const [products,setProducts]=useState<StockSummaryItem[]>([]);
 useEffect(()=>{let active=true;setLoading(true);apiFetch<{products:StockSummaryItem[]}>('/api/products').then(r=>{if(active)setProducts(r.products);}).catch(e=>{if(active){setProducts([]);notify('error',e instanceof Error?e.message:'Não foi possível carregar os valores dos produtos.');}}).finally(()=>{if(active)setLoading(false);});return()=>{active=false;};},[dataRevision,notify]);
 const catalog=useMemo(()=>new Map(products.map(p=>[p.id,p])),[products]);
 return {products,catalog,loading};
}
