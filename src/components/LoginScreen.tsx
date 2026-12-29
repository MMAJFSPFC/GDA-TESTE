import React, { useState } from 'react';
import { Lock, User as UserIcon, ArrowRight } from 'lucide-react';
import { useAuth } from '../context/AuthContext';

export function LoginScreen() {
  const { login } = useAuth();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [submitting, setSubmitting] = useState(false);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    setSubmitting(true);
    try {
      await login(email.trim(), password);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Falha na autenticação.');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="min-h-screen bg-slate-100 flex items-center justify-center p-4">
      <div className="w-full max-w-4xl bg-white border border-slate-200 rounded-lg overflow-hidden grid grid-cols-1 md:grid-cols-12">
        <div className="md:col-span-5 bg-slate-900 text-slate-100 p-8 flex flex-col justify-between">
          <div className="space-y-6">
            <div className="flex items-center gap-3">
              <div className="w-11 h-11 bg-white rounded-md p-1 flex items-center justify-center shrink-0 overflow-hidden shadow-sm">
                <img
                  src="/assets/aistudio/Logo_4db6e36d.jpg"
                  alt="GDA LOG"
                  className="w-full h-full object-contain"
                />
              </div>
              <span className="font-display text-lg font-bold tracking-tight whitespace-nowrap">
                ArmazémPro WMS
              </span>
            </div>

            <div className="space-y-2.5">
              <h1 className="font-display text-2xl font-semibold leading-snug text-white">
                Gestão operacional de estoque e endereçamento
              </h1>
              <p className="text-sm text-slate-300 leading-relaxed">
                Controle integrado de entradas e saídas em massa, conversão automática de unidades, rastreabilidade FEFO por lote e mapa visual de paletes.
              </p>
            </div>
          </div>

          <div className="pt-8 border-t border-slate-800 space-y-2 text-xs text-slate-400">
            <p className="font-medium text-slate-300">Contas de Acesso Configuradas</p>
            <div className="font-mono space-y-0.5 text-slate-300">
              <p>Admin · admin@armazem.com.br</p>
              <p>Alexandre · alexandre@armazem.com.br</p>
              <p>Mauro · mauro@armazem.com.br</p>
            </div>
            <p className="text-slate-400">
              Cada usuário pode alterar sua senha pessoal pelo menu lateral após entrar no sistema.
            </p>
          </div>
        </div>

        <div className="md:col-span-7 p-8 md:p-10 flex flex-col justify-center">
          <div className="mb-6">
            <h2 className="font-display text-xl font-semibold text-slate-900">Entrar no Sistema</h2>
            <p className="text-sm text-slate-500 mt-1">
              Informe seu nome de usuário ou e-mail e sua senha para acessar o armazém.
            </p>
          </div>

          <form onSubmit={handleSubmit} className="space-y-4">
            <div className="space-y-1.5">
              <label htmlFor="login-email" className="block text-xs font-medium text-slate-700">
                Usuário ou E-mail
              </label>
              <div className="relative">
                <UserIcon className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
                <input
                  id="login-email"
                  type="text"
                  required
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  className="w-full pl-9 pr-3 py-2.5 text-sm border border-slate-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-600 focus:border-blue-600"
                  placeholder="Ex: Alexandre ou alexandre@armazem.com.br"
                />
              </div>
            </div>

            <div className="space-y-1.5">
              <label htmlFor="login-password" className="block text-xs font-medium text-slate-700">
                Senha de acesso
              </label>
              <div className="relative">
                <Lock className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
                <input
                  id="login-password"
                  type="password"
                  required
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  className="w-full pl-9 pr-3 py-2.5 text-sm border border-slate-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-600 focus:border-blue-600"
                  placeholder="••••••••"
                />
              </div>
            </div>

            {error && (
              <div className="p-3 text-xs font-medium text-red-700 bg-red-50 border border-red-200 rounded-md">
                {error}
              </div>
            )}

            <button
              type="submit"
              disabled={submitting}
              className="w-full py-2.5 px-4 bg-blue-700 hover:bg-blue-800 text-white text-sm font-medium rounded-md flex items-center justify-center gap-2 transition-colors disabled:opacity-60"
            >
              <span>{submitting ? 'Autenticando...' : 'Acessar Painel WMS'}</span>
              <ArrowRight className="w-4 h-4" />
            </button>
          </form>
        </div>
      </div>
    </div>
  );
}
