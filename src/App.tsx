import {InventoryPage} from './pages/InventoryPage';
import React, { useState, useCallback, useEffect } from 'react';
import { AuthProvider, useAuth } from './context/AuthContext';
import { LoginScreen } from './components/LoginScreen';
import { Layout, type PageId } from './components/Layout';
import { DashboardPage } from './pages/DashboardPage';
import { ProductsPage } from './pages/ProductsPage';
import { EntriesPage } from './pages/EntriesPage';
import {LoadsPage} from './pages/LoadsPage';
import { ExitsPage } from './pages/ExitsPage';
import { StockControlPage } from './pages/StockControlPage';
import { WarehouseMapPage } from './pages/WarehouseMapPage';
import { ImproperPage } from './pages/ImproperPage';
import { ExpiryPage } from './pages/ExpiryPage';
import { ReportsPage } from './pages/ReportsPage';
import { SettingsPage } from './pages/SettingsPage';
import { BarcodeScannerPage } from './pages/BarcodeScannerPage';
import { OfflineIndicator } from './components/PWAInstallButton';

function isBarcodeOnlyUser(user: { name?: string; email?: string; role?: string } | null): boolean {
  if (!user) return false;
  if (user.role === 'conferente') return true;
  const name = (user.name ?? '').trim().toLowerCase();
  const email = (user.email ?? '').trim().toLowerCase();
  return (
    name === 'estoque' ||
    email === 'estoque@armazem.com.br' ||
    name === 'ualace' ||
    email === 'ualace@armazem.com.br'
  );
}

function WmsShell() {
  const { user, loading } = useAuth();
  const barcodeOnly = isBarcodeOnlyUser(user);
  const [activePage, setActivePage] = useState<PageId>('dashboard');
  const [navContext, setNavContext] = useState<{
    productId?: string;
    positionCode?: string;
    invoice?: string;
  }>({});

  useEffect(() => {
    if (!user) return;
    setActivePage(isBarcodeOnlyUser(user) ? 'barcode' : 'dashboard');
    setNavContext({});
  }, [user?.id]);

  const handleNavigate = useCallback(
    (page: PageId, context?: { productId?: string; positionCode?: string; invoice?: string }) => {
      if (barcodeOnly) {
        setActivePage(page==='inventory'&&user?.role!=='conferente'?'inventory':'barcode');
        setNavContext({});
        return;
      }
      setActivePage(page);
      setNavContext(context ?? {});
    },
    [barcodeOnly,user?.role]
  );

  const clearContext = useCallback(() => {
    setNavContext({});
  }, []);

  if (loading) {
    return (
      <div className="min-h-screen bg-slate-50 flex items-center justify-center text-sm text-slate-500">
        Carregando sistema de armazém...
      </div>
    );
  }

  if (!user) {
    return <LoginScreen />;
  }

  const effectivePage: PageId = barcodeOnly && !(activePage==='inventory'&&user?.role!=='conferente') ? 'barcode' : activePage;

  return (
    <Layout activePage={effectivePage} onNavigate={handleNavigate}>
      {effectivePage === 'dashboard' && <DashboardPage onNavigate={handleNavigate} />}
      {effectivePage === 'products' && <ProductsPage />}
      {effectivePage === 'entries' && <EntriesPage />}
      {effectivePage === 'exits' && <ExitsPage />}
      {effectivePage === 'loads' && <LoadsPage />}
      {effectivePage === 'inventory' && <InventoryPage />}
      {effectivePage === 'barcode' && <BarcodeScannerPage />}
      {effectivePage === 'stock' && (
        <StockControlPage initialProductId={navContext.productId} onClearContext={clearContext} />
      )}
      {effectivePage === 'map' && (
        <WarehouseMapPage initialPositionCode={navContext.positionCode} onClearContext={clearContext} />
      )}
      {effectivePage === 'improper' && <ImproperPage />}
      {effectivePage === 'expiry' && <ExpiryPage />}
      {effectivePage === 'reports' && (
        <ReportsPage initialInvoice={navContext.invoice} onClearContext={clearContext} />
      )}
      {effectivePage === 'settings' && <SettingsPage />}
      {effectivePage === 'update-test' && (
        <div className="bg-white border border-slate-200 rounded-lg p-6 max-w-2xl space-y-2">
          <h1 className="font-display text-xl font-semibold text-slate-900">
            Teste de Atualização
          </h1>
          <p className="text-sm text-slate-600">
            Menu de teste de atualização carregado com sucesso.
          </p>
        </div>
      )}
    </Layout>
  );
}

export default function App() {
  return (
    <AuthProvider>
      <WmsShell />
      <OfflineIndicator />
    </AuthProvider>
  );
}
