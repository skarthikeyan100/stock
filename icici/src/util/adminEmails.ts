// The admin accounts (env ADMIN_EMAILS, lower-cased); the first one mirrors frontend users' trades. Pure: no imports.
export const ADMIN_EMAILS: string[] = process.env.ADMIN_EMAILS
    ? process.env.ADMIN_EMAILS.split(',').map(e => e.trim().toLowerCase()).filter(Boolean)
    : ['skarthikeyan100@gmail.com'];
