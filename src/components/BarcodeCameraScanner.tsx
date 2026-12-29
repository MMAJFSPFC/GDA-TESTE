import React, { useEffect, useRef, useState, useCallback } from 'react';
import { Html5Qrcode, Html5QrcodeSupportedFormats } from 'html5-qrcode';
import {
  Camera,
  CameraOff,
  RefreshCw,
  Flashlight,
  Keyboard,
  Volume2,
  VolumeX,
  X,
  Pause,
  Play,
  AlertTriangle,
} from 'lucide-react';

interface CameraDeviceInfo {
  id: string;
  label: string;
}

interface BarcodeCameraScannerProps {
  open: boolean;
  onClose: () => void;
  onDetected: (code: string) => void;
  pauseOnDetect?: boolean;
  title?: string;
}

const SUPPORTED_FORMATS = [
  Html5QrcodeSupportedFormats.EAN_13,
  Html5QrcodeSupportedFormats.EAN_8,
  Html5QrcodeSupportedFormats.UPC_A,
  Html5QrcodeSupportedFormats.UPC_E,
  Html5QrcodeSupportedFormats.CODE_128,
  Html5QrcodeSupportedFormats.CODE_39,
  Html5QrcodeSupportedFormats.ITF,
  Html5QrcodeSupportedFormats.QR_CODE,
];

function playBeepSound(): void {
  try {
    const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) return;
    const ctx = new AudioCtx();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(1180, ctx.currentTime);
    gain.gain.setValueAtTime(0.18, ctx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.14);
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start();
    osc.stop(ctx.currentTime + 0.15);
    setTimeout(() => {
      ctx.close().catch(() => {});
    }, 250);
  } catch {
    // Ignore audio errors on restricted devices
  }
}

export function BarcodeCameraScanner({
  open,
  onClose,
  onDetected,
  pauseOnDetect = true,
  title = 'Leitor de Código de Barras',
}: BarcodeCameraScannerProps) {
  const containerIdRef = useRef<string>(`wms-qr-reader-${Math.random().toString(36).slice(2, 9)}`);
  const scannerRef = useRef<Html5Qrcode | null>(null);
  const lastScanRef = useRef<{ code: string; at: number }>({ code: '', at: 0 });
  const mountedRef = useRef(true);

  const [status, setStatus] = useState<'idle' | 'starting' | 'running' | 'paused' | 'error'>('idle');
  const [errorMsg, setErrorMsg] = useState('');
  const [cameras, setCameras] = useState<CameraDeviceInfo[]>([]);
  const [selectedCameraId, setSelectedCameraId] = useState<string>('');
  const [torchSupported, setTorchSupported] = useState(false);
  const [torchOn, setTorchOn] = useState(false);
  const [soundEnabled, setSoundEnabled] = useState(true);
  const [manualOpen, setManualOpen] = useState(false);
  const [manualCode, setManualCode] = useState('');
  const [lastScannedFlash, setLastScannedFlash] = useState('');

  const stopScanner = useCallback(async () => {
    const instance = scannerRef.current;
    if (!instance) return;
    try {
      const state = instance.getState();
      // 2 = SCANNING, 3 = PAUSED
      if (state === 2 || state === 3) {
        await instance.stop();
      }
    } catch {
      // Ignore stop error if already stopped
    }
    try {
      instance.clear();
    } catch {
      // Ignore clear error
    }
    scannerRef.current = null;
    if (mountedRef.current) {
      setTorchOn(false);
      setTorchSupported(false);
    }
  }, []);

  const checkTorchSupport = useCallback(() => {
    try {
      const el = document.getElementById(containerIdRef.current);
      const video = el?.querySelector('video') as HTMLVideoElement | null;
      const stream = video?.srcObject as MediaStream | null;
      const track = stream?.getVideoTracks()?.[0];
      if (!track || typeof track.getCapabilities !== 'function') {
        setTorchSupported(false);
        return;
      }
      const caps = track.getCapabilities() as MediaTrackCapabilities & { torch?: boolean };
      setTorchSupported(Boolean(caps?.torch));
    } catch {
      setTorchSupported(false);
    }
  }, []);

  const startScanner = useCallback(
    async (preferredCameraId?: string) => {
      if (!open) return;
      await stopScanner();

      if (!window.isSecureContext && window.location.hostname !== 'localhost' && window.location.hostname !== '127.0.0.1') {
        setStatus('error');
        setErrorMsg(
          'A câmera exige conexão segura (HTTPS). Use o campo manual abaixo ou acesse o sistema via HTTPS.'
        );
        return;
      }

      if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
        setStatus('error');
        setErrorMsg(
          'Este navegador não disponibilizou acesso à câmera. Utilize o botão "Informar Código Manualmente".'
        );
        return;
      }

      setStatus('starting');
      setErrorMsg('');

      try {
        const instance = new Html5Qrcode(containerIdRef.current, {
          formatsToSupport: SUPPORTED_FORMATS,
          verbose: false,
        });
        scannerRef.current = instance;

        let cameraConfig: string | MediaTrackConstraints = { facingMode: 'environment' };
        try {
          const devices = await Html5Qrcode.getCameras();
          if (mountedRef.current && devices && devices.length > 0) {
            setCameras(devices.map((d) => ({ id: d.id, label: d.label || `Câmera ${d.id.slice(0, 6)}` })));
            const chosenId =
              preferredCameraId ||
              selectedCameraId ||
              devices.find((d) => /back|rear|traseira|environment/i.test(d.label))?.id ||
              devices[devices.length - 1].id;
            if (chosenId) {
              setSelectedCameraId(chosenId);
              cameraConfig = chosenId;
            }
          }
        } catch {
          // Fall back to facingMode: environment when enumerateDevices is restricted before permission
          cameraConfig = { facingMode: 'environment' };
        }

        await instance.start(
          cameraConfig,
          {
            fps: 12,
            qrbox: (viewfinderWidth, viewfinderHeight) => {
              const w = Math.min(Math.floor(viewfinderWidth * 0.86), 360);
              const h = Math.min(Math.floor(viewfinderHeight * 0.52), 180);
              return { width: Math.max(180, w), height: Math.max(100, h) };
            },
            aspectRatio: 1.5,
          },
          (decodedText) => {
            const clean = decodedText.trim();
            if (!clean) return;
            const now = Date.now();
            if (lastScanRef.current.code === clean && now - lastScanRef.current.at < 1500) {
              return;
            }
            lastScanRef.current = { code: clean, at: now };

            if (soundEnabled) {
              playBeepSound();
            }
            if (navigator.vibrate) {
              navigator.vibrate(60);
            }
            setLastScannedFlash(clean);

            if (pauseOnDetect) {
              try {
                if (scannerRef.current && scannerRef.current.getState() === 2) {
                  scannerRef.current.pause(true);
                  setStatus('paused');
                }
              } catch {
                // Ignore pause errors
              }
            }
            onDetected(clean);
          },
          () => {
            // Normal per-frame decode miss
          }
        );

        if (mountedRef.current) {
          setStatus('running');
          setTimeout(checkTorchSupport, 300);
        }
      } catch (err: unknown) {
        await stopScanner();
        if (!mountedRef.current) return;

        const msg = err instanceof Error ? err.message : String(err);
        let friendly = 'Não foi possível iniciar a câmera do dispositivo.';
        if (/NotAllowedError|Permission|denied/i.test(msg)) {
          friendly =
            'Permissão de câmera negada. Autorize o uso da câmera nas configurações do navegador e toque em "Reabrir Câmera", ou informe o código manualmente.';
        } else if (/NotFoundError|Requested device not found|no camera/i.test(msg)) {
          friendly = 'Nenhuma câmera encontrada neste dispositivo. Use o botão "Informar Código Manualmente".';
        } else if (/NotReadableError|TrackStartError/i.test(msg)) {
          friendly = 'A câmera está em uso por outro aplicativo. Feche o outro app e tente novamente.';
        }
        setStatus('error');
        setErrorMsg(friendly);
      }
    },
    [open, stopScanner, selectedCameraId, soundEnabled, pauseOnDetect, onDetected, checkTorchSupport]
  );

  useEffect(() => {
    mountedRef.current = true;
    if (open) {
      const t = setTimeout(() => {
        void startScanner();
      }, 120);
      return () => {
        clearTimeout(t);
        void stopScanner();
      };
    } else {
      void stopScanner();
      setStatus('idle');
    }
    return () => {
      mountedRef.current = false;
    };
  }, [open]);

  const handlePauseToggle = async () => {
    const instance = scannerRef.current;
    if (!instance) {
      await startScanner();
      return;
    }
    try {
      const state = instance.getState();
      if (state === 2) {
        instance.pause(true);
        setStatus('paused');
      } else if (state === 3) {
        instance.resume();
        setStatus('running');
      } else {
        await startScanner();
      }
    } catch {
      await startScanner();
    }
  };

  const handleSwitchCamera = async () => {
    if (cameras.length < 2) return;
    const currentIdx = cameras.findIndex((c) => c.id === selectedCameraId);
    const nextCam = cameras[(currentIdx + 1) % cameras.length];
    setSelectedCameraId(nextCam.id);
    await startScanner(nextCam.id);
  };

  const handleToggleTorch = async () => {
    try {
      const el = document.getElementById(containerIdRef.current);
      const video = el?.querySelector('video') as HTMLVideoElement | null;
      const stream = video?.srcObject as MediaStream | null;
      const track = stream?.getVideoTracks()?.[0];
      if (!track) return;
      const next = !torchOn;
      await track.applyConstraints({
        advanced: [{ torch: next } as unknown as MediaTrackConstraintSet],
      });
      setTorchOn(next);
    } catch {
      setTorchSupported(false);
    }
  };

  const handleManualSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const clean = manualCode.trim();
    if (!clean) return;
    if (soundEnabled) playBeepSound();
    onDetected(clean);
    setManualCode('');
    setManualOpen(false);
  };

  if (!open) return null;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/75 p-3 sm:p-4">
      <div className="w-full max-w-lg bg-white rounded-lg border border-slate-200 shadow-2xl overflow-hidden flex flex-col max-h-[94vh]">
        {/* Header */}
        <div className="px-4 py-3 bg-slate-900 text-white flex items-center justify-between gap-2 shrink-0">
          <div className="flex items-center gap-2 min-w-0">
            <Camera className="w-5 h-5 text-blue-400 shrink-0" />
            <h3 className="font-display text-sm sm:text-base font-semibold truncate">{title}</h3>
          </div>
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => setSoundEnabled((prev) => !prev)}
              title={soundEnabled ? 'Silenciar bipe' : 'Ativar bipe'}
              className="p-2 text-slate-300 hover:text-white hover:bg-slate-800 rounded-md min-h-[40px] min-w-[40px] flex items-center justify-center"
            >
              {soundEnabled ? <Volume2 className="w-4 h-4" /> : <VolumeX className="w-4 h-4" />}
            </button>
            <button
              type="button"
              onClick={() => {
                void stopScanner().then(onClose);
              }}
              aria-label="Fechar leitor"
              className="p-2 text-slate-300 hover:text-white hover:bg-slate-800 rounded-md min-h-[40px] min-w-[40px] flex items-center justify-center"
            >
              <X className="w-5 h-5" />
            </button>
          </div>
        </div>

        {/* Camera Viewport */}
        <div className="p-4 space-y-3 overflow-y-auto">
          <div className="relative bg-slate-950 rounded-lg overflow-hidden border border-slate-800 min-h-[240px] flex items-center justify-center">
            <div id={containerIdRef.current} className="w-full" />

            {status === 'starting' && (
              <div className="absolute inset-0 flex flex-col items-center justify-center bg-slate-950/80 text-white text-sm gap-2 p-4 text-center">
                <RefreshCw className="w-6 h-6 animate-spin text-blue-400" />
                <span>Solicitando acesso à câmera...</span>
              </div>
            )}

            {status === 'paused' && (
              <div className="absolute inset-0 flex flex-col items-center justify-center bg-slate-950/75 text-white gap-3 p-4 text-center">
                <p className="text-sm font-medium text-emerald-300">
                  {lastScannedFlash ? `Código lido: ${lastScannedFlash}` : 'Câmera pausada'}
                </p>
                <button
                  type="button"
                  onClick={handlePauseToggle}
                  className="px-5 py-3 bg-blue-600 hover:bg-blue-700 text-white text-sm font-semibold rounded-md flex items-center gap-2 min-h-[46px]"
                >
                  <Play className="w-4 h-4" />
                  REABRIR CÂMERA
                </button>
              </div>
            )}

            {status === 'error' && (
              <div className="absolute inset-0 flex flex-col items-center justify-center bg-slate-900 text-white p-5 text-center gap-3">
                <CameraOff className="w-8 h-8 text-amber-400" />
                <p className="text-xs sm:text-sm text-slate-200 leading-relaxed">{errorMsg}</p>
                <button
                  type="button"
                  onClick={() => startScanner()}
                  className="px-4 py-2.5 bg-blue-600 hover:bg-blue-700 text-white text-xs font-semibold rounded-md flex items-center gap-2 min-h-[44px]"
                >
                  <RefreshCw className="w-4 h-4" />
                  TENTAR ABRIR CÂMERA
                </button>
              </div>
            )}
          </div>

          <p className="text-xs text-slate-500 text-center">
            Aponte a câmera para o código de barras (EAN-13, EAN-8, UPC, Code 128, ITF ou QR).
          </p>

          {/* Touch Controls */}
          <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
            <button
              type="button"
              onClick={handlePauseToggle}
              disabled={status === 'starting' || status === 'error'}
              className="min-h-[46px] px-3 py-2 text-xs font-semibold border border-slate-300 rounded-md bg-white hover:bg-slate-50 text-slate-800 flex items-center justify-center gap-1.5 disabled:opacity-50"
            >
              {status === 'paused' ? <Play className="w-4 h-4 text-blue-700" /> : <Pause className="w-4 h-4 text-slate-700" />}
              <span>{status === 'paused' ? 'REABRIR CÂMERA' : 'PAUSAR CÂMERA'}</span>
            </button>

            {cameras.length > 1 && (
              <button
                type="button"
                onClick={handleSwitchCamera}
                className="min-h-[46px] px-3 py-2 text-xs font-semibold border border-slate-300 rounded-md bg-white hover:bg-slate-50 text-slate-800 flex items-center justify-center gap-1.5"
              >
                <RefreshCw className="w-4 h-4 text-slate-700" />
                <span>TROCAR CÂMERA</span>
              </button>
            )}

            {torchSupported && (
              <button
                type="button"
                onClick={handleToggleTorch}
                className={`min-h-[46px] px-3 py-2 text-xs font-semibold border rounded-md flex items-center justify-center gap-1.5 ${
                  torchOn
                    ? 'bg-amber-50 border-amber-400 text-amber-900'
                    : 'bg-white border-slate-300 hover:bg-slate-50 text-slate-800'
                }`}
              >
                <Flashlight className="w-4 h-4" />
                <span>{torchOn ? 'DESLIGAR LUZ' : 'LANTERNA'}</span>
              </button>
            )}

            <button
              type="button"
              onClick={() => setManualOpen((prev) => !prev)}
              className={`min-h-[46px] px-3 py-2 text-xs font-semibold border border-blue-300 rounded-md bg-blue-50 hover:bg-blue-100 text-blue-900 flex items-center justify-center gap-1.5 ${
                cameras.length <= 1 && !torchSupported ? 'col-span-1' : 'col-span-2 sm:col-span-1'
              }`}
            >
              <Keyboard className="w-4 h-4" />
              <span>DIGITAR EAN</span>
            </button>
          </div>

          {/* Manual Input Fallback */}
          {manualOpen && (
            <form onSubmit={handleManualSubmit} className="p-3 bg-slate-50 border border-slate-200 rounded-md space-y-2">
              <label className="block text-xs font-semibold text-slate-700">
                Informar Código de Barras (EAN) Manualmente
              </label>
              <div className="flex flex-col sm:flex-row gap-2">
                <input
                  type="text"
                  autoFocus
                  value={manualCode}
                  onChange={(e) => setManualCode(e.target.value)}
                  placeholder="Ex.: 7891000100103"
                  className="flex-1 min-h-[44px] px-3 py-2 text-sm font-mono bg-white border border-slate-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-600"
                />
                <button
                  type="submit"
                  className="min-h-[44px] px-4 py-2 bg-blue-700 hover:bg-blue-800 text-white text-xs font-semibold rounded-md"
                >
                  CONFIRMAR CÓDIGO
                </button>
              </div>
            </form>
          )}

          {status === 'error' && (
            <div className="flex items-start gap-2 p-2.5 bg-amber-50 border border-amber-200 rounded text-xs text-amber-900">
              <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" />
              <span>Você pode digitar o código de barras manualmente ou usar um leitor USB/Bluetooth acoplado.</span>
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="px-4 py-3 bg-slate-50 border-t border-slate-200 flex justify-end shrink-0">
          <button
            type="button"
            onClick={() => {
              void stopScanner().then(onClose);
            }}
            className="min-h-[44px] px-5 py-2 text-xs font-semibold text-slate-700 bg-white border border-slate-300 hover:bg-slate-100 rounded-md"
          >
            FECHAR LEITOR
          </button>
        </div>
      </div>
    </div>
  );
}
