let inMemoryToken: string | null = null;

export function getStoredToken(): string | null {
  return inMemoryToken;
}

export function setStoredToken(token: string | null): void {
  inMemoryToken = token;
  try {
    sessionStorage.removeItem('armazempro_session_token');
    localStorage.removeItem('armazempro_session_token');
  } catch {
    // ignore storage restriction
  }
}

export class ApiError extends Error {
  status: number;
  errors?: Array<{ rowIndex: number; message: string }>;
  data?: Record<string, unknown>;

  constructor(
    message: string,
    status: number,
    errors?: Array<{ rowIndex: number; message: string }>,
    data?: Record<string, unknown>
  ) {
    super(message);
    this.status = status;
    this.errors = errors;
    this.data = data;
  }
}

export async function apiFetch<T>(url: string, options: RequestInit = {}): Promise<T> {
  const headers = new Headers(options.headers);
  if (!headers.has('Content-Type') && options.body) {
    headers.set('Content-Type', 'application/json');
  }
  headers.set('X-Requested-With', 'XMLHttpRequest');
  if (inMemoryToken) {
    headers.set('Authorization', `Bearer ${inMemoryToken}`);
  }

  let response: Response;
  try {
    response = await fetch(url, {
      ...options,
      headers,
      credentials: 'include',
    });
  } catch {
    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      throw new ApiError(
        'Dispositivo sem conexão com a internet. Recupere a conexão para continuar.',
        0
      );
    }
    throw new ApiError('Sem conexão com o banco de dados.', 0);
  }

  const contentType = response.headers.get('content-type') || '';
  const data = contentType.includes('application/json') ? await response.json() : null;

  if (!response.ok) {
    if (response.status === 401) {
      setStoredToken(null);
    }
    if (response.status === 503) {
      throw new ApiError(data?.error || 'Sem conexão com o banco de dados.', 503, data?.errors, data ?? undefined);
    }
    throw new ApiError(
      data?.error || `Erro na requisição (${response.status})`,
      response.status,
      data?.errors,
      data ?? undefined
    );
  }

  return data as T;
}
