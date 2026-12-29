import {DeleteLoadPanel} from '../components/DeleteLoadPanel';
import React, { useState, useEffect, useCallback } from 'react';
import { Plus, Trash2, Save, ShieldCheck, History, KeyRound, X } from 'lucide-react';
import { apiFetch } from '../utils/api';
import { useAuth } from '../context/AuthContext';
import { formatDateTimeBR, formatPalletLabel, formatQty } from '../utils/formatters';
import type {
  AuditLogItem,
  CategoryItem,
  MovementTypeItem,
  StockPool,
  StockSummaryItem,
  SystemSettings,
  UnitItem,
  User,
  UserRole,
} from '../types/wms';

import {
  PermanentInvoiceDeletePanel,
  canPermanentDeleteInvoice,
} from '../components/PermanentInvoiceDeletePanel';

import {DeleteProductPanel} from '../components/DeleteProductPanel';

export function SettingsPage() {
  const { user, notify, bumpRevision, dataRevision } = useAuth();
  const isAdmin = user?.role === 'admin';
  const canDeleteInvoice = canPermanentDeleteInvoice(user);

  const [tab, setTab] = useState<'params' | 'minstock' | 'users' | 'audit' | 'delete_invoice' | 'delete_product' | 'delete_load'>(
    isAdmin ? 'params' : 'audit'
  );

  const [categories, setCategories] = useState<CategoryItem[]>([]);
  const [units, setUnits] = useState<UnitItem[]>([]);
  const [movementTypes, setMovementTypes] = useState<MovementTypeItem[]>([]);
  const [settings, setSettings] = useState<SystemSettings>({
    expiryAlert1: 30,
    expiryAlert2: 60,
    expiryAlert3: 90,
    defaultStockUnit: 'CX',
    warehouseName: 'Armazém Central',
  });
  const [products, setProducts] = useState<StockSummaryItem[]>([]);
  const [minStockEdits, setMinStockEdits] = useState<Record<string, string>>({});
  const [usersList, setUsersList] = useState<User[]>([]);
  const [auditLogs, setAuditLogs] = useState<AuditLogItem[]>([]);

  // Form inputs
  const [newCat, setNewCat] = useState('');
  const [newUnitCode, setNewUnitCode] = useState('');
  const [newUnitName, setNewUnitName] = useState('');
  const [newTypeDir, setNewTypeDir] = useState<'entry' | 'exit'>('entry');
  const [newTypeName, setNewTypeName] = useState('');
  const [newTypePool, setNewTypePool] = useState<StockPool>('normal');
  const [newUser, setNewUser] = useState({ name: '', email: '', password: '', role: 'operador' as UserRole });
  const [resetPwdUser, setResetPwdUser] = useState<User | null>(null);
  const [resetPwdValue, setResetPwdValue] = useState('');
  const [savingResetPwd, setSavingResetPwd] = useState(false);
  const [auditSearch, setAuditSearch] = useState('');

  const loadAll = useCallback(async () => {
    try {
      const [cfgRes, prodRes, auditRes] = await Promise.all([
        apiFetch<{
          categories: CategoryItem[];
          units: UnitItem[];
          movementTypes: MovementTypeItem[];
          settings: SystemSettings;
        }>('/api/config'),
        apiFetch<{ products: StockSummaryItem[] }>('/api/products'),
        apiFetch<{ logs: AuditLogItem[] }>(`/api/audit-logs?q=${encodeURIComponent(auditSearch)}`),
      ]);
      setCategories(cfgRes.categories);
      setUnits(cfgRes.units);
      setMovementTypes(cfgRes.movementTypes);
      setSettings(cfgRes.settings);
      setProducts(prodRes.products);
      setMinStockEdits(Object.fromEntries(prodRes.products.map((p) => [p.id, String(p.minStock)])));
      setAuditLogs(auditRes.logs);

      if (isAdmin) {
        const uRes = await apiFetch<{ users: User[] }>('/api/users');
        setUsersList(uRes.users);
      }
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Erro ao carregar configurações.');
    }
  }, [isAdmin, auditSearch, notify]);

  useEffect(() => {
    loadAll();
  }, [loadAll, dataRevision]);

  const handleSaveSettings = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await apiFetch('/api/config/settings', {
        method: 'PUT',
        body: JSON.stringify({
          ...settings,
          warehouseName: settings.warehouseName.trim().toUpperCase(),
        }),
      });
      notify('success', 'Parâmetros do sistema salvos.');
      bumpRevision();
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Erro ao salvar parâmetros.');
    }
  };

  const handleAddCategory = async () => {
    if (!newCat.trim()) return;
    try {
      await apiFetch('/api/config/categories', {
        method: 'POST',
        body: JSON.stringify({ name: newCat.trim().toUpperCase() }),
      });
      setNewCat('');
      notify('success', 'Categoria adicionada.');
      bumpRevision();
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Erro ao adicionar categoria.');
    }
  };

  const handleAddUnit = async () => {
    if (!newUnitCode.trim() || !newUnitName.trim()) return;
    try {
      await apiFetch('/api/config/units', {
        method: 'POST',
        body: JSON.stringify({ code: newUnitCode.trim().toUpperCase(), name: newUnitName.trim().toUpperCase() }),
      });
      setNewUnitCode('');
      setNewUnitName('');
      notify('success', 'Unidade adicionada.');
      bumpRevision();
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Erro ao adicionar unidade.');
    }
  };

  const handleAddMovementType = async () => {
    if (!newTypeName.trim()) return;
    try {
      await apiFetch('/api/config/movement-types', {
        method: 'POST',
        body: JSON.stringify({
          direction: newTypeDir,
          name: newTypeName.trim().toUpperCase(),
          stockPool: newTypePool,
        }),
      });
      setNewTypeName('');
      notify('success', 'Tipo de movimentação adicionado.');
      bumpRevision();
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Erro ao adicionar tipo.');
    }
  };

  const handleSaveMinStocks = async () => {
    const updates = Object.entries(minStockEdits).map(([id, val]) => ({
      id,
      minStock: Number(val) || 0,
    }));
    try {
      await apiFetch('/api/config/min-stock/batch', {
        method: 'PUT',
        body: JSON.stringify({ updates }),
      });
      notify('success', 'Estoques mínimos atualizados.');
      bumpRevision();
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Erro ao atualizar estoques mínimos.');
    }
  };

  const handleCreateUser = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await apiFetch('/api/users', {
        method: 'POST',
        body: JSON.stringify(newUser),
      });
      setNewUser({ name: '', email: '', password: '', role: 'operador' });
      notify('success', 'Usuário criado com sucesso.');
      bumpRevision();
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Erro ao criar usuário.');
    }
  };

  const handleToggleUserActive = async (u: User) => {
    try {
      await apiFetch(`/api/users/${u.id}`, {
        method: 'PUT',
        body: JSON.stringify({ name: u.name, role: u.role, active: !u.active }),
      });
      notify('success', `Usuário ${u.name} ${!u.active ? 'ativado' : 'desativado'}.`);
      bumpRevision();
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Erro ao atualizar usuário.');
    }
  };

  const handleAdminResetPassword = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!resetPwdUser) return;
    if (resetPwdValue.trim().length < 12) {
      notify('error', 'A nova senha deve ter no mínimo 12 caracteres.');
      return;
    }
    setSavingResetPwd(true);
    try {
      await apiFetch(`/api/users/${resetPwdUser.id}`, {
        method: 'PUT',
        body: JSON.stringify({
          name: resetPwdUser.name,
          role: resetPwdUser.role,
          active: resetPwdUser.active,
          password: resetPwdValue,
        }),
      });
      notify('success', `Senha de ${resetPwdUser.name} atualizada com sucesso.`);
      setResetPwdUser(null);
      setResetPwdValue('');
      bumpRevision();
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Erro ao redefinir senha.');
    } finally {
      setSavingResetPwd(false);
    }
  };

  return (
    <div className="space-y-5">
      <div className="bg-white border border-slate-200 rounded-lg p-4 flex flex-col lg:flex-row lg:items-center justify-between gap-3">
        <div>
          <h1 className="font-display text-lg font-semibold text-slate-900">Configurações & Auditoria</h1>
          <p className="text-xs text-slate-500">
            Administração de parâmetros do armazém, usuários e histórico completo de segurança
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-1 p-1 bg-slate-100 rounded-md">
          {isAdmin && (
            <>
              <button
                type="button"
                onClick={() => setTab('params')}
                className={`px-3 py-1.5 text-xs font-medium rounded ${tab === 'params' ? 'bg-white text-slate-900 shadow-sm' : 'text-slate-600'}`}
              >
                Cadastros Base & Alertas
              </button>
              <button
                type="button"
                onClick={() => setTab('minstock')}
                className={`px-3 py-1.5 text-xs font-medium rounded ${tab === 'minstock' ? 'bg-white text-slate-900 shadow-sm' : 'text-slate-600'}`}
              >
                Estoque Mínimo
              </button>
              <button
                type="button"
                onClick={() => setTab('users')}
                className={`px-3 py-1.5 text-xs font-medium rounded ${tab === 'users' ? 'bg-white text-slate-900 shadow-sm' : 'text-slate-600'}`}
              >
                Usuários & Permissões
              </button>
            </>
          )}
          <button
            type="button"
            onClick={() => setTab('audit')}
            className={`px-3 py-1.5 text-xs font-medium rounded ${tab === 'audit' ? 'bg-white text-slate-900 shadow-sm' : 'text-slate-600'}`}
          >
            Auditoria
          </button>
          {canDeleteInvoice && (
            <button
              type="button"
              onClick={() => setTab('delete_invoice')}
              className={`px-3 py-1.5 text-xs font-semibold rounded flex items-center gap-1.5 ${
                tab === 'delete_invoice'
                  ? 'bg-red-600 text-white shadow-sm'
                  : 'text-red-700 hover:bg-red-50'
              }`}
            >
              <Trash2 className="w-3.5 h-3.5" />
              <span>Exclusão Permanente de Notas Fiscais</span>
            </button>
          )}
          {isAdmin && <button type="button" onClick={()=>setTab('delete_product')} className={`px-3 py-1.5 text-xs font-semibold rounded flex items-center gap-1.5 ${tab==='delete_product'?'bg-red-600 text-white shadow-sm':'text-red-700 hover:bg-red-50'}`}><Trash2 className="w-3.5 h-3.5"/><span>Excluir produtos cadastrados</span></button>}
          {isAdmin && <button type="button" onClick={()=>setTab('delete_load')} className={`px-3 py-1.5 text-xs font-semibold rounded flex items-center gap-1.5 ${tab==='delete_load'?'bg-red-600 text-white shadow-sm':'text-red-700 hover:bg-red-50'}`}><Trash2 className="w-3.5 h-3.5"/><span>Exclusão de carga</span></button>}
        </div>
      </div>

      {/* TAB 1: PARAMS */}

      {tab === 'delete_product' && isAdmin && <DeleteProductPanel />}
      {tab === 'delete_load' && isAdmin && <DeleteLoadPanel />}
      {tab === 'params' && isAdmin && (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
          {/* Expiry Alerts */}
          <form onSubmit={handleSaveSettings} className="bg-white border border-slate-200 rounded-lg p-5 space-y-4">
            <h2 className="font-display text-sm font-semibold text-slate-900">
              Prazos de Alerta de Vencimento & Padrões
            </h2>
            <div className="grid grid-cols-3 gap-3">
              <div className="space-y-1">
                <label className="block text-xs text-slate-600">Alerta 1 (dias)</label>
                <input
                  type="number"
                  value={settings.expiryAlert1}
                  onChange={(e) => setSettings({ ...settings, expiryAlert1: Number(e.target.value) })}
                  className="w-full px-2.5 py-1.5 text-xs font-mono border border-slate-300 rounded"
                />
              </div>
              <div className="space-y-1">
                <label className="block text-xs text-slate-600">Alerta 2 (dias)</label>
                <input
                  type="number"
                  value={settings.expiryAlert2}
                  onChange={(e) => setSettings({ ...settings, expiryAlert2: Number(e.target.value) })}
                  className="w-full px-2.5 py-1.5 text-xs font-mono border border-slate-300 rounded"
                />
              </div>
              <div className="space-y-1">
                <label className="block text-xs text-slate-600">Alerta 3 (dias)</label>
                <input
                  type="number"
                  value={settings.expiryAlert3}
                  onChange={(e) => setSettings({ ...settings, expiryAlert3: Number(e.target.value) })}
                  className="w-full px-2.5 py-1.5 text-xs font-mono border border-slate-300 rounded"
                />
              </div>
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-1">
                <label className="block text-xs text-slate-600">Nome do Armazém</label>
                <input
                  value={settings.warehouseName}
                  onChange={(e) => setSettings({ ...settings, warehouseName: e.target.value.toUpperCase() })}
                  className="w-full px-2.5 py-1.5 text-xs border border-slate-300 rounded"
                />
              </div>
              <div className="space-y-1">
                <label className="block text-xs text-slate-600">Unidade Padrão</label>
                <input
                  value={settings.defaultStockUnit}
                  onChange={(e) => setSettings({ ...settings, defaultStockUnit: e.target.value.toUpperCase() })}
                  className="w-full px-2.5 py-1.5 text-xs font-mono border border-slate-300 rounded"
                />
              </div>
            </div>
            <button
              type="submit"
              className="px-4 py-2 text-xs font-medium text-white bg-blue-700 hover:bg-blue-800 rounded-md flex items-center gap-1.5"
            >
              <Save className="w-3.5 h-3.5" />
              <span>Salvar Parâmetros</span>
            </button>
          </form>

          {/* Categories */}
          <div className="bg-white border border-slate-200 rounded-lg p-5 space-y-4">
            <h2 className="font-display text-sm font-semibold text-slate-900">Categorias de Produtos</h2>
            <div className="flex gap-2">
              <input
                value={newCat}
                onChange={(e) => setNewCat(e.target.value.toUpperCase())}
                placeholder="Nova categoria..."
                className="flex-1 px-3 py-1.5 text-xs border border-slate-300 rounded"
              />
              <button
                type="button"
                onClick={handleAddCategory}
                className="px-3 py-1.5 text-xs font-medium text-white bg-blue-700 hover:bg-blue-800 rounded flex items-center gap-1"
              >
                <Plus className="w-3.5 h-3.5" />
                <span>Adicionar</span>
              </button>
            </div>
            <div className="divide-y divide-slate-100 max-h-48 overflow-y-auto border border-slate-200 rounded">
              {categories.map((c) => (
                <div key={c.id} className="px-3 py-2 flex items-center justify-between text-xs">
                  <span className="font-medium text-slate-800">{c.name}</span>
                  <button
                    type="button"
                    onClick={async () => {
                      await apiFetch(`/api/config/categories/${c.id}`, { method: 'DELETE' });
                      bumpRevision();
                    }}
                    className="text-slate-400 hover:text-red-600"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                </div>
              ))}
            </div>
          </div>

          {/* Units */}
          <div className="bg-white border border-slate-200 rounded-lg p-5 space-y-4">
            <h2 className="font-display text-sm font-semibold text-slate-900">Unidades de Medida</h2>
            <div className="flex gap-2">
              <input
                value={newUnitCode}
                onChange={(e) => setNewUnitCode(e.target.value.toUpperCase())}
                placeholder="Sigla (ex: FD)"
                className="w-24 px-2.5 py-1.5 text-xs font-mono border border-slate-300 rounded"
              />
              <input
                value={newUnitName}
                onChange={(e) => setNewUnitName(e.target.value.toUpperCase())}
                placeholder="Descrição (ex: FARDO)"
                className="flex-1 px-2.5 py-1.5 text-xs border border-slate-300 rounded"
              />
              <button
                type="button"
                onClick={handleAddUnit}
                className="px-3 py-1.5 text-xs font-medium text-white bg-blue-700 hover:bg-blue-800 rounded"
              >
                Adicionar
              </button>
            </div>
            <div className="divide-y divide-slate-100 max-h-48 overflow-y-auto border border-slate-200 rounded">
              {units.map((u) => (
                <div key={u.id} className="px-3 py-2 flex items-center justify-between text-xs">
                  <span>
                    <strong className="font-mono">{u.code}</strong> · {u.name}
                  </span>
                  <button
                    type="button"
                    onClick={async () => {
                      await apiFetch(`/api/config/units/${u.id}`, { method: 'DELETE' });
                      bumpRevision();
                    }}
                    className="text-slate-400 hover:text-red-600"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                </div>
              ))}
            </div>
          </div>

          {/* Movement Types */}
          <div className="bg-white border border-slate-200 rounded-lg p-5 space-y-4">
            <h2 className="font-display text-sm font-semibold text-slate-900">Tipos de Entrada e Saída</h2>
            <div className="grid grid-cols-1 sm:grid-cols-4 gap-2">
              <select
                value={newTypeDir}
                onChange={(e) => setNewTypeDir(e.target.value as 'entry' | 'exit')}
                className="px-2 py-1.5 text-xs border border-slate-300 rounded bg-white"
              >
                <option value="entry">Entrada</option>
                <option value="exit">Saída</option>
              </select>
              <input
                value={newTypeName}
                onChange={(e) => setNewTypeName(e.target.value.toUpperCase())}
                placeholder="Nome do tipo..."
                className="px-2.5 py-1.5 text-xs border border-slate-300 rounded"
              />
              <select
                value={newTypePool}
                onChange={(e) => setNewTypePool(e.target.value as StockPool)}
                className="px-2 py-1.5 text-xs border border-slate-300 rounded bg-white"
              >
                <option value="normal">Estoque Normal</option>
                <option value="resale">Estoque GDA</option>
                <option value="improper">Estoque Impróprios</option>
              </select>
              <button
                type="button"
                onClick={handleAddMovementType}
                className="px-3 py-1.5 text-xs font-medium text-white bg-blue-700 hover:bg-blue-800 rounded"
              >
                Adicionar
              </button>
            </div>
            <div className="divide-y divide-slate-100 max-h-48 overflow-y-auto border border-slate-200 rounded">
              {movementTypes.map((m) => (
                <div key={m.id} className="px-3 py-2 flex items-center justify-between text-xs">
                  <span>
                    <strong className={m.direction === 'entry' ? 'text-emerald-700' : 'text-blue-700'}>
                      {m.direction === 'entry' ? 'Entrada' : 'Saída'}
                    </strong>{' '}
                    · {m.name} ·{' '}
                    <span
                      className={
                        m.stockPool === 'improper'
                          ? 'text-amber-700 font-medium'
                          : m.stockPool === 'resale'
                          ? 'text-indigo-700 font-medium'
                          : 'text-slate-500'
                      }
                    >
                      {m.stockPool === 'improper'
                        ? 'Impróprios'
                        : m.stockPool === 'resale'
                        ? 'Estoque GDA'
                        : 'Normal'}
                    </span>
                  </span>
                  <button
                    type="button"
                    onClick={async () => {
                      await apiFetch(`/api/config/movement-types/${m.id}`, { method: 'DELETE' });
                      bumpRevision();
                    }}
                    className="text-slate-400 hover:text-red-600"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                </div>
              ))}
            </div>
          </div>
        </div>
      )}

      {/* TAB 2: MIN STOCK BATCH */}
      {tab === 'minstock' && isAdmin && (
        <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
          <div className="p-4 border-b border-slate-200 flex items-center justify-between">
            <div>
              <h2 className="font-display text-sm font-semibold text-slate-900">Ajuste Rápido de Estoque Mínimo (CX)</h2>
              <p className="text-xs text-slate-500">Atualize o nível mínimo de alerta de todos os produtos</p>
            </div>
            <button
              type="button"
              onClick={handleSaveMinStocks}
              className="px-4 py-2 text-xs font-medium text-white bg-blue-700 hover:bg-blue-800 rounded flex items-center gap-1.5"
            >
              <Save className="w-3.5 h-3.5" />
              <span>Salvar Estoques Mínimos</span>
            </button>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-xs">
              <thead className="bg-slate-50 border-b border-slate-200 text-slate-600">
                <tr>
                  <th className="py-2 px-3 text-left font-semibold">Código</th>
                  <th className="py-2 px-3 text-left font-semibold">Produto</th>
                  <th className="py-2 px-3 text-right font-semibold">Saldo Atual (CX)</th>
                  <th className="py-2 px-3 text-right font-semibold w-40">Estoque Mínimo (CX)</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {products.map((p) => (
                  <tr key={p.id}>
                    <td className="py-2 px-3 font-mono">{p.entryCode}</td>
                    <td className="py-2 px-3 font-medium text-slate-900">{p.name}</td>
                    <td className="py-2 px-3 text-right font-mono tabular-nums">{formatQty(p.currentBalance)}</td>
                    <td className="py-1.5 px-3 text-right">
                      <input
                        type="number"
                        min="0"
                        step="any"
                        value={minStockEdits[p.id] ?? '0'}
                        onChange={(e) => setMinStockEdits({ ...minStockEdits, [p.id]: e.target.value })}
                        className="w-28 px-2.5 py-1 text-right font-mono border border-slate-300 rounded"
                      />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* TAB 4: USERS & ROLES */}
      {tab === 'users' && isAdmin && (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
          <form onSubmit={handleCreateUser} className="lg:col-span-4 bg-white border border-slate-200 rounded-lg p-5 space-y-3 h-fit">
            <h2 className="font-display text-sm font-semibold text-slate-900 flex items-center gap-2">
              <ShieldCheck className="w-4 h-4 text-blue-700" />
              <span>Novo Usuário</span>
            </h2>
            <div className="space-y-1">
              <label className="block text-xs text-slate-600">Nome completo</label>
              <input
                required
                value={newUser.name}
                onChange={(e) => setNewUser({ ...newUser, name: e.target.value })}
                className="w-full px-3 py-1.5 text-xs border border-slate-300 rounded"
              />
            </div>
            <div className="space-y-1">
              <label className="block text-xs text-slate-600">E-mail</label>
              <input
                type="email"
                required
                value={newUser.email}
                onChange={(e) => setNewUser({ ...newUser, email: e.target.value })}
                className="w-full px-3 py-1.5 text-xs border border-slate-300 rounded"
              />
            </div>
            <div className="space-y-1">
              <label className="block text-xs text-slate-600">Senha inicial</label>
              <input
                type="password"
                required
                minLength={12}
                value={newUser.password}
                onChange={(e) => setNewUser({ ...newUser, password: e.target.value })}
                className="w-full px-3 py-1.5 text-xs border border-slate-300 rounded"
              />
            </div>
            <div className="space-y-1">
              <label className="block text-xs text-slate-600">Perfil de permissão</label>
              <select
                value={newUser.role}
                onChange={(e) => setNewUser({ ...newUser, role: e.target.value as UserRole })}
                className="w-full px-3 py-1.5 text-xs border border-slate-300 rounded bg-white"
              >
                <option value="admin">Administrador (Acesso total + estornos + saldo neg.)</option>
                <option value="operador">Operador (Cadastros, Entradas, Saídas, Estornos)</option>
                <option value="conferente">Conferente (Somente Conferência de Entradas no Leitor)</option>
                <option value="consulta">Consulta (Somente visualização e relatórios)</option>
              </select>
            </div>
            <button
              type="submit"
              className="w-full py-2 text-xs font-medium text-white bg-blue-700 hover:bg-blue-800 rounded"
            >
              Cadastrar Usuário
            </button>
          </form>

          <div className="lg:col-span-8 bg-white border border-slate-200 rounded-lg overflow-hidden">
            <div className="p-4 border-b border-slate-200">
              <h2 className="font-display text-sm font-semibold text-slate-900">Usuários Cadastrados</h2>
            </div>
            <table className="w-full text-xs">
              <thead className="bg-slate-50 border-b border-slate-200 text-slate-600">
                <tr>
                  <th className="py-2 px-3 text-left font-semibold">Nome</th>
                  <th className="py-2 px-3 text-left font-semibold">E-mail</th>
                  <th className="py-2 px-3 text-left font-semibold">Perfil</th>
                  <th className="py-2 px-3 text-left font-semibold">Situação</th>
                  <th className="py-2 px-3 text-right font-semibold">Ação</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {usersList.map((u) => (
                  <tr key={u.id}>
                    <td className="py-2.5 px-3 font-medium text-slate-900">{u.name}</td>
                    <td className="py-2.5 px-3 font-mono text-slate-600">{u.email}</td>
                    <td className="py-2.5 px-3">
                      {u.role === 'admin'
                        ? 'Administrador'
                        : u.role === 'operador'
                        ? 'Operador'
                        : u.role === 'conferente'
                        ? 'Conferente (Leitor)'
                        : 'Consulta'}
                    </td>
                    <td className="py-2.5 px-3">
                      <span className={u.active ? 'text-emerald-700 font-medium' : 'text-slate-400'}>
                        {u.active ? 'Ativo' : 'Inativo'}
                      </span>
                    </td>
                    <td className="py-2.5 px-3 text-right space-x-3">
                      <button
                        type="button"
                        onClick={() => {
                          setResetPwdUser(u);
                          setResetPwdValue('');
                        }}
                        className="inline-flex items-center gap-1 text-xs font-medium text-slate-700 hover:text-blue-700 hover:underline"
                      >
                        <KeyRound className="w-3 h-3" />
                        <span>Redefinir senha</span>
                      </button>
                      {u.id !== user?.id && (
                        <button
                          type="button"
                          onClick={() => handleToggleUserActive(u)}
                          className="text-xs font-medium text-blue-700 hover:underline"
                        >
                          {u.active ? 'Desativar' : 'Ativar'}
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          {resetPwdUser && (
            <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/50 p-4">
              <div className="w-full max-w-sm bg-white rounded-lg border border-slate-200 shadow-2xl overflow-hidden">
                <div className="px-4 py-3 border-b border-slate-200 flex items-center justify-between bg-slate-50">
                  <h3 className="font-display text-sm font-semibold text-slate-900">
                    Nova senha — {resetPwdUser.name}
                  </h3>
                  <button
                    type="button"
                    onClick={() => setResetPwdUser(null)}
                    className="p-1 text-slate-400 hover:text-slate-700 rounded"
                  >
                    <X className="w-4 h-4" />
                  </button>
                </div>
                <form onSubmit={handleAdminResetPassword} className="p-4 space-y-3 text-xs">
                  <div className="space-y-1">
                    <label className="block font-medium text-slate-700">Nova senha (mín. 12 caracteres) *</label>
                    <input
                      type="password"
                      required
                      minLength={12}
                      value={resetPwdValue}
                      onChange={(e) => setResetPwdValue(e.target.value)}
                      className="w-full px-3 py-2 text-sm border border-slate-300 rounded-md"
                    />
                  </div>
                  <div className="flex justify-end gap-2 pt-1">
                    <button
                      type="button"
                      onClick={() => setResetPwdUser(null)}
                      className="px-3 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded"
                    >
                      Cancelar
                    </button>
                    <button
                      type="submit"
                      disabled={savingResetPwd}
                      className="px-4 py-1.5 text-xs font-semibold text-white bg-blue-700 hover:bg-blue-800 rounded disabled:opacity-60"
                    >
                      {savingResetPwd ? 'Salvando...' : 'Atualizar Senha'}
                    </button>
                  </div>
                </form>
              </div>
            </div>
          )}
        </div>
      )}

      {/* TAB 5: AUDIT LOGS */}
      {tab === 'audit' && (
        <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
          <div className="p-4 border-b border-slate-200 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <h2 className="font-display text-sm font-semibold text-slate-900 flex items-center gap-2">
              <History className="w-4 h-4 text-slate-600" />
              <span>Registro de Auditoria e Rastreabilidade</span>
            </h2>
            <input
              value={auditSearch}
              onChange={(e) => setAuditSearch(e.target.value)}
              placeholder="Filtrar por usuário, produto, palete, NF..."
              className="px-3 py-1.5 text-xs border border-slate-300 rounded w-full sm:w-72"
            />
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-xs">
              <thead className="bg-slate-50 border-b border-slate-200 text-slate-600">
                <tr>
                  <th className="py-2 px-3 text-left font-semibold">Data / Hora</th>
                  <th className="py-2 px-3 text-left font-semibold">Usuário</th>
                  <th className="py-2 px-3 text-left font-semibold">Operação</th>
                  <th className="py-2 px-3 text-left font-semibold">Produto</th>
                  <th className="py-2 px-3 text-right font-semibold">Orig.</th>
                  <th className="py-2 px-3 text-right font-semibold">Conv. (CX)</th>
                  <th className="py-2 px-3 text-left font-semibold">Palete / NF</th>
                  <th className="py-2 px-3 text-left font-semibold">Detalhes</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {auditLogs.map((log) => (
                  <tr key={log.id} className="hover:bg-slate-50">
                    <td className="py-2 px-3 font-mono tabular-nums whitespace-nowrap">{formatDateTimeBR(log.timestamp)}</td>
                    <td className="py-2 px-3 font-medium text-slate-800">{log.userName}</td>
                    <td className="py-2 px-3 font-mono text-[11px]">{log.operationType}</td>
                    <td className="py-2 px-3">{log.productName || '-'}</td>
                    <td className="py-2 px-3 text-right font-mono tabular-nums">
                      {log.originalQty !== null ? `${formatQty(log.originalQty)} ${log.unitUsed}` : '-'}
                    </td>
                    <td className="py-2 px-3 text-right font-mono tabular-nums">
                      {log.convertedQty !== null ? `${formatQty(log.convertedQty)} CX` : '-'}
                    </td>
                    <td className="py-2 px-3 font-mono">
                      {formatPalletLabel(log.positionCode)} {log.invoiceNumber ? `· NF ${log.invoiceNumber}` : ''}
                    </td>
                    <td className="py-2 px-3 text-slate-600">{log.details}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
      {/* TAB 6: PERMANENT INVOICE DELETION (Admin & Alexandre ONLY) */}
      {tab === 'delete_invoice' && canDeleteInvoice && <PermanentInvoiceDeletePanel />}
    </div>
  );
}
