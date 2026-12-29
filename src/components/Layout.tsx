import React, { useState, useEffect, useRef } from 'react';
import {
  LayoutDashboard,
  Package,
  ArrowDownToLine,
  ArrowUpFromLine,
  Boxes,
  MapPin,
  AlertOctagon,
  CalendarClock,
  FileBarChart2,
  Settings,
  Search,
  LogOut,
  Menu,
  X,
  CheckCircle2,
  AlertCircle,
  KeyRound,
  ScanBarcode,
  RefreshCw,
} from 'lucide-react';
import { useAuth } from '../context/AuthContext';
import { apiFetch } from '../utils/api';
import { formatDateBR, formatQty, formatPalletLabel } from '../utils/formatters';
import { PWAInstallButton } from './PWAInstallButton';

export type PageId =
  | 'dashboard'
  | 'products'
  | 'entries'
  | 'loads'
  | 'exits'
  | 'inventory'
  | 'barcode'
  | 'stock'
  | 'map'
  | 'improper'
  | 'expiry'
  | 'reports'
  | 'settings'
  | 'update-test';

interface NavItem {
  id: PageId;
  label: string;
  icon: React.ComponentType<{ className?: string }>;
}

const NAV_ITEMS: NavItem[] = [
  { id: 'dashboard', label: 'Dashboard', icon: LayoutDashboard },
  { id: 'products', label: 'Cadastro de Produtos', icon: Package },
  { id: 'entries', label: 'Entradas de Estoque', icon: ArrowDownToLine },
  { id: 'loads', label: 'Montagem de Carga', icon: Boxes },
  { id: 'exits', label: 'Saídas de Estoque', icon: ArrowUpFromLine },
  { id: 'inventory', label: 'INVENTÁRIO', icon: Boxes },
  { id: 'barcode', label: 'Leitor Código de Barras', icon: ScanBarcode },
  { id: 'stock', label: 'Controle de Estoque', icon: Boxes },
  { id: 'map', label: 'Mapa de Paletes', icon: MapPin },
  { id: 'improper', label: 'Produtos Impróprios', icon: AlertOctagon },
  { id: 'expiry', label: 'Controle de Vencimento', icon: CalendarClock },
  { id: 'reports', label: 'Relatórios', icon: FileBarChart2 },
  { id: 'settings', label: 'Configurações & Auditoria', icon: Settings },
  { id: 'update-test', label: 'Teste de Atualização', icon: RefreshCw },
];

interface GlobalSearchResult {
  products: Array<{
    id: string;
    entryCode: string;
    exitCode: string;
    ean: string;
    name: string;
    category: string;
    currentBalance: number;
  }>;
  positions: Array<{
    code: string;
    streetCode: string;
    side: string;
    number: number;
    status: string;
  }>;
  invoices: Array<{
    invoiceNumber: string;
    direction: string;
    date: string;
    productName: string;
  }>;
}

interface LayoutProps {
  activePage: PageId;
  onNavigate: (page: PageId, context?: { productId?: string; positionCode?: string; invoice?: string }) => void;
  children: React.ReactNode;
}

export function Layout({ activePage, onNavigate, children }: LayoutProps) {
  const { user, logout, notify, toasts, dismissToast } = useAuth();
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [searchResults, setSearchResults] = useState<GlobalSearchResult | null>(null);
  const [searchOpen, setSearchOpen] = useState(false);
  const searchRef = useRef<HTMLDivElement>(null);

  // Change own password modal state
  const [pwdModalOpen, setPwdModalOpen] = useState(false);
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [savingPwd, setSavingPwd] = useState(false);

  const handleChangeOwnPassword = async (e: React.FormEvent) => {
    e.preventDefault();
    if (newPassword.trim().length < 12) {
      notify('error', 'A nova senha deve ter no mínimo 12 caracteres.');
      return;
    }
    if (newPassword !== confirmPassword) {
      notify('error', 'A confirmação da nova senha não confere.');
      return;
    }
    setSavingPwd(true);
    try {
      await apiFetch('/api/auth/change-password', {
        method: 'POST',
        body: JSON.stringify({ currentPassword, newPassword }),
      });
      notify('success', 'Senha alterada com sucesso.');
      setPwdModalOpen(false);
      setCurrentPassword('');
      setNewPassword('');
      setConfirmPassword('');
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Erro ao alterar senha.');
    } finally {
      setSavingPwd(false);
    }
  };

  useEffect(() => {
    const q = searchQuery.trim();
    if (q.length < 2) {
      setSearchResults(null);
      return;
    }
    const timer = setTimeout(() => {
      apiFetch<GlobalSearchResult>(`/api/search?q=${encodeURIComponent(q)}`)
        .then((res) => {
          setSearchResults(res);
          setSearchOpen(true);
        })
        .catch(() => {
          setSearchResults(null);
        });
    }, 220);
    return () => clearTimeout(timer);
  }, [searchQuery]);

  useEffect(() => {
    const handleClickOutside = (e: MouseEvent) => {
      if (searchRef.current && !searchRef.current.contains(e.target as Node)) {
        setSearchOpen(false);
      }
    };
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, []);

  const uName = (user?.name ?? '').trim().toLowerCase();
  const uEmail = (user?.email ?? '').trim().toLowerCase();
  const isBarcodeOnly = Boolean(
    user &&
      (user.role === 'conferente' ||
        uName === 'estoque' ||
        uEmail === 'estoque@armazem.com.br' ||
        uName === 'ualace' ||
        uEmail === 'ualace@armazem.com.br')
  );

  const visibleNavItems = isBarcodeOnly
    ? NAV_ITEMS.filter((item) => item.id === 'barcode' || (item.id === 'inventory' && user?.role !== 'conferente'))
    : NAV_ITEMS.filter(item=>item.id!=='inventory'||user?.role!=='conferente');

  const currentNav = visibleNavItems.find((n) => n.id === activePage) ?? visibleNavItems[0];

  const roleLabel =
    user?.role === 'admin'
      ? 'Administrador'
      : user?.role === 'operador'
      ? 'Operador'
      : user?.role === 'conferente'
      ? 'Conferente'
      : 'Consulta';

  const handleNavClick = (id: PageId) => {
    if (isBarcodeOnly && id !== 'barcode' && !(id === 'inventory' && user?.role !== 'conferente')) return;
    onNavigate(id);
    setMobileMenuOpen(false);
  };

  return (
    <div className="min-h-screen bg-slate-50 text-slate-900 flex flex-col lg:flex-row">
      {/* Desktop Sidebar */}
      <aside className="hidden lg:flex lg:flex-col lg:w-64 lg:shrink-0 bg-slate-900 text-slate-100 border-r border-slate-800 sticky top-0 h-screen">
        <div className="h-14 px-5 flex items-center gap-2.5 border-b border-slate-800 shrink-0">
          <div className="w-9 h-9 bg-white rounded-md p-0.5 flex items-center justify-center shrink-0 overflow-hidden shadow-sm">
            <img
              src="/assets/aistudio/Logo_4db6e36d.jpg"
              alt="GDA LOG"
              className="w-full h-full object-contain"
            />
          </div>
          <span className="font-display font-bold text-base tracking-tight text-white whitespace-nowrap">
            ArmazémPro WMS
          </span>
        </div>

        <nav className="flex-1 overflow-y-auto py-4 px-3 space-y-1">
          {visibleNavItems.map((item) => {
            const Icon = item.icon;
            const active = activePage === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => handleNavClick(item.id)}
                className={`w-full flex items-center gap-3 px-3 py-2.5 rounded-md text-sm font-medium transition-colors text-left whitespace-nowrap ${
                  active
                    ? 'bg-blue-700 text-white'
                    : 'text-slate-300 hover:bg-slate-800 hover:text-white'
                }`}
              >
                <Icon className="w-4 h-4 shrink-0" />
                <span className="truncate">{item.label}</span>
              </button>
            );
          })}
        </nav>

        <div className="p-4 border-t border-slate-800 shrink-0 space-y-2.5">
          <div className="flex items-center justify-between gap-2">
            <div className="min-w-0">
              <p className="text-sm font-medium text-white truncate">{user?.name}</p>
              <p className="text-xs text-slate-400 truncate">
                {roleLabel} · {user?.email}
              </p>
            </div>
            <button
              type="button"
              onClick={logout}
              title="Sair do sistema"
              className="p-2 text-slate-400 hover:text-white hover:bg-slate-800 rounded-md transition-colors shrink-0"
            >
              <LogOut className="w-4 h-4" />
            </button>
          </div>
          <PWAInstallButton />
          <button
            type="button"
            onClick={() => setPwdModalOpen(true)}
            className="w-full flex items-center justify-center gap-1.5 px-2.5 py-1.5 text-xs font-medium text-slate-300 bg-slate-800/80 hover:bg-slate-800 hover:text-white rounded-md transition-colors"
          >
            <KeyRound className="w-3.5 h-3.5" />
            <span>Alterar minha senha</span>
          </button>
        </div>
      </aside>

      {/* Mobile Drawer */}
      {mobileMenuOpen && (
        <div className="fixed inset-0 z-50 lg:hidden flex">
          <div className="fixed inset-0 bg-slate-950/60" onClick={() => setMobileMenuOpen(false)} />
          <aside className="relative w-72 max-w-[85vw] bg-slate-900 text-slate-100 flex flex-col h-full z-10">
            <div className="h-14 px-4 flex items-center justify-between border-b border-slate-800">
              <div className="flex items-center gap-2.5">
                <div className="w-8 h-8 bg-white rounded-md p-0.5 flex items-center justify-center shrink-0 overflow-hidden shadow-sm">
                  <img
                    src="/assets/aistudio/Logo_4db6e36d.jpg"
                    alt="GDA LOG"
                    className="w-full h-full object-contain"
                  />
                </div>
                <span className="font-display font-bold text-base text-white">ArmazémPro WMS</span>
              </div>
              <button
                type="button"
                onClick={() => setMobileMenuOpen(false)}
                className="p-1.5 text-slate-400 hover:text-white"
              >
                <X className="w-5 h-5" />
              </button>
            </div>
            <nav className="flex-1 overflow-y-auto py-3 px-3 space-y-1">
              {visibleNavItems.map((item) => {
                const Icon = item.icon;
                const active = activePage === item.id;
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => handleNavClick(item.id)}
                    className={`w-full flex items-center gap-3 px-3 py-2.5 rounded-md text-sm font-medium transition-colors text-left ${
                      active
                        ? 'bg-blue-700 text-white'
                        : 'text-slate-300 hover:bg-slate-800 hover:text-white'
                    }`}
                  >
                    <Icon className="w-4 h-4 shrink-0" />
                    <span className="truncate">{item.label}</span>
                  </button>
                );
              })}
            </nav>
            <div className="p-4 border-t border-slate-800 space-y-2.5">
              <div className="flex items-center justify-between">
                <div className="min-w-0">
                  <p className="text-sm font-medium text-white truncate">{user?.name}</p>
                  <p className="text-xs text-slate-400 truncate">{roleLabel}</p>
                </div>
                <button
                  type="button"
                  onClick={logout}
                  className="px-3 py-1.5 text-xs font-medium text-slate-200 bg-slate-800 rounded-md"
                >
                  Sair
                </button>
              </div>
              <PWAInstallButton />
              <button
                type="button"
                onClick={() => {
                  setMobileMenuOpen(false);
                  setPwdModalOpen(true);
                }}
                className="w-full flex items-center justify-center gap-1.5 px-2.5 py-1.5 text-xs font-medium text-slate-300 bg-slate-800 hover:text-white rounded-md"
              >
                <KeyRound className="w-3.5 h-3.5" />
                <span>Alterar minha senha</span>
              </button>
            </div>
          </aside>
        </div>
      )}

      {/* Main Content Area */}
      <div className="flex-1 flex flex-col min-w-0">
        {/* Top Bar */}
        <header className="h-14 bg-white border-b border-slate-200 px-4 lg:px-6 flex items-center justify-between gap-4 sticky top-0 z-30 shrink-0">
          <div className="flex items-center gap-3 min-w-0">
            <button
              type="button"
              onClick={() => setMobileMenuOpen(true)}
              className="lg:hidden p-2 text-slate-600 hover:text-slate-900 hover:bg-slate-100 rounded-md"
              aria-label="Abrir menu"
            >
              <Menu className="w-5 h-5" />
            </button>
            <div className="flex items-center gap-2 text-sm min-w-0">
              <span className="text-slate-400 hidden sm:inline whitespace-nowrap">Armazém Central</span>
              <span className="text-slate-300 hidden sm:inline">/</span>
              <h2 className="font-display font-semibold text-slate-900 truncate whitespace-nowrap">
                {currentNav.label}
              </h2>
            </div>
          </div>

          {/* Global Search */}
          {!isBarcodeOnly && (
          <div ref={searchRef} className="relative w-full max-w-md">
            <div className="relative">
              <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="text"
                value={searchQuery}
                onFocus={() => searchResults && setSearchOpen(true)}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Pesquisa global: produto, código, EAN, palete ou NF..."
                className="w-full pl-9 pr-8 py-1.5 text-sm bg-slate-50 border border-slate-200 rounded-md focus:bg-white focus:outline-none focus:ring-2 focus:ring-blue-600 focus:border-blue-600"
              />
              {searchQuery && (
                <button
                  type="button"
                  onClick={() => {
                    setSearchQuery('');
                    setSearchResults(null);
                    setSearchOpen(false);
                  }}
                  className="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-700"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              )}
            </div>

            {searchOpen && searchResults && (
              <div className="absolute right-0 left-0 mt-1.5 bg-white border border-slate-200 rounded-md shadow-lg max-h-96 overflow-y-auto z-50 divide-y divide-slate-100">
                {searchResults.products.length === 0 &&
                searchResults.positions.length === 0 &&
                searchResults.invoices.length === 0 ? (
                  <div className="p-4 text-xs text-slate-500 text-center">
                    Nenhum resultado encontrado para &ldquo;{searchQuery}&rdquo;.
                  </div>
                ) : (
                  <>
                    {searchResults.products.length > 0 && (
                      <div className="p-2">
                        <p className="px-2 py-1 text-[11px] font-semibold text-slate-500">Produtos</p>
                        {searchResults.products.map((p) => (
                          <button
                            key={p.id}
                            type="button"
                            onClick={() => {
                              setSearchOpen(false);
                              onNavigate('stock', { productId: p.id });
                            }}
                            className="w-full text-left px-2.5 py-2 hover:bg-slate-50 rounded flex items-center justify-between gap-2 text-xs"
                          >
                            <div className="min-w-0">
                              <p className="font-medium text-slate-900 truncate">{p.name}</p>
                              <p className="text-slate-500 font-mono truncate">
                                Ent: {p.entryCode} · Saí: {p.exitCode} {p.ean ? `· EAN: ${p.ean}` : ''}
                              </p>
                            </div>
                            <span className="font-mono font-semibold text-slate-700 tabular-nums shrink-0">
                              {formatQty(p.currentBalance)} CX
                            </span>
                          </button>
                        ))}
                      </div>
                    )}
                    {searchResults.positions.length > 0 && (
                      <div className="p-2">
                        <p className="px-2 py-1 text-[11px] font-semibold text-slate-500">Paletes Ativos</p>
                        {searchResults.positions.map((pos) => (
                          <button
                            key={pos.code}
                            type="button"
                            onClick={() => {
                              setSearchOpen(false);
                              onNavigate('map', { positionCode: pos.code });
                            }}
                            className="w-full text-left px-2.5 py-2 hover:bg-slate-50 rounded flex items-center justify-between text-xs"
                          >
                            <span className="font-mono font-semibold text-slate-900">
                              {formatPalletLabel(pos.code)}
                            </span>
                            <span className="text-slate-600 tabular-nums">{pos.status}</span>
                          </button>
                        ))}
                      </div>
                    )}
                    {searchResults.invoices.length > 0 && (
                      <div className="p-2">
                        <p className="px-2 py-1 text-[11px] font-semibold text-slate-500">Notas Fiscais</p>
                        {searchResults.invoices.map((inv, idx) => (
                          <button
                            key={`${inv.invoiceNumber}_${idx}`}
                            type="button"
                            onClick={() => {
                              setSearchOpen(false);
                              onNavigate('reports', { invoice: inv.invoiceNumber });
                            }}
                            className="w-full text-left px-2.5 py-2 hover:bg-slate-50 rounded flex items-center justify-between text-xs"
                          >
                            <span className="text-slate-800 truncate">
                              NF <span className="font-mono font-semibold">{inv.invoiceNumber}</span> · {inv.productName}
                            </span>
                            <span className="text-slate-500 tabular-nums shrink-0">
                              {inv.direction} · {formatDateBR(inv.date)}
                            </span>
                          </button>
                        ))}
                      </div>
                    )}
                  </>
                )}
              </div>
            )}
          </div>
          )}
        </header>

        {/* Workspace Viewport */}
        <main className="flex-1 p-4 lg:p-6 max-w-[1600px] w-full mx-auto">{children}</main>
      </div>

      {/* Toast Notifications */}
      {toasts.length > 0 && (
        <div className="fixed bottom-4 right-4 z-50 flex flex-col gap-2 max-w-sm w-full pointer-events-none px-4 sm:px-0">
          {toasts.map((t) => (
            <div
              key={t.id}
              className={`pointer-events-auto flex items-start gap-2.5 px-4 py-3 rounded-md border shadow-lg text-sm ${
                t.type === 'success'
                  ? 'bg-white border-emerald-200 text-slate-900'
                  : t.type === 'warning'
                  ? 'bg-white border-amber-200 text-slate-900'
                  : 'bg-white border-red-200 text-slate-900'
              }`}
            >
              {t.type === 'success' ? (
                <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0 mt-0.5" />
              ) : (
                <AlertCircle
                  className={`w-4 h-4 shrink-0 mt-0.5 ${
                    t.type === 'warning' ? 'text-amber-600' : 'text-red-600'
                  }`}
                />
              )}
              <p className="flex-1 text-xs leading-relaxed font-medium">{t.text}</p>
              <button
                type="button"
                onClick={() => dismissToast(t.id)}
                className="text-slate-400 hover:text-slate-700"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
          ))}
        </div>
      )}
      {/* Change Own Password Modal */}
      {pwdModalOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/50 p-4">
          <div className="w-full max-w-md bg-white rounded-lg border border-slate-200 shadow-2xl overflow-hidden">
            <div className="px-5 py-3.5 border-b border-slate-200 flex items-center justify-between bg-slate-50">
              <div className="flex items-center gap-2">
                <KeyRound className="w-4 h-4 text-blue-700" />
                <h3 className="font-display text-sm font-semibold text-slate-900">
                  Alterar Minha Senha ({user?.name})
                </h3>
              </div>
              <button
                type="button"
                onClick={() => setPwdModalOpen(false)}
                className="p-1 text-slate-400 hover:text-slate-700 rounded"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <form onSubmit={handleChangeOwnPassword} className="p-5 space-y-3.5 text-xs">
              <div className="space-y-1">
                <label className="block font-medium text-slate-700">Senha atual *</label>
                <input
                  type="password"
                  required
                  value={currentPassword}
                  onChange={(e) => setCurrentPassword(e.target.value)}
                  className="w-full px-3 py-2 text-sm border border-slate-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-600"
                />
              </div>
              <div className="space-y-1">
                <label className="block font-medium text-slate-700">Nova senha (mín. 12 caracteres) *</label>
                <input
                  type="password"
                  required
                  minLength={12}
                  value={newPassword}
                  onChange={(e) => setNewPassword(e.target.value)}
                  className="w-full px-3 py-2 text-sm border border-slate-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-600"
                />
              </div>
              <div className="space-y-1">
                <label className="block font-medium text-slate-700">Confirmar nova senha *</label>
                <input
                  type="password"
                  required
                  minLength={12}
                  value={confirmPassword}
                  onChange={(e) => setConfirmPassword(e.target.value)}
                  className="w-full px-3 py-2 text-sm border border-slate-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-600"
                />
              </div>

              <div className="pt-2 flex items-center justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setPwdModalOpen(false)}
                  className="px-4 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-md hover:bg-slate-50"
                >
                  Cancelar
                </button>
                <button
                  type="submit"
                  disabled={savingPwd}
                  className="px-4 py-2 text-xs font-semibold text-white bg-blue-700 hover:bg-blue-800 rounded-md disabled:opacity-60"
                >
                  {savingPwd ? 'Salvando...' : 'Salvar Nova Senha'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
