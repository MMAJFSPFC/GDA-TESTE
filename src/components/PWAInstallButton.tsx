import React, { useState } from 'react';
import { Download, Share, PlusSquare, WifiOff, X, Smartphone } from 'lucide-react';
import { useOnlineStatus, usePWAInstall } from '../hooks/usePWAInstall';

interface PWAInstallButtonProps {
  onBeforeOpenModal?: () => void;
}

export const PWAInstallButton: React.FC<PWAInstallButtonProps> = ({ onBeforeOpenModal }) => {
  const { isInstallable, isInstalled, isIOS, install } = usePWAInstall();
  const [showIOSGuide, setShowIOSGuide] = useState(false);

  // Ocultar se o aplicativo já estiver instalado em modo standalone
  if (isInstalled) {
    return null;
  }

  // Não exibir em dispositivos onde a instalação não é suportada
  if (!isInstallable && !isIOS) {
    return null;
  }

  const handleClick = async () => {
    if (isInstallable) {
      await install();
      return;
    }
    if (isIOS) {
      onBeforeOpenModal?.();
      setShowIOSGuide(true);
    }
  };

  return (
    <>
      <button
        type="button"
        onClick={handleClick}
        className="w-full flex items-center justify-center gap-1.5 px-2.5 py-1.5 text-xs font-medium text-slate-300 bg-slate-800/80 hover:bg-slate-800 hover:text-white rounded-md transition-colors"
      >
        <Download className="w-3.5 h-3.5 shrink-0" />
        <span>Instalar aplicativo</span>
      </button>

      {showIOSGuide && (
        <div className="fixed inset-0 z-[60] flex items-center justify-center bg-slate-950/60 p-4">
          <div className="w-full max-w-sm bg-white text-slate-900 rounded-lg border border-slate-200 shadow-2xl overflow-hidden">
            <div className="px-4 py-3 border-b border-slate-200 flex items-center justify-between bg-slate-50">
              <div className="flex items-center gap-2">
                <Smartphone className="w-4 h-4 text-blue-700" />
                <h3 className="font-display text-sm font-semibold text-slate-900">
                  Instalar GDA Estoque no iPhone
                </h3>
              </div>
              <button
                type="button"
                onClick={() => setShowIOSGuide(false)}
                aria-label="Fechar"
                className="p-1 text-slate-400 hover:text-slate-700 rounded"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="p-4 space-y-3 text-xs text-slate-700">
              <p className="text-slate-600 leading-relaxed">
                Para criar o ícone do <strong>GDA Estoque</strong> na tela inicial do seu iPhone ou iPad:
              </p>

              <ol className="space-y-2.5">
                <li className="flex items-start gap-2.5">
                  <span className="w-5 h-5 rounded-full bg-blue-100 text-blue-800 font-bold flex items-center justify-center shrink-0">
                    1
                  </span>
                  <span>
                    Abra este sistema no navegador <strong>Safari</strong>.
                  </span>
                </li>
                <li className="flex items-start gap-2.5">
                  <span className="w-5 h-5 rounded-full bg-blue-100 text-blue-800 font-bold flex items-center justify-center shrink-0">
                    2
                  </span>
                  <span className="flex items-center gap-1 flex-wrap">
                    Toque no botão <strong>Compartilhar</strong>{' '}
                    <Share className="w-3.5 h-3.5 text-blue-700 inline" /> na barra do Safari.
                  </span>
                </li>
                <li className="flex items-start gap-2.5">
                  <span className="w-5 h-5 rounded-full bg-blue-100 text-blue-800 font-bold flex items-center justify-center shrink-0">
                    3
                  </span>
                  <span className="flex items-center gap-1 flex-wrap">
                    Selecione <strong>&ldquo;Adicionar à Tela de Início&rdquo;</strong>{' '}
                    <PlusSquare className="w-3.5 h-3.5 text-slate-700 inline" />.
                  </span>
                </li>
                <li className="flex items-start gap-2.5">
                  <span className="w-5 h-5 rounded-full bg-blue-100 text-blue-800 font-bold flex items-center justify-center shrink-0">
                    4
                  </span>
                  <span>
                    Confirme tocando em <strong>Adicionar</strong> no canto superior direito.
                  </span>
                </li>
              </ol>

              <button
                type="button"
                onClick={() => setShowIOSGuide(false)}
                className="w-full mt-2 py-2 px-4 text-xs font-semibold text-white bg-blue-700 hover:bg-blue-800 rounded-md"
              >
                Entendi
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  );
};

export const OfflineIndicator: React.FC = () => {
  const isOnline = useOnlineStatus();

  if (isOnline) return null;

  return (
    <div className="fixed bottom-4 left-4 right-4 sm:right-auto z-50 flex items-center gap-2.5 rounded-lg bg-amber-600 px-3.5 py-2.5 text-xs font-medium text-white shadow-lg border border-amber-500">
      <WifiOff className="w-4 h-4 shrink-0" />
      <span>
        Dispositivo sem conexão — Recupere a internet para realizar operações no Firestore.
      </span>
    </div>
  );
};
