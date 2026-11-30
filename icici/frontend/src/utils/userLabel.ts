// An employee's account key is `<username>@employee.invalid` (src/employee.ts): only the username is ever shown.
export const userLabel = (id: string | undefined | null): string => String(id ?? '').replace(/@employee\.invalid$/i, '');
