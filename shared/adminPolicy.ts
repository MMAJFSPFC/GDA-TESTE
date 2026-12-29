// These existing GDA identities have the separately restricted permanent-delete privilege.
// Display names are editable and must never grant that privilege.
const RESERVED_ADMIN_EMAILS = new Set(['admin@armazem.com.br', 'alexandre@armazem.com.br']);
export function isReservedAdministratorEmail(email: unknown): boolean {
  return typeof email === 'string' && RESERVED_ADMIN_EMAILS.has(email.trim().toLowerCase());
}
export function isPrivilegedAdministrator(user: {email?:unknown;role?:unknown;active?:unknown}): boolean {
  return user.active === true && user.role === 'admin' && isReservedAdministratorEmail(user.email);
}
