// A service you sign in to with a username and password gets the whole
// Authorization header as its secret. Building it here means nobody has to
// base64 a password by hand each time it changes.
export function loginValue(username: string, password: string): string {
  const bytes = new TextEncoder().encode(`${username}:${password}`)
  return `Basic ${btoa(String.fromCharCode(...bytes))}`
}

// Why the pair cannot be saved yet, or null. With `optional`, leaving both
// boxes empty keeps the value the secret already has.
export function loginProblem(username: string, password: string, optional: boolean): string | null {
  if (optional && !username && !password) return null
  if (!username) return 'Enter the username too. Changing a login replaces both.'
  if (!password) return 'Enter the password too. Changing a login replaces both.'
  // The first ":" is where the username ends.
  if (username.includes(':')) return 'A username cannot contain ":".'
  return null
}

// `/secrets?key=<id>` opens that secret's form, so the iPhone app's Replace
// lands on the key it was pressed on.
export function secretToEdit(search: string): number | null {
  const id = Number(new URLSearchParams(search).get('key'))
  return Number.isInteger(id) && id > 0 ? id : null
}
