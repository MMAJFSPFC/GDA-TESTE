import React from 'react';
import { AlertTriangle, CheckCircle2, Clock, X } from 'lucide-react';

export interface ErrorDetailField {
  label: string;
  value: string;
}

export interface ErrorDetailPayload {
  rowNumber: number;
  title: string;
  status: 'error' | 'review' | 'valid';
  errors: string[];
  warnings?: string[];
  fields: ErrorDetailField[];
  matchedProductSummary?: string;
}

interface ErrorDetailsModalProps {
  detail: ErrorDetailPayload | null;
  onClose: () => void;
}

export function ErrorDetailsModal({ detail, onClose }: ErrorDetailsModalProps) {
  if (!detail) return null;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/50 p-4">
      <div className="w-full max-w-xl bg-white rounded-lg border border-slate-200 shadow-2xl overflow-hidden">
        <div className="px-5 py-3.5 border-b border-slate-200 flex items-center justify-between bg-slate-50">
          <div className="flex items-center gap-2">
            {detail.status === 'error' ? (
              <AlertTriangle className="w-4 h-4 text-red-600" />
            ) : detail.status === 'review' ? (
              <Clock className="w-4 h-4 text-amber-600" />
            ) : (
              <CheckCircle2 className="w-4 h-4 text-emerald-600" />
            )}
            <h3 className="font-display text-sm font-semibold text-slate-900">
              Detalhes da Linha #{detail.rowNumber} — {detail.title}
            </h3>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1 text-slate-400 hover:text-slate-700 rounded"
            title="Fechar"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="p-5 space-y-4 max-h-[75vh] overflow-y-auto text-xs">
          {detail.errors.length > 0 && (
            <div className="p-3.5 rounded-md bg-red-50 border border-red-200 space-y-1.5">
              <p className="font-semibold text-red-900">
                Motivo(s) do erro ({detail.errors.length}) — corrija diretamente na tabela:
              </p>
              <ul className="list-disc pl-5 space-y-1 text-red-800">
                {detail.errors.map((err, i) => (
                  <li key={i}>{err}</li>
                ))}
              </ul>
            </div>
          )}

          {detail.warnings && detail.warnings.length > 0 && (
            <div className="p-3.5 rounded-md bg-amber-50 border border-amber-200 space-y-1.5">
              <p className="font-semibold text-amber-900">Alertas para conferência:</p>
              <ul className="list-disc pl-5 space-y-1 text-amber-800">
                {detail.warnings.map((w, i) => (
                  <li key={i}>{w}</li>
                ))}
              </ul>
            </div>
          )}

          {detail.matchedProductSummary && (
            <div className="p-3 rounded-md bg-blue-50 border border-blue-200 text-blue-900">
              <span className="font-semibold">Produto identificado no cadastro: </span>
              <span>{detail.matchedProductSummary}</span>
            </div>
          )}

          <div className="space-y-1.5">
            <p className="font-semibold text-slate-700">Dados atuais da linha:</p>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
              {detail.fields.map((f) => (
                <div key={f.label} className="px-3 py-2 bg-slate-50 border border-slate-200 rounded">
                  <span className="block text-[11px] text-slate-500">{f.label}</span>
                  <span className="font-mono text-slate-900 break-all">{f.value || '(vazio)'}</span>
                </div>
              ))}
            </div>
          </div>
        </div>

        <div className="px-5 py-3 bg-slate-50 border-t border-slate-200 flex justify-end">
          <button
            type="button"
            onClick={onClose}
            className="px-4 py-1.5 text-xs font-medium text-white bg-slate-800 hover:bg-slate-900 rounded-md"
          >
            Fechar e Corrigir na Grade
          </button>
        </div>
      </div>
    </div>
  );
}
