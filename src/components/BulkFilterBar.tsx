import React from 'react';
import { AlertTriangle, CheckCircle2, Clock, Filter, X } from 'lucide-react';

export type BulkFilterMode = 'all' | 'valid' | 'errors' | 'review';

export interface BulkSaveSummary {
  savedCount: number;
  pendingErrorCount: number;
}

interface BulkFilterBarProps {
  filter: BulkFilterMode;
  onChangeFilter: (mode: BulkFilterMode) => void;
  totalCount: number;
  validCount: number;
  errorCount: number;
  reviewCount?: number;
  saveSummary?: BulkSaveSummary | null;
  onDismissSummary?: () => void;
}

export function BulkFilterBar({
  filter,
  onChangeFilter,
  totalCount,
  validCount,
  errorCount,
  reviewCount = 0,
  saveSummary,
  onDismissSummary,
}: BulkFilterBarProps) {
  return (
    <div className="px-4 py-3 bg-slate-50/90 border-b border-slate-200 space-y-2.5">
      <div className="flex flex-col md:flex-row md:items-center justify-between gap-2.5">
        <div className="flex flex-wrap items-center gap-2">
          <span className="inline-flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wide text-slate-500 mr-1">
            <Filter className="w-3.5 h-3.5" />
            <span>Filtrar grade:</span>
          </span>

          <button
            type="button"
            onClick={() => onChangeFilter('all')}
            data-testid="bulk-filter-all"
            className={`px-3 py-1.5 text-xs font-semibold rounded-md border transition-colors flex items-center gap-1.5 ${
              filter === 'all'
                ? 'bg-slate-900 text-white border-slate-900 shadow-sm'
                : 'bg-white text-slate-700 border-slate-300 hover:bg-slate-100'
            }`}
          >
            <span>TODOS</span>
            <span className="font-mono px-1.5 py-0.5 rounded bg-black/10 text-[11px]">{totalCount}</span>
          </button>

          <button
            type="button"
            onClick={() => onChangeFilter('valid')}
            data-testid="bulk-filter-valid"
            className={`px-3 py-1.5 text-xs font-semibold rounded-md border transition-colors flex items-center gap-1.5 ${
              filter === 'valid'
                ? 'bg-emerald-700 text-white border-emerald-700 shadow-sm'
                : 'bg-emerald-50 text-emerald-800 border-emerald-200 hover:bg-emerald-100'
            }`}
          >
            <CheckCircle2 className="w-3.5 h-3.5" />
            <span>VÁLIDOS</span>
            <span className="font-mono px-1.5 py-0.5 rounded bg-black/10 text-[11px]">{validCount}</span>
          </button>

          <button
            type="button"
            onClick={() => onChangeFilter('errors')}
            data-testid="bulk-filter-errors"
            className={`px-3 py-1.5 text-xs font-semibold rounded-md border transition-colors flex items-center gap-1.5 ${
              filter === 'errors'
                ? 'bg-red-700 text-white border-red-700 shadow-sm'
                : errorCount > 0
                ? 'bg-red-50 text-red-800 border-red-300 hover:bg-red-100'
                : 'bg-white text-slate-500 border-slate-300 hover:bg-slate-100'
            }`}
          >
            <AlertTriangle className="w-3.5 h-3.5" />
            <span>COM ERRO</span>
            <span className="font-mono px-1.5 py-0.5 rounded bg-black/10 text-[11px]">{errorCount}</span>
          </button>

          {reviewCount > 0 && (
            <button
              type="button"
              onClick={() => onChangeFilter('review')}
              data-testid="bulk-filter-review"
              className={`px-3 py-1.5 text-xs font-semibold rounded-md border transition-colors flex items-center gap-1.5 ${
                filter === 'review'
                  ? 'bg-amber-600 text-white border-amber-600 shadow-sm'
                  : 'bg-amber-50 text-amber-800 border-amber-300 hover:bg-amber-100'
              }`}
            >
              <Clock className="w-3.5 h-3.5" />
              <span>CONFERÊNCIA</span>
              <span className="font-mono px-1.5 py-0.5 rounded bg-black/10 text-[11px]">{reviewCount}</span>
            </button>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-3 text-[11px] text-slate-600">
          <span className="inline-flex items-center gap-1.5">
            <span className="w-2.5 h-2.5 rounded-sm bg-emerald-500 inline-block" />
            <span>Válido</span>
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="w-2.5 h-2.5 rounded-sm bg-red-500 inline-block" />
            <span>Com erro</span>
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="w-2.5 h-2.5 rounded-sm bg-amber-400 inline-block" />
            <span>Aguardando conferência</span>
          </span>
        </div>
      </div>

      {saveSummary && (
        <div
          className={`px-3 py-2 rounded-md border text-xs flex items-center justify-between gap-2 ${
            saveSummary.pendingErrorCount > 0
              ? 'bg-amber-50 border-amber-300 text-amber-900'
              : 'bg-emerald-50 border-emerald-300 text-emerald-900'
          }`}
        >
          <div className="flex items-center gap-2">
            {saveSummary.pendingErrorCount > 0 ? (
              <AlertTriangle className="w-4 h-4 text-amber-700 shrink-0" />
            ) : (
              <CheckCircle2 className="w-4 h-4 text-emerald-700 shrink-0" />
            )}
            <span>
              <strong>{saveSummary.savedCount}</strong> registro(s) válido(s) salvo(s) com sucesso.{' '}
              {saveSummary.pendingErrorCount > 0 ? (
                <>
                  <strong>{saveSummary.pendingErrorCount}</strong> registro(s) com erro permanecem na grade aguardando
                  correção.
                </>
              ) : (
                'Nenhum registro pendente.'
              )}
            </span>
          </div>
          {onDismissSummary && (
            <button
              type="button"
              onClick={onDismissSummary}
              className="p-1 rounded hover:bg-black/5 shrink-0"
              title="Fechar aviso"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          )}
        </div>
      )}
    </div>
  );
}
